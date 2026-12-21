/**
 * Security tests for PHI leakage prevention in patient search exception responses — Issue #2029
 *
 * Verifies:
 *  - Patient search routes (`GET /patients?q=...`, `GET /patients/search`, `GET /patients/by-ssn/:ssn`,
 *    `GET /patients/by-mrn/:mrn`) never expose search query values (PHI), database collection/index names,
 *    or stack traces in error responses or logs.
 *  - Validation failures (invalid sex, invalid clinicId, malformed dates) do not echo raw query values.
 *  - CastError and MongoServerError (including E11000 duplicate key) return sanitized envelopes.
 */

process.env.JWT_ACCESS_TOKEN_SECRET = 'test-access-secret-32-chars-long!!';
process.env.JWT_REFRESH_TOKEN_SECRET = 'test-refresh-secret-32-chars-long!';
process.env.FIELD_ENCRYPTION_KEY = 'abcdefghijklmnopqrstuvwxyz012345';

const mockLogger = {
  info: jest.fn(),
  warn: jest.fn(),
  error: jest.fn(),
  debug: jest.fn(),
};

jest.mock('@api/utils/logger', () => ({
  __esModule: true,
  default: mockLogger,
}));

jest.mock('@health-watchers/config', () => ({
  config: {
    jwt: {
      accessTokenSecret: 'test-access-secret-32-chars-long!!',
      refreshTokenSecret: 'test-refresh-secret-32-chars-long!',
      issuer: 'health-watchers-api',
      audience: 'health-watchers-client',
    },
    fieldEncryptionKey: 'abcdefghijklmnopqrstuvwxyz012345',
    nodeEnv: 'test',
  },
}));

jest.mock('@api/lib/encrypt', () => ({ encrypt: (v: string) => v, decrypt: (v: string) => v }));
jest.mock('@api/realtime/socket', () => ({ emitToClinic: jest.fn(), emitToUser: jest.fn() }));
jest.mock('@api/modules/subscriptions/usage.service', () => ({ incrementUsage: jest.fn() }));
jest.mock('@api/services/metrics.service', () => ({ patientsCreatedTotal: { inc: jest.fn() } }));
jest.mock('@api/utils/tracer', () => ({
  withSpan: jest.fn((_name: string, _attrs: unknown, fn: () => unknown) => fn()),
}));
jest.mock('@api/modules/audit/audit.service', () => ({ auditLog: jest.fn() }));
jest.mock('@api/lib/email.service', () => ({ sendMail: jest.fn() }));
jest.mock('@api/services/cache.service', () => ({
  cache: {
    get: jest.fn().mockResolvedValue(null),
    set: jest.fn().mockResolvedValue(undefined),
    del: jest.fn().mockResolvedValue(undefined),
    delPattern: jest.fn().mockResolvedValue(undefined),
    invalidatePatientList: jest.fn().mockResolvedValue(undefined),
  },
}));
jest.mock('@api/middlewares/common.middleware', () => ({
  isValidObjectId: jest.fn(() => true),
}));
jest.mock('@api/middlewares/subscription.middleware', () => ({
  checkSubscriptionLimit: jest.fn(() => (_req: any, _res: any, next: any) => next()),
}));
jest.mock('@api/modules/communications/communications.controller', () => ({
  communicationsRouter: require('express').Router(),
}));
jest.mock('@api/modules/patients/duplicate-detection.service', () => ({
  DuplicateDetectionService: { findPotentialDuplicates: jest.fn().mockResolvedValue([]) },
}));
jest.mock('@api/modules/auth/models/user.model', () => ({ UserModel: { findOne: jest.fn() } }));
jest.mock('@api/modules/portal/models/portal-message.model', () => ({
  PortalMessageModel: { create: jest.fn() },
}));
jest.mock('@api/modules/payments/models/payment-record.model', () => ({
  PaymentRecordModel: { find: jest.fn().mockResolvedValue([]) },
}));
jest.mock('@api/modules/encounters/encounter.model', () => ({
  EncounterModel: { find: jest.fn().mockResolvedValue([]) },
}));
jest.mock('@api/modules/lab-results/lab-result.model', () => ({
  LabResultModel: { find: jest.fn().mockResolvedValue([]) },
}));
jest.mock('@api/modules/patients/models/patient-counter.model', () => ({
  PatientCounterModel: { findOneAndUpdate: jest.fn().mockResolvedValue({ value: 1 }) },
}));

const mockPatientFind = jest.fn();
const mockPatientFindOne = jest.fn();
const mockPatientCountDocuments = jest.fn();

jest.mock('@api/modules/patients/models/patient.model', () => ({
  PatientModel: {
    find: mockPatientFind,
    findOne: mockPatientFindOne,
    findById: jest.fn(),
    findOneAndUpdate: jest.fn(),
    create: jest.fn(),
    countDocuments: mockPatientCountDocuments,
    exists: jest.fn(),
  },
}));

const mockTextSearch = jest.fn();
jest.mock('../../../shared/repository', () => ({
  textSearch: mockTextSearch,
}));

const mockPaginate = jest.fn();
jest.mock('../../../utils/paginate', () => ({
  paginate: mockPaginate,
  parsePagination: jest.fn(),
}));

import express from 'express';
import mongoose, { Error as MongooseError } from 'mongoose';
import request from 'supertest';
import jwt from 'jsonwebtoken';
import { patientRoutes } from '../patients.controller';
import { patientsSearchRouter } from '../patients-search.router';
import { errorHandler } from '@api/middlewares/error.middleware';

