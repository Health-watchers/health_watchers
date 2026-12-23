/**
 * Real-user Web Vitals reporting (#1812).
 *
 * Sends a sampled subset of page-load metrics to the API, which records them
 * as Prometheus histograms. Payloads contain only the metric name and value,
 * a route template with IDs collapsed, and coarse device/connection buckets.
 * Nothing identifying is included.
 */
import { API_V1, csrfHeader } from './api';

/** Fraction of page loads that report metrics. */
export const WEB_VITALS_SAMPLE_RATE = 0.1;

export interface WebVitalMetric {
  name: string;
  value: number;
}

export type DeviceClass = 'low' | 'mid' | 'high' | 'unknown';
export type ConnectionType = 'slow-2g' | '2g' | '3g' | '4g' | 'unknown';

/** Collapse id-like path segments (ObjectId, UUID, numeric) to `:id`. Query and hash are dropped. */
export function normaliseRoute(pathname: string): string {
  const path = pathname.split(/[?#]/)[0] || '/';
  return (
    path
      .split('/')
      .map((seg) =>
        /^[0-9a-f]{24}$/i.test(seg) ||
        /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(seg) ||
        /^\d+$/.test(seg)
          ? ':id'
          : seg
      )
      .join('/') || '/'
  );
}

export function getDeviceClass(nav: Partial<Navigator> & { deviceMemory?: number } = globalThis.navigator ?? {}): DeviceClass {
  const memory = nav.deviceMemory;
  const cores = nav.hardwareConcurrency;
  if (memory === undefined && cores === undefined) return 'unknown';
  if ((memory ?? Infinity) <= 2 || (cores ?? Infinity) <= 2) return 'low';
  if ((memory ?? Infinity) <= 4 || (cores ?? Infinity) <= 4) return 'mid';
  return 'high';
}

export function getConnectionType(nav: unknown = globalThis.navigator): ConnectionType {
  const effective = (nav as { connection?: { effectiveType?: string } } | undefined)?.connection
    ?.effectiveType;
  return effective === 'slow-2g' || effective === '2g' || effective === '3g' || effective === '4g'
    ? effective
    : 'unknown';
}

export function shouldSample(random: () => number = Math.random): boolean {
  return random() < WEB_VITALS_SAMPLE_RATE;
}

/** Fire-and-forget POST. keepalive lets it finish during page unload. */
export function sendWebVital(metric: WebVitalMetric, pathname: string): void {
  const body = JSON.stringify({
    metric: metric.name,
    value: metric.value,
    route: normaliseRoute(pathname),
    device: getDeviceClass(),
    connection: getConnectionType(),
  });

  fetch(`${API_V1}/metrics/web-vitals`, {
    method: 'POST',
    credentials: 'include',
    keepalive: true,
    headers: { 'Content-Type': 'application/json', ...csrfHeader() },
    body,
  }).catch(() => {
    // Telemetry must never surface errors to the user.
  });
}
