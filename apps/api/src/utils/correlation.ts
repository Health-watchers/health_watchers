import { getRequestId } from './request-id';
import { currentTraceId } from './tracer';

/**
 * Cross-signal correlation identifiers (#2151).
 *
 * These are the fields the Grafana "Observability Correlation" dashboard
 * (monitoring/grafana/dashboards/observability-correlation.json) joins on:
 *
 *   requestId  – X-Request-ID of the originating HTTP request
 *   traceId    – OpenTelemetry trace id (hex) of the active span
 *   auditId    – _id of the AuditLog entry that recorded the action
 *   paymentId  – _id of the PaymentRecord the log line is about
 *
 * All four are opaque identifiers: no PHI, no credentials, no patient or user
 * identifiers. Keys without a value are omitted so log lines stay compact.
 */
export interface CorrelationFields {
  requestId?: string;
  traceId?: string;
  auditId?: string;
  paymentId?: string;
}

export function correlationFields(
  extra: Partial<Pick<CorrelationFields, 'requestId' | 'auditId' | 'paymentId'>> = {}
): CorrelationFields {
  const fields: CorrelationFields = {
    requestId: extra.requestId || getRequestId() || undefined,
    traceId: currentTraceId(),
    auditId: extra.auditId,
    paymentId: extra.paymentId,
  };
  return Object.fromEntries(
    Object.entries(fields).filter(([, v]) => typeof v === 'string' && v !== '')
  ) as CorrelationFields;
}
