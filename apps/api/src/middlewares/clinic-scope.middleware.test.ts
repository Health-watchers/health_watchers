import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { Request, Response, NextFunction } from 'express';
import { clinicScopeMiddleware } from './clinic-scope.middleware';

describe('clinicScopeMiddleware', () => {
  let req: Partial<Request> & { clinicId?: string };
  let res: Partial<Response>;
  let next: NextFunction;
  let sendApiError: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    req = {
      query: {},
      body: {},
      params: {},
      user: undefined,
      auth: undefined,
    } as Partial<Request> & { clinicId?: string };
    res = {};
    next = vi.fn();
    sendApiError = vi.fn();
  });

  const invoke = (request: Partial<Request> & { clinicId?: string }) =>
    clinicScopeMiddleware(request as Request, res as Response, next, sendApiError as any);

  it('trims and attaches a valid clinic scope from the authenticated claim', () => {
    req.user = { clinicId: '  clinic-123  ' } as any;

    invoke(req);

    expect(req.clinicId).toBe('clinic-123');
    expect(next).toHaveBeenCalledTimes(1);
    expect(sendApiError).not.toHaveBeenCalled();
  });

  it('returns 403 for a whitespace-only clinic scope', () => {
    req.user = { clinicId: '   ' } as any;

    invoke(req);

    expect(next).not.toHaveBeenCalled();
    expect(sendApiError).toHaveBeenCalledTimes(1);
    expect(sendApiError.mock.calls[0][1]).toBe(403);
    expect(req.clinicId).toBeUndefined();
  });

  it('returns 403 for a non-string clinic scope', () => {
    req.user = { clinicId: 12345 } as any;

    invoke(req);

    expect(next).not.toHaveBeenCalled();
    expect(sendApiError).toHaveBeenCalledTimes(1);
    expect(sendApiError.mock.calls[0][1]).toBe(403);
    expect(req.clinicId).toBeUndefined();
  });

  it('returns 403 when the user is missing', () => {
    req.user = undefined;

    invoke(req);

    expect(next).not.toHaveBeenCalled();
    expect(sendApiError).toHaveBeenCalledTimes(1);
    expect(sendApiError.mock.calls[0][1]).toBe(403);
    expect(req.clinicId).toBeUndefined();
  });

  it('returns 403 when auth is missing', () => {
    req.auth = undefined;

    invoke(req);

    expect(next).not.toHaveBeenCalled();
    expect(sendApiError).toHaveBeenCalledTimes(1);
    expect(sendApiError.mock.calls[0][1]).toBe(403);
    expect(req.clinicId).toBeUndefined();
  });

  it('ignores a client-supplied clinicId in query, body, and params in favor of the authenticated claim', () => {
    req.user = { clinicId: 'clinic-authenticated' } as any;
    req.query = { clinicId: 'clinic-query' };
    req.body = { clinicId: 'clinic-body' };
    req.params = { clinicId: 'clinic-params' };

    invoke(req);

    expect(req.clinicId).toBe('clinic-authenticated');
    expect(next).toHaveBeenCalledTimes(1);
    expect(sendApiError).not.toHaveBeenCalled();
  });

  it('does not leak scope between concurrent invocations with different clinic claims', async () => {
    const reqA = {
      query: {},
      body: {},
      params: {},
      user: { clinicId: 'clinic-a' },
    } as Partial<Request> & { clinicId?: string };
    const reqB = {
      query: {},
      body: {},
      params: {},
      user: { clinicId: 'clinic-b' },
    } as Partial<Request> & { clinicId?: string };

    const nextA = vi.fn();
    const nextB = vi.fn();
    const errorA = vi.fn();
    const errorB = vi.fn();

    await Promise.all([
      Promise.resolve().then(() =>
        clinicScopeMiddleware(reqA as Request, res as Response, nextA, errorA as any),
      ),
      Promise.resolve().then(() =>
        clinicScopeMiddleware(reqB as Request, res as Response, nextB, errorB as any),
      ),
    ]);

    expect(reqA.clinicId).toBe('clinic-a');
    expect(reqB.clinicId).toBe('clinic-b');
    expect(nextA).toHaveBeenCalledTimes(1);
    expect(nextB).toHaveBeenCalledTimes(1);
    expect(errorA).not.toHaveBeenCalled();
    expect(errorB).not.toHaveBeenCalled();
  });
});