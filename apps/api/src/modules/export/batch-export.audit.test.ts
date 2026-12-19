process.env.MONGO_URI = 'mongodb://localhost:27017/test';
process.env.JWT_ACCESS_TOKEN_SECRET = 'test-access-secret-32-chars-long!!';
process.env.JWT_REFRESH_TOKEN_SECRET = 'test-refresh-secret-32-chars-long!';
process.env.API_PORT = '3001';

const mockAddExportJob = jest.fn();
const mockGetJobProgress = jest.fn();
const mockUpdateJobProgress = jest.fn();

jest.mock('@api/services/batch-queue', () => ({
  addExportJob: mockAddExportJob,
  getJobProgress: mockGetJobProgress,
  updateJobProgress: mockUpdateJobProgress,
}));

jest.mock('@api/services/progress-tracker', () => ({
  streamProgress: jest.fn(),
}));

const mockAuditLog = jest.fn().mockResolvedValue(undefined);
jest.mock('@api/modules/audit/audit.service', () => ({
  auditLog: mockAuditLog,
}));

const mockPatientFind = jest.fn();
const mockPatientCountDocuments = jest.fn();
const mockPatientFindById = jest.fn();
jest.mock('@api/modules/patients/models/patient.model', () => ({
  PatientModel: {
    find: mockPatientFind,
    countDocuments: mockPatientCountDocuments,
    findById: mockPatientFindById,
  },
}));

const mockEncounterFind = jest.fn();
jest.mock('@api/modules/encounters/encounter.model', () => ({
  EncounterModel: {
    find: mockEncounterFind,
  },
}));

const mockPaymentFind = jest.fn();
jest.mock('@api/modules/payments/models/payment-record.model', () => ({
  PaymentRecordModel: {
    find: mockPaymentFind,
  },
}));

const mockUserFind = jest.fn();
jest.mock('@api/modules/auth/models/user.model', () => ({
  UserModel: {
    find: mockUserFind,
  },
}));

