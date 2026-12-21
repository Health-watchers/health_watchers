import type { Span } from '@opentelemetry/api';
import type { IncomingMessage, ClientRequest } from 'http';

/**
 * Strips the query string from an incoming request's URL before it can be
 * recorded on a span attribute (#2097). Several endpoints (patient search,
 * ICD-10 lookup, encounter templates, audit, interactions) accept a raw
 * free-text `q` parameter that can carry a patient's name or other PHI
 * directly in the URL — OTel's HTTP auto-instrumentation otherwise records
 * the full URL (path + query) verbatim as a span attribute by default, with
 * no awareness of which query params are sensitive. The path segment is
 * kept so route-level attributes remain useful for diagnostics; only the
 * query component — which is the part exercised by these free-text params —
 * is replaced wholesale, since an allowlist of "safe" query keys would need
 * to be kept in sync with every future endpoint and would silently regress.
 */
export function redactSpanUrlAttributes(
  span: Span,
  request: IncomingMessage | ClientRequest
): void {
  const rawUrl = 'url' in request ? request.url : undefined;
  if (!rawUrl || !rawUrl.includes('?')) return;

  const [path] = rawUrl.split('?');
  // Cover both the legacy and the current stable HTTP semantic-convention
  // attribute names, since which one a given instrumentation version emits
  // is not something this code can assert without running it.
  span.setAttribute('http.target', path);
  span.setAttribute('http.url', path);
  span.setAttribute('url.path', path);
  span.setAttribute('url.full', path);
  span.setAttribute('url.query', '[REDACTED]');
}
