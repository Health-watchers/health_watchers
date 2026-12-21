const mockCreate = jest.fn();
const mockInfo = jest.fn();
const mockError = jest.fn();

jest.mock('./audit.model', () => ({
  AuditLogModel: { create: (...args: unknown[]) => mockCreate(...args) },
}));
jest.mock('../../utils/logger', () => ({
  __esModule: true,
  default: {
    info: (...a: unknown[]) => mockInfo(...a),
    error: (...a: unknown[]) => mockError(...a),
  },
}));

import { auditLog } from './audit.service';

const CLINIC = '64b7f0c2a1b2c3d4e5f60718';
const USER = '64b7f0c2a1b2c3d4e5f60719';
const req = (id: string) =>
  ({
    id,
    headers: { 'x-request-id': id, 'user-agent': 'jest' },
    socket: { remoteAddress: '10.0.0.1' },
  }) as any;

describe('auditLog correlation log line (#2151)', () => {
  beforeEach(() => jest.clearAllMocks());

  it('logs auditId and requestId after the entry is persisted', async () => {
    mockCreate.mockResolvedValue({ _id: { toString: () => 'audit-1' } });
    await auditLog(
      { action: 'PATIENT_VIEW', userId: USER, clinicId: CLINIC, resourceId: 'patient-9' },
      req('req-7')
    );

    expect(mockInfo).toHaveBeenCalledTimes(1);
    const [fields, message] = mockInfo.mock.calls[0];
    expect(message).toBe('audit event recorded');
    expect(fields).toMatchObject({
      auditId: 'audit-1',
      requestId: 'req-7',
      action: 'PATIENT_VIEW',
      outcome: 'SUCCESS',
    });
  });

  it('never logs user, clinic, resource identifiers, metadata or IPs', async () => {
    mockCreate.mockResolvedValue({ _id: 'audit-2' });
    await auditLog(
      {
        action: 'PATIENT_UPDATE',
        userId: USER,
        clinicId: CLINIC,
        resourceId: 'patient-9',
        metadata: { diagnosis: 'secret-dx' },
      },
      req('req-8')
    );
    const logged = JSON.stringify(mockInfo.mock.calls);
    for (const forbidden of [USER, CLINIC, 'patient-9', 'secret-dx', '10.0.0.1', 'jest']) {
      expect(logged).not.toContain(forbidden);
    }
  });

  it('reports the outcome of failed actions', async () => {
    mockCreate.mockResolvedValue({ _id: 'audit-3' });
    await auditLog({ action: 'LOGIN_FAILURE', outcome: 'FAILURE' });
    expect(mockInfo.mock.calls[0][0]).toMatchObject({ outcome: 'FAILURE', auditId: 'audit-3' });
  });

  it('does not log when the model returns no id, and never throws', async () => {
    mockCreate.mockResolvedValue(undefined);
    await expect(auditLog({ action: 'PATIENT_VIEW' })).resolves.toBeUndefined();
    expect(mockInfo).not.toHaveBeenCalled();
  });

  it('swallows persistence failures without emitting a correlation line', async () => {
    mockCreate.mockRejectedValue(new Error('db down'));
    await expect(auditLog({ action: 'PATIENT_VIEW' })).resolves.toBeUndefined();
    expect(mockInfo).not.toHaveBeenCalled();
    expect(mockError).toHaveBeenCalledTimes(1);
  });
});
