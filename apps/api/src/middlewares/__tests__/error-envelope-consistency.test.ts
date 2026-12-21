/**
 * Focused coverage for issue #2098 — unifying the API error envelope.
 *
 * `req.requestId` is populated by `requestIdPropagationMiddleware`, which runs
 * globally ahead of every route. Before this fix it only stored the id in
 * AsyncLocalStorage and never assigned `req.requestId` itself, so every
 * downstream `sendApiError`-based response silently dropped `requestId` —
 * these tests pin both the propagation fix and its effect on `authenticate`
 * / `requireRoles`, which guard the patient-list endpoints.
 */
import { Request, Response, NextFunction } from 'express';
import { requestIdPropagationMiddleware } from '../request-id-propagation.middleware';
import { authenticate, requireRoles } from '../auth.middleware';

jest.mock('../../modules/auth/jwt-claim-validator', () => ({
  validateAccessTokenClaims: jest.fn(),
}));
jest.mock('../../services/token-denylist.service', () => ({
  isDenylisted: jest.fn().mockResolvedValue(false),
  isInvalidatedForUser: jest.fn().mockResolvedValue(false),
}));
jest.mock('../../lib/prisma', () => ({
  prisma: { user: { findUnique: jest.fn() } },
}));

function mockRes() {
  const res: Partial<Response> & Record<string, jest.Mock> = {} as any;
  res.status = jest.fn().mockReturnValue(res);
  res.json = jest.fn().mockReturnValue(res);
  res.getHeader = jest.fn().mockReturnValue(undefined);
  res.setHeader = jest.fn().mockReturnValue(res);
  return res as unknown as Response;
}

describe('requestIdPropagationMiddleware sets req.requestId', () => {
  it('assigns the resolved id onto req.requestId, not just AsyncLocalStorage', () => {
    const req = { headers: { 'x-request-id': 'req-abc-123' } } as unknown as Request;
    const res = mockRes();
    const next: NextFunction = jest.fn();

    requestIdPropagationMiddleware(req, res, next);

    expect(req.requestId).toBe('req-abc-123');
    expect(next).toHaveBeenCalledTimes(1);
  });
});

describe('patient-list boundary error envelope — requestId propagation', () => {
  afterEach(() => jest.clearAllMocks());

  it('authenticate includes requestId in the 401 envelope when the header is missing', async () => {
    const req = { headers: {}, requestId: 'req-missing-auth' } as unknown as Request;
    const res = mockRes();
    const next = jest.fn();

    await authenticate(req, res, next);

    expect(res.status).toHaveBeenCalledWith(401);
    expect(res.json).toHaveBeenCalledWith(
      expect.objectContaining({
        error: 'Unauthorized',
        requestId: 'req-missing-auth',
      })
    );
    expect(next).not.toHaveBeenCalled();
  });

  it('requireRoles includes requestId in the 403 envelope on an insufficient role', () => {
    const req = {
      user: { userId: 'u1', role: 'PATIENT', clinicId: 'c1' },
      requestId: 'req-forbidden-456',
    } as unknown as Request;
    const res = mockRes();
    const next = jest.fn();

    requireRoles('CLINIC_ADMIN', 'SUPER_ADMIN')(req, res, next);

    expect(res.status).toHaveBeenCalledWith(403);
    expect(res.json).toHaveBeenCalledWith(
      expect.objectContaining({
        error: 'Forbidden',
        requestId: 'req-forbidden-456',
      })
    );
    expect(next).not.toHaveBeenCalled();
  });

  it('both failure modes share the same envelope keys', async () => {
    const resAuth = mockRes();
    await authenticate({ headers: {}, requestId: 'r1' } as unknown as Request, resAuth, jest.fn());

    const resRole = mockRes();
    requireRoles('SUPER_ADMIN')(
      { user: { userId: 'u1', role: 'PATIENT', clinicId: 'c1' }, requestId: 'r2' } as unknown as Request,
      resRole,
      jest.fn()
    );

    const authBody = (resAuth.json as jest.Mock).mock.calls[0][0];
    const roleBody = (resRole.json as jest.Mock).mock.calls[0][0];
    expect(Object.keys(authBody).sort()).toEqual(Object.keys(roleBody).sort());
  });
});
