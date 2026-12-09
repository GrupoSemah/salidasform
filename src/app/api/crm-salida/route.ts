import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { isRateLimited, getClientIp } from '@/lib/email/rate-limit';
import { fetchCrmTenantUnits } from '@/lib/crm-server';
import { readBodyWithLimit } from '@/lib/http';

export const runtime = 'nodejs';

const CRM_API_URL = process.env.NEXT_PUBLIC_CRM_API_URL || 'http://localhost:4000/api/v1';
const MAX_RETRIES = 3;
const RETRY_DELAY_MS = 1000;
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
    locationId: z.string().max(100),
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
  firmaDigital: z.string().max(1_500_000).optional(),
}).strict();

async function postWithRetry(body: unknown, attempt = 1): Promise<Response> {
  const res = await fetch(`${CRM_API_URL}/salidas`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(10000),
  });

  if (!res.ok && attempt < MAX_RETRIES) {
    await new Promise(r => setTimeout(r, RETRY_DELAY_MS * attempt));
    return postWithRetry(body, attempt + 1);
  }

  return res;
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

  try {
    const res = await postWithRetry(body);

    if (!res.ok) {
      console.error('[crm-salida] Backend rechazó el formulario', {
        status: res.status,
        bodega: body.numeroLocal,
      });
      return NextResponse.json(
        { success: false, error: 'No se pudo registrar la salida.' },
        { status: res.status >= 500 ? 502 : 400 },
      );
    }

    console.log('[crm-salida] Registrado exitosamente', {
      bodega: body.numeroLocal,
      sucursal: body.sucursal,
      momentoDecision: body.momentoDecision,
    });
    return NextResponse.json({ success: true });
  } catch (err) {
    console.error('[crm-salida] Error tras 3 intentos', {
      bodega: body.numeroLocal,
      sucursal: body.sucursal,
      err: String(err),
    });
    return NextResponse.json({ success: false, error: 'No se pudo registrar la salida.' }, { status: 500 });
  }
}
