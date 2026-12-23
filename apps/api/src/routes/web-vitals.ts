/**
 * Real-user Web Vitals ingestion (#1812).
 *
 * The web app posts a small sample of page-load metrics here. We only keep
 * aggregate Prometheus histograms labelled by metric name, normalised route
 * template, device class and connection type. No IDs, query strings or
 * request bodies are stored, so no PHI reaches the metrics backend.
 */
import { Router, Request, Response } from 'express';
import { Histogram, register } from 'prom-client';

const TIMING_METRICS = new Set(['LCP', 'INP', 'FCP', 'TTFB']);
const UNITLESS_METRICS = new Set(['CLS']);
const DEVICE_CLASSES = new Set(['low', 'mid', 'high', 'unknown']);
const CONNECTION_TYPES = new Set(['slow-2g', '2g', '3g', '4g', 'unknown']);
const MAX_TIMING_MS = 60_000;
const MAX_CLS = 10;

export const webVitalsTimingMs = new Histogram({
  name: 'web_vitals_timing_ms',
  help: 'Real-user LCP, INP, FCP and TTFB in milliseconds',
  labelNames: ['metric', 'route', 'device_class', 'connection_type'] as const,
  buckets: [100, 250, 500, 800, 1200, 1800, 2500, 4000, 6000, 10000, 30000],
  registers: [register],
});

export const webVitalsCls = new Histogram({
  name: 'web_vitals_cls',
  help: 'Real-user Cumulative Layout Shift score',
  labelNames: ['route', 'device_class', 'connection_type'] as const,
  buckets: [0.01, 0.05, 0.1, 0.15, 0.25, 0.5, 1],
  registers: [register],
});

/** Collapse id-like path segments so each route maps to one template. */
export function normaliseRoute(raw: unknown): string {
  if (typeof raw !== 'string') return 'unknown';
  const path = raw.split(/[?#]/)[0].slice(0, 200);
  if (!path.startsWith('/')) return 'unknown';
  const collapsed = path
    .split('/')
    .map((seg) =>
      /^[0-9a-f]{24}$/i.test(seg) ||
      /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(seg) ||
      /^\d+$/.test(seg)
        ? ':id'
        : seg
    )
    .join('/');
  return collapsed || '/';
}

const oneOf = (value: unknown, allowed: Set<string>, fallback: string): string =>
  typeof value === 'string' && allowed.has(value) ? value : fallback;

const router = Router();

router.post('/metrics/web-vitals', (req: Request, res: Response) => {
  const body = (req.body ?? {}) as Record<string, unknown>;
  const metric = typeof body.metric === 'string' ? body.metric.toUpperCase() : '';
  const value = typeof body.value === 'number' ? body.value : NaN;

  if (!Number.isFinite(value) || value < 0) {
    res.status(400).json({ success: false, code: 'INVALID_WEB_VITAL' });
    return;
  }

  const labels = {
    route: normaliseRoute(body.route),
    device_class: oneOf(body.device, DEVICE_CLASSES, 'unknown'),
    connection_type: oneOf(body.connection, CONNECTION_TYPES, 'unknown'),
  };

  if (TIMING_METRICS.has(metric)) {
    webVitalsTimingMs.observe({ metric, ...labels }, Math.min(value, MAX_TIMING_MS));
  } else if (UNITLESS_METRICS.has(metric)) {
    webVitalsCls.observe(labels, Math.min(value, MAX_CLS));
  } else {
    res.status(400).json({ success: false, code: 'UNKNOWN_WEB_VITAL' });
    return;
  }

  res.status(204).end();
});

export default router;
