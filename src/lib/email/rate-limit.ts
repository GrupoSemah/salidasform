/**
 * Rate limiter en memoria por IP para el endpoint de envío de correo.
 *
 * LIMITACIÓN CONOCIDA: al vivir en la memoria del proceso Node, este límite
 * NO se comparte entre réplicas si la app llegara a escalar horizontalmente
 * (Dokploy hoy corre una sola instancia, así que es suficiente). Si se
 * despliegan múltiples instancias, migrar a un store compartido (ej. Redis)
 * para que el límite aplique de forma consistente entre todas.
 */
import { isIP } from 'node:net';

const WINDOW_MS = 60_000;
const MAX_REQUESTS_PER_WINDOW = 5;

interface Bucket {
  count: number;
  resetAt: number;
}

const buckets = new Map<string, Bucket>();

/** Evita que el Map crezca indefinidamente con IPs de una sola visita */
function pruneExpiredBuckets(now: number): void {
  if (buckets.size < 5000) return;
  for (const [ip, bucket] of buckets) {
    if (now > bucket.resetAt) buckets.delete(ip);
  }
}

/**
 * @param scope separa el contador por endpoint (cada ruta tiene su propio cupo).
 * @returns `true` si la IP debe ser bloqueada por exceder el límite.
 */
export function isRateLimited(
  ip: string,
  scope = 'email',
  maxRequests = MAX_REQUESTS_PER_WINDOW,
): boolean {
  const now = Date.now();
  pruneExpiredBuckets(now);

  // Sin IP válida todos comparten un bucket único y más estricto
  const limit = ip === 'unknown' ? Math.min(maxRequests, 2) : maxRequests;
  const key = `${scope}:${ip}`;
  const bucket = buckets.get(key);
  if (!bucket || now > bucket.resetAt) {
    buckets.set(key, { count: 1, resetAt: now + WINDOW_MS });
    return false;
  }

  if (bucket.count >= limit) {
    return true;
  }

  bucket.count += 1;
  return false;
}

/**
 * Extrae la IP del cliente detrás del proxy/reverse-proxy de Dokploy.
 * TRUST_PROXY_HOPS (default 1) = cantidad de proxies de confianza: la IP se
 * toma contando desde el FINAL de x-forwarded-for, porque las entradas
 * anteriores las puede fijar el atacante. x-real-ip solo se usa fuera de producción.
 */
export function getClientIp(headers: Headers): string {
  const parsedHops = Number.parseInt(process.env.TRUST_PROXY_HOPS ?? '1', 10);
  const hops = Number.isInteger(parsedHops) && parsedHops > 0 ? parsedHops : 1;

  const forwardedFor = headers.get('x-forwarded-for');
  if (forwardedFor) {
    const parts = forwardedFor.split(',').map((part) => part.trim());
    const candidate = parts[parts.length - hops];
    if (candidate && isIP(candidate)) return candidate;
  }

  if (process.env.NODE_ENV !== 'production') {
    const realIp = headers.get('x-real-ip')?.trim();
    if (realIp && isIP(realIp)) return realIp;
  }

  return 'unknown';
}