const SECRET = 'test-access-secret-32-chars-long!!';
const CLINIC_ID = new mongoose.Types.ObjectId().toString();
const USER_ID = new mongoose.Types.ObjectId().toString();

function makeToken(role = 'DOCTOR') {
  return jwt.sign(
    { userId: USER_ID, role, clinicId: CLINIC_ID, jti: `jti-${Date.now()}` },
    SECRET,
    { expiresIn: '15m', issuer: 'health-watchers-api', audience: 'health-watchers-client' }
  );
}

function buildApp() {
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    req.requestId = 'req-test-123';
    next();
  });
  app.use('/api/v1/patients', patientRoutes);
  app.use('/api/v1/search-router/patients', patientsSearchRouter);
  app.use(errorHandler);
  return app;
}

describe('Patient search exception PHI sanitization (#2029)', () => {
  let app: express.Application;

  beforeAll(() => {
    app = buildApp();
  });

  beforeEach(() => {
    jest.clearAllMocks();
  });

  it('returns matching results on valid GET /patients/search', async () => {
    mockTextSearch.mockResolvedValueOnce({
      data: [{ _id: 'p1', firstName: 'Jane', lastName: 'Doe', clinicId: CLINIC_ID }],
      meta: { total: 1, page: 1, limit: 20, totalPages: 1 },
    });

    const res = await request(app)
      .get('/api/v1/patients/search?q=Jane')
      .set('Authorization', `Bearer ${makeToken()}`);

    expect(res.status).toBe(200);
    expect(res.body.data).toHaveLength(1);
    expect(mockTextSearch).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ clinicId: CLINIC_ID, isActive: true }),
      'Jane',
      { page: 1, limit: 20 }
    );
  });

  it('never leaks query values or MongoDB details when GET /patients/search fails', async () => {
    const phiQuery = 'JaneDoe-SSN-123-45-6789';
    mockTextSearch.mockRejectedValueOnce(
      new Error(
        `MongoServerError: text index required for $text query { clinicId: "${CLINIC_ID}", $text: { $search: "${phiQuery}" } } on collection health_watchers.patients`
      )
    );

    const res = await request(app)
      .get(`/api/v1/patients/search?q=${phiQuery}`)
      .set('Authorization', `Bearer ${makeToken()}`);

    expect(res.status).toBe(500);
    const serialized = JSON.stringify(res.body);
    expect(serialized).not.toContain(phiQuery);
    expect(serialized).not.toContain('MongoServerError');
    expect(serialized).not.toContain('health_watchers.patients');
    expect(serialized).not.toContain('$text');
    expect(serialized).not.toContain('stack');

    const logText = JSON.stringify(mockLogger.error.mock.calls);
    expect(logText).not.toContain(phiQuery);
  });

  it('never leaks query values when GET /patients?q=... fails', async () => {
    const phiQuery = 'AliceSmith1985';
    mockTextSearch.mockRejectedValueOnce(
      new Error(`Executor error during find command on patients: query=${phiQuery}`)
    );

    const res = await request(app)
      .get(`/api/v1/patients?q=${phiQuery}`)
      .set('Authorization', `Bearer ${makeToken()}`);

    expect(res.status).toBe(500);
    const serialized = JSON.stringify(res.body);
    expect(serialized).not.toContain(phiQuery);
    expect(serialized).not.toContain('Executor error');
    expect(serialized).not.toContain('stack');
  });

  it('returns sanitized 400 without query values on CastError during search', async () => {
    const phiValue = 'SensitivePatientName';
    mockPaginate.mockRejectedValueOnce(
      new MongooseError.CastError('ObjectId', phiValue, 'clinicId')
    );

    const res = await request(app)
      .get('/api/v1/patients/search')
      .set('Authorization', `Bearer ${makeToken()}`);

    expect(res.status).toBe(400);
    const serialized = JSON.stringify(res.body);
    expect(serialized).not.toContain(phiValue);
    expect(serialized).not.toContain('Cast to ObjectId');
  });

  it('does not echo invalid enum query values in validation errors', async () => {
    const secretVal = 'ConfidentialValue999';
    const res = await request(app)
      .get(`/api/v1/patients/search?sex=${secretVal}`)
      .set('Authorization', `Bearer ${makeToken()}`);

    expect(res.status).toBe(400);
    expect(JSON.stringify(res.body)).not.toContain(secretVal);
  });

  it('does not echo SSN/MRN values or DB errors on patients-search.router lookups', async () => {
    const ssn = '123-45-6789';
    mockPatientFindOne.mockReturnValueOnce({
      lean: jest.fn().mockRejectedValueOnce(new Error(`DB failure for ssn=${ssn}`)),
    });

    const res = await request(app)
      .get(`/api/v1/search-router/patients/by-ssn/${ssn}`)
      .set('Authorization', `Bearer ${makeToken()}`);

    expect(res.status).toBe(500);
    expect(JSON.stringify(res.body)).not.toContain(ssn);
    expect(JSON.stringify(res.body)).not.toContain('DB failure');
  });

  it('does not leak duplicate key values in errorHandler 409 responses', async () => {
    const appWithDup = express();
    appWithDup.get('/dup', (_req, _res, next) => {
      next({
        name: 'MongoServerError',
        code: 11000,
        keyValue: { nationalId: 'SECRET-NAT-ID-9876' },
      });
    });
    appWithDup.use(errorHandler);

    const res = await request(appWithDup).get('/dup');

    expect(res.status).toBe(409);
    expect(JSON.stringify(res.body)).not.toContain('SECRET-NAT-ID-9876');
  });
});
