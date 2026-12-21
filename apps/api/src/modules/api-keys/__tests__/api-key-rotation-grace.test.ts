import crypto from 'crypto';
import { describe, it, expect, beforeEach, jest } from '@jest/globals';
import { Request, Response, NextFunction } from 'express';
import { authenticateApiKey } from '../../../middlewares/api-key.middleware';
import { rotateApiKey } from '../api-keys.controller';
import {
  ApiKeyModel,
  DEFAULT_ROTATION_GRACE_HOURS,
  MAX_ROTATION_GRACE_HOURS,
} from '../models/api-key.model';
import { ApiKeyUsageModel } from '../models/api-key-usage.model';
import { AuditService } from '../../audit/audit.service';

jest.mock('../models/api-key.model');
jest.mock('../models/api-key-usage.model');
jest.mock('../../audit/audit.service');
jest.mock('../../../utils/logger', () => ({
  default: { info: jest.fn(), error: jest.fn(), warn: jest.fn(), debug: jest.fn() },
}));

const sha256 = (val: string) => crypto.createHash('sha256').update(val).digest('hex');

const makeRes = (): Partial<Response> => {
  const res: Record<string, unknown> = {};
  res.status = jest.fn().mockReturnValue(res);
  res.json = jest.fn().mockReturnValue(res);
  res.setHeader = jest.fn().mockReturnValue(res);
  return res as Partial<Response>;
};

const mockFindOneChain = (value: unknown) => ({
  select: jest.fn().mockReturnValue({
    lean: jest.fn<() => Promise<unknown>>().mockResolvedValue(value),
  }),
  lean: jest.fn<() => Promise<unknown>>().mockResolvedValue(value),
});

