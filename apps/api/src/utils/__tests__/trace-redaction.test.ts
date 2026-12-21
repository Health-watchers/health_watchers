/**
 * Focused coverage for issue #2097 — redacting PHI-carrying query strings
 * before they land on a distributed-trace span attribute.
 */
import type { IncomingMessage } from 'http';
import type { Span } from '@opentelemetry/api';
import { redactSpanUrlAttributes } from '../trace-redaction';

function mockSpan(): Span {
  return { setAttribute: jest.fn() } as unknown as Span;
}

describe('redactSpanUrlAttributes', () => {
  it('replaces the query string with [REDACTED] but keeps the path', () => {
    const span = mockSpan();
    const req = { url: '/api/v1/patients/search?q=Jane%20Doe' } as IncomingMessage;

    redactSpanUrlAttributes(span, req);

    expect(span.setAttribute).toHaveBeenCalledWith('http.target', '/api/v1/patients/search');
    expect(span.setAttribute).toHaveBeenCalledWith('url.path', '/api/v1/patients/search');
    expect(span.setAttribute).toHaveBeenCalledWith('url.query', '[REDACTED]');
    // The raw patient-name-carrying query string must never reach any attribute call.
    for (const call of (span.setAttribute as jest.Mock).mock.calls) {
      expect(String(call[1])).not.toContain('Jane');
    }
  });

  it('does nothing when the URL has no query string', () => {
    const span = mockSpan();
    const req = { url: '/api/v1/patients/507f1f77bcf86cd799439011' } as IncomingMessage;

    redactSpanUrlAttributes(span, req);

    expect(span.setAttribute).not.toHaveBeenCalled();
  });

  it('is a no-op for outgoing (client) requests, which have no .url property', () => {
    const span = mockSpan();
    const clientReq = { path: '/outbound?token=secret' } as any;

    redactSpanUrlAttributes(span, clientReq);

    expect(span.setAttribute).not.toHaveBeenCalled();
  });
});
