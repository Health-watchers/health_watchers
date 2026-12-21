/**
 * OpenTelemetry SDK initialisation — must be imported before any other module.
 * Provides auto-instrumentation for Express, MongoDB, and HTTP clients.
 */
import { NodeSDK } from '@opentelemetry/sdk-node';
import { getNodeAutoInstrumentations } from '@opentelemetry/auto-instrumentations-node';
import { OTLPTraceExporter } from '@opentelemetry/exporter-trace-otlp-http';
import {
  SimpleSpanProcessor,
  BatchSpanProcessor,
  ConsoleSpanExporter,
} from '@opentelemetry/sdk-trace-node';
import {
  ParentBasedSampler,
  TraceIdRatioBasedSampler,
} from '@opentelemetry/sdk-trace-base';
import { resourceFromAttributes } from '@opentelemetry/resources';
import { ATTR_SERVICE_NAME, ATTR_SERVICE_VERSION } from '@opentelemetry/semantic-conventions';
import { context, trace, isSpanContextValid } from '@opentelemetry/api';
import { redactSpanUrlAttributes } from './utils/trace-redaction';

import { env, APP_PACKAGE_VERSION } from '@api/config/env';
const isDev = env.NODE_ENV !== 'production';
const otlpEndpoint = env.OTEL_EXPORTER_OTLP_ENDPOINT;
const samplingRate = parseFloat(env.OTEL_SAMPLING_RATE ?? (isDev ? '1.0' : '0.1'));

const resource = resourceFromAttributes({
  [ATTR_SERVICE_NAME]: 'health-watchers-api',
  [ATTR_SERVICE_VERSION]: APP_PACKAGE_VERSION ?? '1.0.0',
  environment: env.NODE_ENV ?? 'development',
});

function buildExporter() {
  if (otlpEndpoint) {
    return new BatchSpanProcessor(new OTLPTraceExporter({ url: `${otlpEndpoint}/v1/traces` }));
  }
  if (isDev) {
    return new SimpleSpanProcessor(new ConsoleSpanExporter());
  }
  return null;
}

const spanProcessor = buildExporter();

const sdk = new NodeSDK({
  resource,
  ...(spanProcessor ? { spanProcessors: [spanProcessor] } : {}),
  instrumentations: [
    getNodeAutoInstrumentations({
      '@opentelemetry/instrumentation-fs': { enabled: false }, // too noisy
      '@opentelemetry/instrumentation-http': {
        headersToSpanAttributes: {
          server: { requestHeaders: ['x-request-id', 'traceparent'] },
        },
        // #2097 — strip query-string values (which may carry PHI via a
        // free-text `q` search param) from server-span URL attributes.
        requestHook: redactSpanUrlAttributes,
      },
    }),
  ],
  // Head-based sampling via OTel's built-in samplers (#1802).
  // ParentBasedSampler honours the sampling decision from upstream callers
  // (e.g. the load-balancer's traceparent header); for root spans it falls
  // back to TraceIdRatioBasedSampler which uses the trace ID itself as the
  // random source — no Math.random() required.
  sampler: new ParentBasedSampler({
    root: new TraceIdRatioBasedSampler(samplingRate),
  }),
});

sdk.start();

process.on('SIGTERM', () => sdk.shutdown());
process.on('SIGINT', () => sdk.shutdown());

/** Span attribute key used to correlate request IDs with trace IDs. */
export const REQUEST_ID_SPAN_ATTRIBUTE = 'http.request_id';

/**
 * Returns the trace ID of the currently active span, or undefined when no
 * valid span is active. Useful for including trace IDs in structured logs
 * alongside the request ID.
 */
export function getActiveTraceId(): string | undefined {
  const spanContext = trace.getSpan(context.active())?.spanContext();
  if (!spanContext || !isSpanContextValid(spanContext)) {
    return undefined;
  }
  return spanContext.traceId;
}
