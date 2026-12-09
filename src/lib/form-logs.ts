export type LogStatus = 'success' | 'failed' | 'pending';
export type FailedStep = 'backend' | 'emailjs' | 'both' | null;

export interface FormLog {
  id: string;
  timestamp: string;
  formType: 'salida';
  payload: Record<string, unknown>;
  backendStatus: LogStatus;
  emailjsStatus: LogStatus;
  failedStep: FailedStep;
  retryCount: number;
  lastRetryAt?: string;
  errorMessage?: string;
}

const STORAGE_KEY = 'amd_form_logs_salida';
// Se fija en build. Apagado: no se guarda nada y se borra lo que haya quedado
export const LOGS_VIEW_ENABLED = process.env.NEXT_PUBLIC_ENABLE_LOGS_VIEW === 'true';
const LOG_TTL_MS = 24 * 60 * 60 * 1000;
// Datos sensibles que nunca se persisten en localStorage
const SENSITIVE_KEYS = ['firmaDigital', 'numeroCuenta', 'nombreCuenta', 'banco', 'tipoCuenta'];

function stripSensitive(payload: Record<string, unknown>): Record<string, unknown> {
  const clean = { ...payload };
  for (const key of SENSITIVE_KEYS) delete clean[key];
  return clean;
}

// Lee, descarta logs de más de 24 h y limpia cualquier firma o cuenta bancaria
// guardada por versiones anteriores
function readAll(): FormLog[] {
  if (typeof window === 'undefined') return [];
  try {
    if (!LOGS_VIEW_ENABLED) {
      localStorage.removeItem(STORAGE_KEY);
      return [];
    }
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return [];
    const all = JSON.parse(raw) as FormLog[];
    const now = Date.now();
    const fresh = all
      .filter((l) => now - new Date(l.timestamp).getTime() < LOG_TTL_MS)
      .map((l) => ({ ...l, payload: stripSensitive(l.payload) }));
    if (fresh.length !== all.length || JSON.stringify(fresh) !== raw) writeAll(fresh);
    return fresh;
  } catch {
    return [];
  }
}

function writeAll(logs: FormLog[]): void {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(logs));
  } catch {
    // localStorage lleno o bloqueado — sin crash
  }
}

export function saveLog(log: FormLog): void {
  if (!LOGS_VIEW_ENABLED) return;
  const logs = readAll();
  logs.unshift({ ...log, payload: stripSensitive(log.payload) }); // más reciente primero
  writeAll(logs);
}

export function getLogs(): FormLog[] {
  return readAll();
}

export function updateLog(id: string, updates: Partial<FormLog>): void {
  const logs = readAll();
  const idx = logs.findIndex(l => l.id === id);
  if (idx === -1) return;
  logs[idx] = { ...logs[idx], ...updates };
  writeAll(logs);
}

export function removeLog(id: string): void {
  writeAll(readAll().filter(l => l.id !== id));
}

export function clearSuccessfulLogs(): void {
  writeAll(readAll().filter(l => !(l.backendStatus === 'success' && l.emailjsStatus === 'success')));
}
