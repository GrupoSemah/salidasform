import { NextRequest, NextResponse } from 'next/server';
import { randomUUID } from 'crypto';
import { z } from 'zod';
import { isRateLimited, getClientIp } from '@/lib/email/rate-limit';
import { fetchCrmTenantUnits, getCrmAuthHeaders, evaluateCrmResponse, type CrmSalidaResponse } from '@/lib/crm-server';
import { readBodyWithLimit } from '@/lib/http';

export const runtime = 'nodejs';

const CRM_API_URL = process.env.NEXT_PUBLIC_CRM_API_URL || 'http://localhost:4000/api/v1';
const MAX_ATTEMPTS = 2;
const RETRY_DELAY_MS = 1000;
const RATE_LIMIT_DELAY_MS = 2000;
const MAX_SUBMISSIONS_PER_MINUTE = 10;
// La firma en base64 es lo más pesado del payload
const MAX_BODY_BYTES = 2 * 1024 * 1024;

const shortText = z.string().max(300);
const longText = z.string().max(500);

// Campos que arma sendToCRMTracker (src/lib/api.ts) y el reintento desde /logs
// (este último envía `telefonoFirma` y no incluye firma ni bodegas)
const CrmSalidaSchema = z.object({
  fechaDocumento: shortText,
  mesDocumento: shortText,
  anoDocumento: shortText,
  tipoPersona: z.enum(['natural', 'juridica']),
  nombrePersona: shortText.optional(),
  correoPersona: shortText,
  cedulaPersona: shortText.optional(),
  numeroLocal: z.string().min(1).max(300),
  tenantId: z.string().regex(/^\d{6}$/, 'tenantId inválido'),
  sucursal: z.string().min(1).max(100),
  bodegas: z.array(z.object({
    bodega: z.string().max(100),
    locationId: z.string().regex(/^L0(0[1-9]|1[0-1])$/, 'locationId inválido'),
  }).strict()).max(50).optional(),
  fechaDesocupacion: shortText,
  momentoDecision: longText,
  motivoDesocupacion: longText,
  destinoBienes: longText,
  consideracionCambio: longText,
  calificacionExperiencia: longText,
  recomendacion: longText,
  nombreEmpresa: shortText.optional(),
  rucEmpresa: shortText.optional(),
  nombreCuenta: shortText.optional(),
  banco: shortText.optional(),
  tipoCuenta: z.enum(['corriente', 'ahorro']).optional(),
  numeroCuenta: shortText.optional(),
  nombreFirma: shortText,
  telefono: shortText.optional(),
  telefonoFirma: shortText.optional(),
  submissionId: z.string().uuid().optional(),
  firmaDigital: z.string().max(1_500_000).optional(),
}).strict();

type PostResult = 'ok' | 'rejected' | 'unavailable';

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

// Un solo JSON.stringify: el mismo string se firma y se envía. Cada intento
// se re-firma (nonce y timestamp nuevos). Reintenta solo 5xx, red/timeout y un
// 429 con espera corta; un 4xx o `success:false` es definitivo.
async function postToCrm(payload: unknown): Promise<PostResult> {
  const url = `${CRM_API_URL}/salidas`;
  const rawBody = JSON.stringify(payload);

  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
    let retryDelay = RETRY_DELAY_MS;
    try {
      const res = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...getCrmAuthHeaders('POST', url, rawBody) },
        body: rawBody,
        signal: AbortSignal.timeout(10000),
      });

      if (res.ok) {
        const json = await res.json().catch(() => null) as CrmSalidaResponse | null;
        return evaluateCrmResponse(res.status, json);
      }
      if (res.status === 429) {
        retryDelay = RATE_LIMIT_DELAY_MS;
      } else if (res.status < 500) {
        console.error('[crm-salida] CRM rechazó la salida', { status: res.status });
        return 'rejected';
      }
      console.error('[crm-salida] CRM respondió con error', { status: res.status, attempt });
    } catch (err) {
      console.error('[crm-salida] Error de red hacia el CRM', { attempt, err: String(err) });
    }
    if (attempt < MAX_ATTEMPTS) await sleep(retryDelay);
  }
  return 'unavailable';
}

export async function POST(req: NextRequest) {
  if (isRateLimited(getClientIp(req.headers), 'crm-salida', MAX_SUBMISSIONS_PER_MINUTE)) {
    return NextResponse.json(
      { success: false, error: 'Demasiados intentos. Intenta de nuevo en unos minutos.' },
      { status: 429 },
    );
  }

  // Content-Length se revisa si viene y el body se lee en streaming con tope
  const text = await readBodyWithLimit(req, MAX_BODY_BYTES);
  if (text === null) {
    return NextResponse.json({ success: false, error: 'Solicitud demasiado grande.' }, { status: 413 });
  }

  let rawInput: unknown;
  try {
    rawInput = JSON.parse(text);
  } catch {
    return NextResponse.json({ success: false, error: 'Body inválido.' }, { status: 400 });
  }

  const parsedBody = CrmSalidaSchema.safeParse(rawInput);
  if (!parsedBody.success) {
    return NextResponse.json({ success: false, error: 'Datos inválidos.' }, { status: 400 });
  }
  const body = parsedBody.data;

  // Bloqueo por saldo pendiente verificado en servidor (no solo en SalidaFlow).
  // Si el CRM no responde, se rechaza (fail-closed).
  try {
    const { status, data } = await fetchCrmTenantUnits(body.tenantId);
    if (!data) {
      console.error('[crm-salida] No se pudo verificar el saldo del tenant', { status });
      return NextResponse.json(
        { success: false, error: status === 404 ? 'Tenant no encontrado.' : 'No se pudo verificar el saldo. Intenta más tarde.' },
        { status: status === 404 ? 400 : 503 },
      );
    }
    if (data.units.some((unit) => unit.currentBalance > 0)) {
      return NextResponse.json(
        { success: false, error: 'Existe un saldo pendiente. Debe cancelarlo antes de registrar la salida.' },
        { status: 409 },
      );
    }
  } catch (err) {
    console.error('[crm-salida] Error al verificar el saldo', { err: String(err) });
    return NextResponse.json(
      { success: false, error: 'No se pudo verificar el saldo. Intenta más tarde.' },
      { status: 503 },
    );
  }

  // El reintento desde /logs trae `telefonoFirma`; el CRM espera `telefono`
  const { telefonoFirma, ...rest } = body;
  const payload = {
    ...rest,
    telefono: rest.telefono ?? telefonoFirma,
    submissionId: rest.submissionId ?? randomUUID(),
  };

  const result = await postToCrm(payload);
  if (result !== 'ok') {
    console.error('[crm-salida] Salida no registrada', { result, bodega: body.numeroLocal });
    return NextResponse.json(
      // retryable:false = el servidor ya agotó sus reintentos o el rechazo es definitivo
      { success: false, error: 'No se pudo registrar la salida.', retryable: false },
      { status: result === 'rejected' ? 400 : 502 },
    );
  }

  console.log('[crm-salida] Registrado exitosamente', {
    bodega: body.numeroLocal,
    sucursal: body.sucursal,
    momentoDecision: body.momentoDecision,
  });
  return NextResponse.json({ success: true });
}
