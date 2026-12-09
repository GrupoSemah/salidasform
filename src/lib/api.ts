// API client para enviar datos al CRM Tracker
import type {
  OutFormData,
  TenantUnitsResponse,
  CreatePaymentSessionResponse,
  TenantUnit,
  CrmSalidaBodega,
} from '@/types';

// Obtiene las unidades activas de un tenant (datos enmascarados) vía la API
// route interna; el navegador ya no consulta al CRM directamente
export const getTenantUnits = async (tenantId: string): Promise<TenantUnitsResponse> => {
  const response = await fetch('/api/tenant-units', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ tenantId }),
  });
  if (!response.ok) {
    const errorData = await response.json().catch(() => ({})) as { message?: string };
    throw new Error(errorData.message || `Error ${response.status}`);
  }
  const data = await response.json() as TenantUnitsResponse;
  return data;
};

// Usa la API route de Next.js para que los errores queden logueados server-side
//
// `selectedUnits` (opcional) viene del flujo de tenant lookup y trae el
// `locationId` real de cada bodega seleccionada. Se usa para construir el
// campo enriquecido `bodegas`, que resuelve el bug de tenants MULTILOCAL:
// antes solo se enviaba `numeroLocal` (comma-separated) y `sucursal` (single),
// perdiendo a qué sucursal pertenece cada bodega individual.
// Los campos legacy (`numeroLocal`, `sucursal`) se mantienen para retrocompatibilidad.
// Error definitivo (4xx distinto de 429, o retryable:false del servidor): reintentar no sirve
export class CrmRejectedError extends Error {}

export const sendToCRMTracker = async (
  data: OutFormData,
  selectedUnits?: TenantUnit[],
  submissionId?: string
): Promise<void> => {
  const bodegas: CrmSalidaBodega[] = (selectedUnits ?? []).map((u) => ({
    bodega: u.unitNumber,
    locationId: u.locationId,
  }));

  const response = await fetch('/api/crm-salida', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      fechaDocumento: data.fechaDocumento,
      mesDocumento: data.mesDocumento,
      anoDocumento: data.anoDocumento,
      tipoPersona: data.tipoPersona,
      nombrePersona: data.nombrePersona,
      correoPersona: data.correoPersona,
      cedulaPersona: data.cedulaPersona,
      numeroLocal: data.numeroLocal,
      tenantId: data.tenantId,
      sucursal: data.sucursal,
      bodegas,
      fechaDesocupacion: data.fechaDesocupacion,
      momentoDecision: data.momentoDecision,
      motivoDesocupacion: data.motivoDesocupacion,
      destinoBienes: data.destinoBienes,
      consideracionCambio: data.consideracionCambio,
      calificacionExperiencia: data.calificacionExperiencia,
      recomendacion: data.recomendacion,
      nombreEmpresa: data.nombreEmpresa,
      rucEmpresa: data.rucEmpresa,
      nombreCuenta: data.nombreCuenta,
      banco: data.banco,
      tipoCuenta: data.tipoCuenta,
      numeroCuenta: data.numeroCuenta,
      nombreFirma: data.nombreFirma,
      telefono: data.telefonoFirma,
      firmaDigital: data.firmaDigital,
      submissionId,
    }),
  });

  if (!response.ok) {
    const err = await response.json().catch(() => ({})) as { error?: string; retryable?: boolean };
    const message = err.error || `CRM error ${response.status}`;
    // 4xx definitivo, o el servidor avisó que ya agotó sus reintentos
    if ((response.status >= 400 && response.status < 500 && response.status !== 429) || err.retryable === false) {
      throw new CrmRejectedError(message);
    }
    throw new Error(message);
  }
};

// Crea la sesión de pago via API route interna (firma HMAC server-side) y
// devuelve la URL a la que se debe redirigir al cliente para pagar en PonlineV2
export const createPaymentSession = async (
  tenantId: string,
  siteCode: string
): Promise<CreatePaymentSessionResponse> => {
  const response = await fetch('/api/create-payment-session', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ tenantId, siteCode }),
  });

  if (!response.ok) {
    throw new Error(`Payment session error ${response.status}`);
  }

  return response.json() as Promise<CreatePaymentSessionResponse>;
};