describe('API Key Rotation Grace Period (ADR-022 / FIND-007)', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    (ApiKeyModel.findByIdAndUpdate as jest.Mock).mockReturnValue({
      exec: jest.fn<() => Promise<unknown>>().mockResolvedValue(null),
      lean: jest.fn<() => Promise<unknown>>().mockResolvedValue(null),
    });
    (ApiKeyUsageModel.findOneAndUpdate as jest.Mock).mockReturnValue({
      exec: jest.fn<() => Promise<unknown>>().mockResolvedValue(null),
    });
    (AuditService.log as jest.Mock).mockResolvedValue(undefined);
  });

  describe('authenticateApiKey grace window behaviour', () => {
    const currentRaw = `hw_${'a'.repeat(64)}`;
    const previousRaw = `hw_${'b'.repeat(64)}`;

    it('accepts superseded key during active grace window, sets rotation headers, and audit-logs API_KEY_GRACE_USE', async () => {
      const graceExpiresAt = new Date(Date.now() + 60 * 60 * 1000);
      const record = {
        _id: 'key-123',
        clinicId: 'clinic-1',
        createdBy: 'user-1',
        prefix: 'hw_aaaaaaaa',
        keyHash: sha256(currentRaw),
        previousKeyHash: sha256(previousRaw),
        previousKeyExpiresAt: graceExpiresAt,
        scopes: ['patients:read'],
        isActive: true,
        environment: 'live',
        rateLimitPerMin: 0,
      };

      (ApiKeyModel.findOne as jest.Mock).mockReturnValue(mockFindOneChain(record));

      const req = {
        headers: { authorization: `ApiKey ${previousRaw}` },
        originalUrl: '/api/v1/patients?limit=10',
        path: '/patients',
        method: 'GET',
        ip: '10.0.0.1',
      } as unknown as Request;
      const res = makeRes();
      const next: NextFunction = jest.fn();

      await authenticateApiKey(req, res as Response, next);

      expect(next).toHaveBeenCalledTimes(1);
      expect((req as unknown as { apiKey: { viaPreviousKey: boolean } }).apiKey.viaPreviousKey).toBe(
        true
      );
      expect(res.setHeader).toHaveBeenCalledWith('X-Api-Key-Rotated', 'true');
      expect(res.setHeader).toHaveBeenCalledWith(
        'X-Api-Key-Grace-Expires-At',
        graceExpiresAt.toISOString()
      );
      expect(AuditService.log).toHaveBeenCalledWith(
        expect.objectContaining({
          action: 'API_KEY_GRACE_USE',
          resourceType: 'ApiKey',
          resourceId: 'key-123',
          clinicId: 'clinic-1',
          outcome: 'SUCCESS',
          metadata: expect.objectContaining({
            prefix: 'hw_aaaaaaaa',
            previousKeyExpiresAt: graceExpiresAt.toISOString(),
            endpoint: '/api/v1/patients',
            method: 'GET',
          }),
        }),
        req
      );
      // Ensure raw key material is never leaked into audit metadata
      const auditCall = (AuditService.log as jest.Mock).mock.calls[0]?.[0];
      expect(JSON.stringify(auditCall)).not.toContain(previousRaw);
      expect(JSON.stringify(auditCall)).not.toContain(currentRaw);
    });

    it('rejects superseded key after grace window expires and audit-logs API_KEY_GRACE_EXPIRED', async () => {
      const expiredAt = new Date(Date.now() - 60_000);
      const record = {
        _id: 'key-123',
        clinicId: 'clinic-1',
        createdBy: 'user-1',
        prefix: 'hw_aaaaaaaa',
        keyHash: sha256(currentRaw),
        previousKeyHash: sha256(previousRaw),
        previousKeyExpiresAt: expiredAt,
        scopes: ['patients:read'],
        isActive: true,
        environment: 'live',
      };

      (ApiKeyModel.findOne as jest.Mock).mockReturnValue(mockFindOneChain(record));

      const req = {
        headers: { authorization: `ApiKey ${previousRaw}` },
        originalUrl: '/api/v1/patients',
        path: '/patients',
        method: 'GET',
      } as unknown as Request;
      const res = makeRes();
      const next: NextFunction = jest.fn();

      await authenticateApiKey(req, res as Response, next);

      expect(next).not.toHaveBeenCalled();
      expect(res.status).toHaveBeenCalledWith(401);
      expect(res.json).toHaveBeenCalledWith(
        expect.objectContaining({
          error: 'Unauthorized',
          message: 'This API key was rotated and the grace period has ended',
        })
      );
      expect(AuditService.log).toHaveBeenCalledWith(
        expect.objectContaining({
          action: 'API_KEY_GRACE_EXPIRED',
          resourceId: 'key-123',
          outcome: 'FAILURE',
        }),
        req
      );
    });

    it('accepts current key without rotation headers or grace audit log', async () => {
      const record = {
        _id: 'key-123',
        clinicId: 'clinic-1',
        createdBy: 'user-1',
        prefix: 'hw_aaaaaaaa',
        keyHash: sha256(currentRaw),
        previousKeyHash: sha256(previousRaw),
        previousKeyExpiresAt: new Date(Date.now() + 60 * 60 * 1000),
        scopes: ['patients:read'],
        isActive: true,
        environment: 'live',
      };

      (ApiKeyModel.findOne as jest.Mock).mockReturnValue(mockFindOneChain(record));

      const req = {
        headers: { authorization: `ApiKey ${currentRaw}` },
        originalUrl: '/api/v1/patients',
        path: '/patients',
        method: 'GET',
      } as unknown as Request;
      const res = makeRes();
      const next: NextFunction = jest.fn();

      await authenticateApiKey(req, res as Response, next);

      expect(next).toHaveBeenCalledTimes(1);
      expect((req as unknown as { apiKey: { viaPreviousKey: boolean } }).apiKey.viaPreviousKey).toBe(
        false
      );
      expect(res.setHeader).not.toHaveBeenCalled();
      expect(AuditService.log).not.toHaveBeenCalled();
    });
  });

  describe('rotateApiKey grace period configuration', () => {
    const existing = {
      _id: 'key-1',
      name: 'FHIR Sync',
      prefix: 'hw_oldpref1',
      scopes: ['patients:read'],
      clinicId: 'clinic-1',
      environment: 'live',
      isActive: true,
    };

    const makeRotateReq = (body: Record<string, unknown> = {}) =>
      ({
        params: { id: 'key-1' },
        body,
        user: { userId: 'admin-1', clinicId: 'clinic-1', role: 'CLINIC_ADMIN' },
        headers: {},
        ip: '127.0.0.1',
      }) as unknown as Request;

    it('defaults to DEFAULT_ROTATION_GRACE_HOURS (24h) when gracePeriodHours is omitted', async () => {
      (ApiKeyModel.findOne as jest.Mock).mockReturnValue(mockFindOneChain(existing));
      (ApiKeyModel.findByIdAndUpdate as jest.Mock).mockReturnValue({
        lean: jest.fn<() => Promise<unknown>>().mockResolvedValue({
          ...existing,
          rotationCount: 1,
        }),
      });

      const res = makeRes();
      const before = Date.now();
      await rotateApiKey(makeRotateReq(), res as Response);

      const payload = (res.json as jest.Mock).mock.calls[0]?.[0] as {
        data: { previousKeyExpiresAt: Date | null };
      };
      expect(payload.data.previousKeyExpiresAt).toBeInstanceOf(Date);
      const diffHours = ((payload.data.previousKeyExpiresAt as Date).getTime() - before) / 3600_000;
      expect(diffHours).toBeGreaterThanOrEqual(DEFAULT_ROTATION_GRACE_HOURS - 0.05);
      expect(diffHours).toBeLessThanOrEqual(DEFAULT_ROTATION_GRACE_HOURS + 0.05);
    });

    it('supports immediate hard cutover when gracePeriodHours is 0', async () => {
      (ApiKeyModel.findOne as jest.Mock).mockReturnValue(mockFindOneChain(existing));
      (ApiKeyModel.findByIdAndUpdate as jest.Mock).mockReturnValue({
        lean: jest.fn<() => Promise<unknown>>().mockResolvedValue({
          ...existing,
          rotationCount: 2,
        }),
      });

      const res = makeRes();
      await rotateApiKey(makeRotateReq({ gracePeriodHours: 0 }), res as Response);

      const payload = (res.json as jest.Mock).mock.calls[0]?.[0] as {
        message: string;
        data: { previousKeyExpiresAt: Date | null };
      };
      expect(payload.data.previousKeyExpiresAt).toBeNull();
      expect(payload.message).toContain('previous key is now invalid');
    });

    it('clamps gracePeriodHours to MAX_ROTATION_GRACE_HOURS', async () => {
      (ApiKeyModel.findOne as jest.Mock).mockReturnValue(mockFindOneChain(existing));
      (ApiKeyModel.findByIdAndUpdate as jest.Mock).mockReturnValue({
        lean: jest.fn<() => Promise<unknown>>().mockResolvedValue({
          ...existing,
          rotationCount: 3,
        }),
      });

      const res = makeRes();
      const before = Date.now();
      await rotateApiKey(makeRotateReq({ gracePeriodHours: 9999 }), res as Response);

      const payload = (res.json as jest.Mock).mock.calls[0]?.[0] as {
        data: { previousKeyExpiresAt: Date | null };
      };
      const diffHours = ((payload.data.previousKeyExpiresAt as Date).getTime() - before) / 3600_000;
      expect(diffHours).toBeLessThanOrEqual(MAX_ROTATION_GRACE_HOURS + 0.05);
    });
  });
});
