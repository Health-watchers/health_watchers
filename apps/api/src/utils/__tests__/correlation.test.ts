const mockTraceId = jest.fn();
jest.mock('../tracer', () => ({ currentTraceId: () => mockTraceId() }));

import { correlationFields } from '../correlation';
import { withRequestId } from '../request-id';

const TRACE_ID = '0af7651916cd43dd8448eb211c80319c';

function withActiveSpan<T>(fn: () => T): T {
  mockTraceId.mockReturnValue(TRACE_ID);
  return fn();
}

describe('correlationFields (#2151)', () => {
  beforeEach(() => mockTraceId.mockReturnValue(undefined));

  it('returns an empty object outside a request or trace', () => {
    expect(correlationFields()).toEqual({});
  });

  it('reads requestId from the AsyncLocalStorage request context', () => {
    withRequestId('req-123', () => {
      expect(correlationFields()).toEqual({ requestId: 'req-123' });
    });
  });

  it('adds the active OpenTelemetry trace id', () => {
    withActiveSpan(() => {
      expect(correlationFields()).toEqual({ traceId: TRACE_ID });
    });
  });

  it('combines request, trace, audit and payment identifiers', () => {
    withRequestId('req-1', () =>
      withActiveSpan(() => {
        expect(correlationFields({ auditId: 'a1', paymentId: 'p1' })).toEqual({
          requestId: 'req-1',
          traceId: TRACE_ID,
          auditId: 'a1',
          paymentId: 'p1',
        });
      })
    );
  });

  it('prefers an explicit requestId over the ambient one', () => {
    withRequestId('ambient', () => {
      expect(correlationFields({ requestId: 'explicit' }).requestId).toBe('explicit');
    });
  });

  it('omits empty values so log lines stay compact', () => {
    expect(correlationFields({ auditId: '', paymentId: undefined, requestId: '' })).toEqual({});
  });

  it('only ever emits the four documented identifier keys (no PHI channel)', () => {
    const keys = Object.keys(
      withRequestId('r', () =>
        withActiveSpan(() => correlationFields({ auditId: 'a', paymentId: 'p' }))
      )
    ).sort();
    expect(keys).toEqual(['auditId', 'paymentId', 'requestId', 'traceId']);
  });
});
