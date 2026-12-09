import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { isRateLimited, getClientIp } from '@/lib/email/rate-limit';
import { fetchCrmTenantUnits } from '@/lib/crm-server';
import { readBodyWithLimit } from '@/lib/http';
import type { TenantUnitsResponse } from '@/types';

export const runtime = 'nodejs';

const MAX_LOOKUPS_PER_MINUTE = 10;
const MAX_BODY_BYTES = 1024;

const RequestSchema = z.object({
  tenantId: z.string().regex(/^\d{6}$/, 'tenantId inválido'),
}).strict();

export async function POST(req: NextRequest) {
  if (isRateLimited(getClientIp(req.headers), 'tenant-units', MAX_LOOKUPS_PER_MINUTE)) {
    return NextResponse.json(
      { success: false, message: 'Demasiados intentos. Intente de nuevo en unos minutos.' },
      { status: 429 },
    );
  }

  const text = await readBodyWithLimit(req, MAX_BODY_BYTES);
  if (text === null) {
    return NextResponse.json({ success: false, message: 'Solicitud demasiado grande.' }, { status: 413 });
  }

  let rawInput: unknown;
  try {
    rawInput = JSON.parse(text);
  } catch {
    return NextResponse.json({ success: false, message: 'Solicitud inválida.' }, { status: 400 });
  }

  const parsed = RequestSchema.safeParse(rawInput);
  if (!parsed.success) {
    return NextResponse.json({ success: false, message: 'El Tenant ID debe tener 6 dígitos.' }, { status: 400 });
  }

  try {
    const { status, data } = await fetchCrmTenantUnits(parsed.data.tenantId);

    if (!data) {
      if (status === 404) {
        return NextResponse.json(
          { success: false, message: 'No se pudo encontrar el Tenant ID. Verifique e intente nuevamente.' },
          { status: 404 },
        );
      }
      console.error('[tenant-units] CRM respondió con error', { status });
      return NextResponse.json({ success: false, message: 'Servicio no disponible. Intente más tarde.' }, { status: 502 });
    }

    const response: TenantUnitsResponse = { success: true, ...data };
    return NextResponse.json(response);
  } catch (err) {
    console.error('[tenant-units] Error al consultar el CRM', { err: String(err) });
    return NextResponse.json({ success: false, message: 'Servicio no disponible. Intente más tarde.' }, { status: 502 });
  }
}
