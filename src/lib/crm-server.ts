// SOLO servidor: consulta al CRM firmada con HMAC de servicio.
// Archivo aparte de api.ts porque api.ts se importa desde el navegador y
// aquí se usa `crypto`. Mismo patrón que src/lib/ponline-hmac.ts, pero el
// contrato del CRM es distinto (cabeceras x-service-*, sin keyId en la cadena).
import crypto from 'crypto';
import { z } from 'zod';

const API_URL = process.env.NEXT_PUBLIC_CRM_API_URL || 'http://localhost:4000/api/v1';

// Respuesta del CRM validada con el mismo shape que el navegador recibía antes
// (TenantUnitsResponse sin `success`). currentBalance debe ser un número
// (z.number() rechaza null, strings, NaN e Infinity): si no, la consulta falla.
// Los demás campos faltantes toman null/0 para no romper la pantalla.
const text = z.string().nullable().default(null);
const amount = z.number().default(0);
const CrmTenantUnitsSchema = z.object({
  tenant: z.object({
    tenantId: z.string(),
    locationId: z.string().default(''),
    fullName: text,
    firstName: text,
    lastName: text,
    company: text,
    email: text,
    phone: text,
    mobile: text,
    license: text,
    unitNumber: text,
  }),
  units: z.array(z.object({
    locationId: z.string(),
    unitNumber: z.string(),
    unitSize: text,
    tenantName: text,
    company: text,
    email: text,
    monthlyRent: amount,
    insurance: amount,
    depositAmount: amount,
    totalMonthlyWithTax: amount,
    currentBalance: z.number(),
    amountDue: amount,
    paidThru: text,
  })),
  summary: z.object({
    totalUnits: amount,
    totalDeposits: amount,
    totalMonthlyWithTax: amount,
    totalAmountDue: amount,
  }).default({ totalUnits: 0, totalDeposits: 0, totalMonthlyWithTax: 0, totalAmountDue: 0 }),
});
export type CrmTenantUnits = z.infer<typeof CrmTenantUnitsSchema>;

/**
 * Cadena firmada: METHOD \n originalUrl \n timestamp \n nonce \n sha256hex(body)
 * Ejemplo (GET sin body, base http://crm:4000/api/v1):
 *   GET\n/api/v1/tenants/123456/units\n1767000000\n3f2b...(uuid sin guiones)\n
 *   e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855
 * `originalUrl` = pathname + query de la URL real de la petición (incluye /api/v1
 * si la base lo trae). Si un proxy reescribe la ruta antes del CRM, no coincidirá.
 */
export const buildCrmServiceHeaders = (
  method: string,
  url: string,
  keyId: string,
  secret: string,
  rawBody = '',
): Record<string, string> => {
  const parsedUrl = new URL(url);
  const timestamp = Math.floor(Date.now() / 1000).toString();
  const nonce = crypto.randomUUID().replace(/-/g, '');
  const bodyHash = crypto.createHash('sha256').update(rawBody, 'utf8').digest('hex');
  const signingString = [
    method.toUpperCase(),
    parsedUrl.pathname + parsedUrl.search,
    timestamp,
    nonce,
    bodyHash,
  ].join('\n');
  return {
    'x-service-key-id': keyId,
    'x-service-timestamp': timestamp,
    'x-service-nonce': nonce,
    'x-service-signature': crypto.createHmac('sha256', secret).update(signingString).digest('hex'),
  };
};

let warnedUnsigned = false;

interface CrmItemResult {
  success?: unknown;
  crmRecordId?: unknown;
  salidaDataId?: unknown;
}
export interface CrmSalidaResponse extends CrmItemResult {
  results?: unknown;
  failed?: unknown;
}

const hasRecordId = (item: CrmItemResult): boolean =>
  typeof item.crmRecordId === 'string' || typeof item.salidaDataId === 'string';

// Un success:false con id de registro significa que la salida YA existe (p. ej. un
// reintento tras timeout): se trata como registrada. Sin id es un rechazo real.
const isRegistered = (item: CrmItemResult): boolean =>
  item.success === true ? true : item.success === false && hasRecordId(item);

// Éxito completo: 201 con success:true. Un 200/207 solo vale si TODO quedó
// registrado (cada bodega con éxito o ya existente); un 200 con success:true
// sin ids se considera fallo parcial.
export const evaluateCrmResponse = (status: number, json: CrmSalidaResponse | null): 'ok' | 'rejected' => {
  if (!json) return status === 201 ? 'ok' : 'rejected';
  if (Array.isArray(json.results)) {
    const items = json.results as CrmItemResult[];
    const allDone = items.length > 0 && items.every(isRegistered);
    const hasFailed = Array.isArray(json.failed) && json.failed.length > 0;
    return allDone && !hasFailed ? 'ok' : 'rejected';
  }
  if (Array.isArray(json.failed) && json.failed.length > 0) return 'rejected';
  if (status === 201) return json.success === false && !hasRecordId(json) ? 'rejected' : 'ok';
  if (json.success === true) return hasRecordId(json) ? 'ok' : 'rejected';
  return isRegistered(json) ? 'ok' : 'rejected';
};


// Cabeceras de servicio para el CRM. Sin CRM_SERVICE_* se envía sin firma
// (el CRM arranca en modo log) y se avisa una sola vez. Llamar en CADA intento
// para que el nonce y el timestamp sean nuevos.
export const getCrmAuthHeaders = (method: string, url: string, rawBody = ''): Record<string, string> => {
  const keyId = process.env.CRM_SERVICE_KEY_ID;
  const secret = process.env.CRM_SERVICE_SECRET;
  if (keyId && secret) return buildCrmServiceHeaders(method, url, keyId, secret, rawBody);
  if (!warnedUnsigned) {
    warnedUnsigned = true;
    console.warn('[crm] CRM_SERVICE_KEY_ID / CRM_SERVICE_SECRET no configuradas: las peticiones al CRM van sin firmar');
  }
  return {};
};

// Consulta cruda (sin enmascarar) al CRM. La usan /api/tenant-units y
// /api/crm-salida. `data` es null si el CRM falla o responde algo que no
// cumple el schema (status 502 en ese caso)
export const fetchCrmTenantUnits = async (
  tenantId: string
): Promise<{ status: number; data: CrmTenantUnits | null }> => {
  const url = `${API_URL}/tenants/${encodeURIComponent(tenantId)}/units`;
  const response = await fetch(url, { headers: getCrmAuthHeaders('GET', url), signal: AbortSignal.timeout(10000) });
  if (!response.ok) return { status: response.status, data: null };
  const parsed = CrmTenantUnitsSchema.safeParse(await response.json().catch(() => null));
  if (!parsed.success) return { status: 502, data: null };
  return { status: response.status, data: parsed.data };
};