jest.mock('@api/utils/logger', () => ({
  __esModule: true,
  default: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));

jest.mock('@api/middlewares/auth.middleware', () => ({
  authenticate: (req: any, _res: any, next: any) => {
    req.user = req.testUser ?? {
      userId: '507f1f77bcf86cd799439011',
      clinicId: '507f1f77bcf86cd799439022',
      role: 'CLINIC_ADMIN',
    };
    next();
  },
  requireRoles: () => (_req: any, _res: any, next: any) => next(),
}));

jest.mock('@api/middlewares/rate-limit.middleware', () => ({
  bulkExportLimiter: (_req: any, _res: any, next: any) => next(),
}));

import express from 'express';
import request from 'supertest';
import { Types } from 'mongoose';
import batchExportRouter from './batch-export.routes';
import exportRouter from './export.routes';
import { AuditLogModel } from '@api/modules/audit/audit.model';

function createApp() {
  const app = express();
  app.use(express.json());
  app.use('/api/v1/exports', batchExportRouter);
  app.use('/api/v1', exportRouter);
  return app;
}

function makeCursor(docs: unknown[]) {
  return {
    lean: () => ({
      cursor: () => ({
        async *[Symbol.asyncIterator]() {
          for (const d of docs) {
            yield d;
          }
        },
      }),
    }),
  };
}

describe('Patient bulk export immutable audit entries (#2033)', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  describe('POST /api/v1/exports/batch', () => {
    it('emits complete auditLog with userId, clinicId, jobId, and SUCCESS outcome', async () => {
      mockAddExportJob.mockResolvedValue('job-123');
      const app = createApp();

      const res = await request(app)
        .post('/api/v1/exports/batch')
        .send({ type: 'patient', format: 'csv' });

      expect(res.status).toBe(202);
      expect(res.body.jobId).toBe('job-123');
      expect(mockAuditLog).toHaveBeenCalledTimes(1);
      expect(mockAuditLog).toHaveBeenCalledWith(
        expect.objectContaining({
          action: 'EXPORT_BULK_PATIENT_DATA',
          resourceType: 'BatchExport',
          resourceId: 'job-123',
          userId: '507f1f77bcf86cd799439011',
          clinicId: '507f1f77bcf86cd799439022',
          outcome: 'SUCCESS',
          metadata: expect.objectContaining({
            exportType: 'patient',
            format: 'csv',
            jobId: 'job-123',
          }),
        }),
        expect.anything()
      );
    });

    it('emits FAILURE auditLog when export type is invalid', async () => {
      const app = createApp();

      const res = await request(app)
        .post('/api/v1/exports/batch')
        .send({ type: 'invalid-type', format: 'json' });

      expect(res.status).toBe(400);
      expect(mockAuditLog).toHaveBeenCalledWith(
        expect.objectContaining({
          outcome: 'FAILURE',
          userId: '507f1f77bcf86cd799439011',
          clinicId: '507f1f77bcf86cd799439022',
        }),
        expect.anything()
      );
    });
  });

  describe('GET /api/v1/exports/stream/:type/:format', () => {
    it('emits immutable auditLog with exact recordCount before completing JSON patient stream', async () => {
      mockAddExportJob.mockResolvedValue('direct-job-1');
      mockPatientCountDocuments.mockResolvedValue(2);
      mockPatientFind.mockReturnValue(
        makeCursor([
          { systemId: 'P-1', firstName: 'A', lastName: 'B' },
          { systemId: 'P-2', firstName: 'C', lastName: 'D' },
        ])
      );

      const app = createApp();
      const res = await request(app).get('/api/v1/exports/stream/patient/json');

      expect(res.status).toBe(200);
      expect(mockAuditLog).toHaveBeenCalledTimes(1);
      expect(mockAuditLog).toHaveBeenCalledWith(
        expect.objectContaining({
          action: 'EXPORT_BULK_PATIENT_DATA',
          resourceType: 'BatchExport',
          userId: '507f1f77bcf86cd799439011',
          clinicId: '507f1f77bcf86cd799439022',
          outcome: 'SUCCESS',
          metadata: expect.objectContaining({
            exportType: 'patient',
            format: 'json',
            recordCount: 2,
          }),
        }),
        expect.anything()
      );
    });

    it('emits FAILURE auditLog when streaming export throws', async () => {
      mockAddExportJob.mockResolvedValue('direct-job-err');
      mockPatientCountDocuments.mockRejectedValue(new Error('DB connection lost'));

      const app = createApp();
      const res = await request(app).get('/api/v1/exports/stream/patient/csv');

      expect(res.status).toBe(500);
      expect(mockAuditLog).toHaveBeenCalledWith(
        expect.objectContaining({
          action: 'EXPORT_BULK_PATIENT_DATA',
          outcome: 'FAILURE',
          userId: '507f1f77bcf86cd799439011',
          clinicId: '507f1f77bcf86cd799439022',
          metadata: expect.objectContaining({
            exportType: 'patient',
            format: 'csv',
            error: 'DB connection lost',
          }),
        }),
        expect.anything()
      );
    });
  });

  describe('Clinic bulk ZIP export & tenant isolation', () => {
    it('awaits auditLog with full record counts for /clinics/:id/export', async () => {
      const clinicId = new Types.ObjectId().toString();
      mockPatientFind.mockReturnValue({
        lean: jest.fn().mockResolvedValue([{ _id: new Types.ObjectId(), systemId: 'P-1' }]),
      });
      mockEncounterFind.mockReturnValue({ lean: jest.fn().mockResolvedValue([]) });
      mockPaymentFind.mockReturnValue({ lean: jest.fn().mockResolvedValue([]) });
      mockUserFind.mockReturnValue({
        select: jest.fn().mockReturnValue({ lean: jest.fn().mockResolvedValue([]) }),
      });

      const app = createApp();
      const res = await request(app).get(`/api/v1/clinics/${clinicId}/export`);

      expect(res.status).toBe(200);
      expect(mockAuditLog).toHaveBeenCalledWith(
        expect.objectContaining({
          action: 'EXPORT_BULK_PATIENT_DATA',
          resourceType: 'Clinic',
          resourceId: clinicId,
          outcome: 'SUCCESS',
          metadata: expect.objectContaining({
            format: 'zip',
            patientCount: 1,
            recordCount: 1,
          }),
        }),
        expect.anything()
      );
    });

    it('blocks cross-clinic progress inspection', async () => {
      mockGetJobProgress.mockReturnValue({
        clinicId: 'other-clinic-id',
        total: 10,
        processed: 5,
        percentage: 50,
        estimatedTimeRemainingMs: 1000,
        throughputPerSecond: 5,
        status: 'processing',
      });

      const app = createApp();
      const res = await request(app).get('/api/v1/exports/progress/job-999');

      expect(res.status).toBe(404);
    });
  });

  describe('AuditLogModel export actions and immutability', () => {
    it('accepts EXPORT_BULK_PATIENT_DATA and EXPORT_RESEARCH_DATA in schema enum', () => {
      const actionPath = AuditLogModel.schema.path('action') as unknown as {
        enumValues: string[];
      };
      expect(actionPath.enumValues).toContain('EXPORT_BULK_PATIENT_DATA');
      expect(actionPath.enumValues).toContain('EXPORT_RESEARCH_DATA');
      expect(actionPath.enumValues).toContain('EXPORT_SCHEDULE_CREATED');
    });
  });
});
