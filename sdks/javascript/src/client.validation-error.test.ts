import { describe, it, expect } from 'vitest';
import { HealthWatchersClient } from './client';
import { HealthWatchersValidationError } from './errors';

/**
 * Exercises the response interceptor registered in the HealthWatchersClient
 * constructor directly, via axios's own InterceptorManager, rather than
 * performing a real network call — there's no public API to invoke a
 * registered interceptor otherwise.
 */
function getResponseErrorHandler(client: HealthWatchersClient): (error: unknown) => unknown {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const http = (client as any).http;
  const handlers = http.interceptors.response.handlers as Array<{
    rejected: (error: unknown) => unknown;
  }>;
  const handler = handlers[handlers.length - 1];
  if (!handler?.rejected) {
    throw new Error('Expected a response error interceptor to be registered');
  }
  return handler.rejected;
}

describe('HealthWatchersClient validation error handling (#2090)', () => {
  it('converts a VALIDATION_ERROR response into HealthWatchersValidationError', async () => {
    const client = new HealthWatchersClient({ baseUrl: 'http://localhost:3001/api/v1' });
    const onRejected = getResponseErrorHandler(client);

    const axiosError = {
      isAxiosError: true,
      response: {
        status: 400,
        data: {
          error: 'ValidationError',
          code: 'VALIDATION_ERROR',
          message: 'Invalid request body',
          details: [{ path: 'email', message: 'Invalid email', code: 'invalid_string' }],
          requestId: 'req-xyz',
        },
      },
    };

    await expect(onRejected(axiosError)).rejects.toBeInstanceOf(HealthWatchersValidationError);

    try {
      await onRejected(axiosError);
      expect.unreachable();
    } catch (err) {
      const validationError = err as HealthWatchersValidationError;
      expect(validationError.status).toBe(400);
      expect(validationError.details).toEqual(axiosError.response.data.details);
      expect(validationError.requestId).toBe('req-xyz');
    }
  });

  it('passes a non-validation error through unchanged', async () => {
    const client = new HealthWatchersClient({ baseUrl: 'http://localhost:3001/api/v1' });
    const onRejected = getResponseErrorHandler(client);

    const axiosError = {
      isAxiosError: true,
      response: { status: 401, data: { error: 'Unauthorized', message: 'No token provided' } },
    };

    await expect(onRejected(axiosError)).rejects.toBe(axiosError);
  });

  it('passes a network error with no response through unchanged', async () => {
    const client = new HealthWatchersClient({ baseUrl: 'http://localhost:3001/api/v1' });
    const onRejected = getResponseErrorHandler(client);

    const axiosError = { isAxiosError: true, response: undefined };

    await expect(onRejected(axiosError)).rejects.toBe(axiosError);
  });
});
