/**
 * Unit and concurrency tests for medication reconciliation — Issue #2031
 *
 * Covers:
 *  - Deduplication of duplicate drug entries within a single reconciliation batch
 *  - Concurrent reconciliation requests (only one active record per drug; E11000 race recovery)
 *  - Stale update rejection (older sourceUpdatedAt or mismatched expectedVersion)
 *  - Atomic conditional update conflict detection
 *  - Tenant isolation and malformed input validation on POST /api/v1/medications/reconcile
 */

process.env.JWT_ACCESS_TOKEN_SECRET = 'test-access-secret-32-chars-long!!';
process.env.JWT_REFRESH_TOKEN_SECRET = 'test-refresh-secret-32-chars-long!';

jest.mock('@api/utils/logger', () => ({
  __esModule: true,
  default: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));

jest.mock('@api/services/token-denylist.service', () => ({
  isDenylisted: jest.fn().mockResolvedValue(false),
  isInvalidatedForUser: jest.fn().mockResolvedValue(false),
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
  },
}));

const mockMedFindOne = jest.fn();
const mockMedFind = jest.fn();
const mockMedCreate = jest.fn();
const mockMedFindOneAndUpdate = jest.fn();

jest.mock('../medication-history.model', () => {
  const actual = jest.requireActual('../medication-history.model');
  return {
    ...actual,
    MedicationHistoryModel: {
      findOne: mockMedFindOne,
      find: mockMedFind,
      create: mockMedCreate,
      findOneAndUpdate: mockMedFindOneAndUpdate,
    },
  };
});

const mockPatientFindOne = jest.fn();
jest.mock('@api/modules/patients/models/patient.model', () => ({
  PatientModel: {
    findOne: mockPatientFindOne,
  },
}));

import express from 'express';
import mongoose from 'mongoose';
import request from 'supertest';
import jwt from 'jsonwebtoken';
import {
  MedicationConflictError,
  MedicationReconciliationService,
  MedicationValidationError,
} from '../medication-reconciliation.service';
import medicationReconciliationRouter from '../medication-reconciliation.routes';

const SECRET = 'test-access-secret-32-chars-long!!';
const CLINIC_A = new mongoose.Types.ObjectId().toString();
const PATIENT_A = new mongoose.Types.ObjectId().toString();
const USER_ID = new mongoose.Types.ObjectId().toString();
const ENCOUNTER_ID = new mongoose.Types.ObjectId().toString();

function makeToken(clinicId = CLINIC_A, role = 'DOCTOR') {
  return jwt.sign(
    { userId: USER_ID, role, clinicId, jti: `jti-${Date.now()}-${Math.random()}` },
    SECRET,
    { expiresIn: '15m', issuer: 'health-watchers-api', audience: 'health-watchers-client' }
  );
}

function buildApp() {
  const app = express();
  app.use(express.json());
  app.use('/api/v1/medications', medicationReconciliationRouter);
  return app;
}

describe('MedicationReconciliationService (#2031)', () => {
  let service: MedicationReconciliationService;

  beforeEach(() => {
    jest.clearAllMocks();
    service = new MedicationReconciliationService();
  });

  it('deduplicates repeated drugs in a single batch by keeping the newest update', async () => {
    mockMedFindOne.mockResolvedValue(null);
    mockMedCreate.mockImplementation(async (doc) => ({
      _id: new mongoose.Types.ObjectId(),
      ...doc,
    }));

    const result = await service.reconcile({
      clinicId: CLINIC_A,
      patientId: PATIENT_A,
      actorId: USER_ID,
      encounterId: ENCOUNTER_ID,
      items: [
        {
          medicationName: 'Metformin',
          dosage: '500mg',
          frequency: 'twice daily',
          sourceUpdatedAt: '2026-10-01T10:00:00.000Z',
        },
        {
          medicationName: '  metformin  ',
          dosage: '1000mg',
          frequency: 'once daily',
          sourceUpdatedAt: '2026-10-02T10:00:00.000Z',
        },
        {
          medicationName: 'METFORMIN',
          dosage: '250mg',
          frequency: 'once daily',
          sourceUpdatedAt: '2026-09-30T10:00:00.000Z',
        },
      ],
    });

    expect(mockMedCreate).toHaveBeenCalledTimes(1);
    expect(mockMedCreate).toHaveBeenCalledWith(
      expect.objectContaining({
        normalizedName: 'metformin',
        dosage: '1000mg',
        version: 1,
      })
    );
    expect(result.summary).toEqual({
      created: 1,
      updated: 0,
      deduplicated: 2,
      staleSkipped: 0,
    });
  });

  it('serializes concurrent reconciliation calls and prevents duplicate inserts', async () => {
    let storedRecord: Record<string, unknown> | null = null;

    mockMedFindOne.mockImplementation(async () => storedRecord);
    mockMedCreate.mockImplementation(async (doc) => {
      await new Promise((r) => setTimeout(r, 15));
      storedRecord = { _id: new mongoose.Types.ObjectId(), ...doc };
      return storedRecord;
    });
    mockMedFindOneAndUpdate.mockImplementation(async (_filter, update) => {
      storedRecord = {
        ...storedRecord,
        ...(update.$set as Record<string, unknown>),
        version: ((storedRecord?.version as number) ?? 0) + 1,
      };
      return storedRecord;
    });

    const [first, second] = await Promise.all([
      service.reconcile({
        clinicId: CLINIC_A,
        patientId: PATIENT_A,
        actorId: USER_ID,
        items: [
          {
            medicationName: 'Lisinopril',
            dosage: '10mg',
            frequency: 'daily',
            sourceUpdatedAt: '2026-10-01T10:00:00.000Z',
          },
        ],
      }),
      service.reconcile({
        clinicId: CLINIC_A,
        patientId: PATIENT_A,
        actorId: USER_ID,
        items: [
          {
            medicationName: 'lisinopril',
            dosage: '20mg',
            frequency: 'daily',
            sourceUpdatedAt: '2026-10-01T11:00:00.000Z',
          },
        ],
      }),
    ]);

    expect(mockMedCreate).toHaveBeenCalledTimes(1);
    expect(mockMedFindOneAndUpdate).toHaveBeenCalledTimes(1);
    expect(first.summary.created).toBe(1);
    expect(second.summary.updated).toBe(1);
    expect(storedRecord?.dosage).toBe('20mg');
    expect(storedRecord?.version).toBe(2);
  });

  it('recovers from E11000 duplicate-key race by updating the winning record conditionally', async () => {
    const winningRecord = {
      _id: new mongoose.Types.ObjectId(),
      patientId: new mongoose.Types.ObjectId(PATIENT_A),
      clinicId: new mongoose.Types.ObjectId(CLINIC_A),
      medicationName: 'Warfarin',
      normalizedName: 'warfarin',
      dosage: '5mg',
      frequency: 'daily',
      active: true,
      version: 1,
      sourceUpdatedAt: new Date('2026-10-01T09:00:00.000Z'),
    };

    mockMedFindOne.mockResolvedValueOnce(null).mockResolvedValueOnce(winningRecord);
    mockMedCreate.mockRejectedValueOnce({ code: 11000 });
    mockMedFindOneAndUpdate.mockResolvedValueOnce({
      ...winningRecord,
      dosage: '7.5mg',
      version: 2,
    });

    const result = await service.reconcile({
      clinicId: CLINIC_A,
      patientId: PATIENT_A,
      actorId: USER_ID,
      items: [
        {
          medicationName: 'Warfarin',
          dosage: '7.5mg',
          frequency: 'daily',
          sourceUpdatedAt: '2026-10-01T12:00:00.000Z',
        },
      ],
    });

    expect(result.summary.updated).toBe(1);
    expect(result.records[0]?.dosage).toBe('7.5mg');
  });

  it('rejects stale updates when sourceUpdatedAt is older than stored record', async () => {
    mockMedFindOne.mockResolvedValueOnce({
      _id: new mongoose.Types.ObjectId(),
      patientId: new mongoose.Types.ObjectId(PATIENT_A),
      clinicId: new mongoose.Types.ObjectId(CLINIC_A),
      medicationName: 'Atorvastatin',
      normalizedName: 'atorvastatin',
      active: true,
      version: 3,
      sourceUpdatedAt: new Date('2026-10-05T12:00:00.000Z'),
    });

    await expect(
      service.reconcile({
        clinicId: CLINIC_A,
        patientId: PATIENT_A,
        actorId: USER_ID,
        items: [
          {
            medicationName: 'Atorvastatin',
            dosage: '10mg',
            frequency: 'nightly',
            sourceUpdatedAt: '2026-10-04T12:00:00.000Z',
          },
        ],
      })
    ).rejects.toThrow(MedicationConflictError);

    expect(mockMedFindOneAndUpdate).not.toHaveBeenCalled();
  });

  it('skips stale updates cleanly when onStale is set to skip', async () => {
    mockMedFindOne.mockResolvedValueOnce({
      _id: new mongoose.Types.ObjectId(),
      patientId: new mongoose.Types.ObjectId(PATIENT_A),
      clinicId: new mongoose.Types.ObjectId(CLINIC_A),
      medicationName: 'Atorvastatin',
      normalizedName: 'atorvastatin',
      active: true,
      version: 3,
      sourceUpdatedAt: new Date('2026-10-05T12:00:00.000Z'),
    });

    const result = await service.reconcile({
      clinicId: CLINIC_A,
      patientId: PATIENT_A,
      actorId: USER_ID,
      onStale: 'skip',
      items: [
        {
          medicationName: 'Atorvastatin',
          dosage: '10mg',
          frequency: 'nightly',
          sourceUpdatedAt: '2026-10-04T12:00:00.000Z',
        },
      ],
    });

    expect(result.summary.staleSkipped).toBe(1);
    expect(result.summary.updated).toBe(0);
    expect(mockMedFindOneAndUpdate).not.toHaveBeenCalled();
  });

  it('rejects updates when expectedVersion does not match stored version', async () => {
    mockMedFindOne.mockResolvedValueOnce({
      _id: new mongoose.Types.ObjectId(),
      patientId: new mongoose.Types.ObjectId(PATIENT_A),
      clinicId: new mongoose.Types.ObjectId(CLINIC_A),
      medicationName: 'Metformin',
      normalizedName: 'metformin',
      active: true,
      version: 4,
    });

    await expect(
      service.reconcile({
        clinicId: CLINIC_A,
        patientId: PATIENT_A,
        actorId: USER_ID,
        items: [
          {
            medicationName: 'Metformin',
            dosage: '850mg',
            frequency: 'twice daily',
            expectedVersion: 3,
          },
        ],
      })
    ).rejects.toThrow(MedicationConflictError);
  });

  it('throws MedicationConflictError when atomic findOneAndUpdate detects concurrent bump', async () => {
    mockMedFindOne.mockResolvedValueOnce({
      _id: new mongoose.Types.ObjectId(),
      patientId: new mongoose.Types.ObjectId(PATIENT_A),
      clinicId: new mongoose.Types.ObjectId(CLINIC_A),
      medicationName: 'Metformin',
      normalizedName: 'metformin',
      active: true,
      version: 2,
    });
    mockMedFindOneAndUpdate.mockResolvedValueOnce(null);

    await expect(
      service.reconcile({
        clinicId: CLINIC_A,
        patientId: PATIENT_A,
        actorId: USER_ID,
        items: [
          {
            medicationName: 'Metformin',
            dosage: '850mg',
            frequency: 'twice daily',
            expectedVersion: 2,
          },
        ],
      })
    ).rejects.toThrow(MedicationConflictError);
  });

  it('rejects malformed dates and empty batches', async () => {
    await expect(
      service.reconcile({
        clinicId: CLINIC_A,
        patientId: PATIENT_A,
        actorId: USER_ID,
        items: [],
      })
    ).rejects.toThrow(MedicationValidationError);

    await expect(
      service.reconcile({
        clinicId: CLINIC_A,
        patientId: PATIENT_A,
        actorId: USER_ID,
        items: [
          {
            medicationName: 'Metformin',
            dosage: '500mg',
            frequency: 'daily',
            startDate: '2026-10-10',
            endDate: '2026-10-01',
          },
        ],
      })
    ).rejects.toThrow(MedicationValidationError);
  });
});

describe('POST /api/v1/medications/reconcile (#2031)', () => {
  let app: express.Application;

  beforeAll(() => {
    app = buildApp();
  });

  beforeEach(() => {
    jest.clearAllMocks();
  });

  it('returns 404 when patient does not belong to the caller clinic', async () => {
    mockPatientFindOne.mockReturnValueOnce({
      lean: jest.fn().mockResolvedValue(null),
    });

    const res = await request(app)
      .post('/api/v1/medications/reconcile')
      .set('Authorization', `Bearer ${makeToken(CLINIC_A, 'DOCTOR')}`)
      .send({
        patientId: PATIENT_A,
        items: [{ medicationName: 'Metformin', dosage: '500mg', frequency: 'daily' }],
      });

    expect(res.status).toBe(404);
    expect(mockPatientFindOne).toHaveBeenCalledWith({
      _id: PATIENT_A,
      clinicId: CLINIC_A,
      isActive: true,
    });
  });

  it('returns 409 when reconciling with stale version', async () => {
    mockPatientFindOne.mockReturnValueOnce({
      lean: jest.fn().mockResolvedValue({ _id: PATIENT_A, clinicId: CLINIC_A }),
    });
    mockMedFindOne.mockResolvedValueOnce({
      _id: new mongoose.Types.ObjectId(),
      patientId: new mongoose.Types.ObjectId(PATIENT_A),
      clinicId: new mongoose.Types.ObjectId(CLINIC_A),
      medicationName: 'Metformin',
      normalizedName: 'metformin',
      active: true,
      version: 2,
    });

    const res = await request(app)
      .post('/api/v1/medications/reconcile')
      .set('Authorization', `Bearer ${makeToken(CLINIC_A, 'DOCTOR')}`)
      .send({
        patientId: PATIENT_A,
        items: [
          {
            medicationName: 'Metformin',
            dosage: '1000mg',
            frequency: 'daily',
            expectedVersion: 1,
          },
        ],
      });

    expect(res.status).toBe(409);
    expect(res.body.code).toBe('STALE_VERSION');
  });

  it('returns 400 for malformed input payloads', async () => {
    const res = await request(app)
      .post('/api/v1/medications/reconcile')
      .set('Authorization', `Bearer ${makeToken(CLINIC_A, 'DOCTOR')}`)
      .send({
        patientId: 'invalid-id',
        items: [],
      });

    expect(res.status).toBe(400);
  });

  it('returns 403 for PATIENT role', async () => {
    const res = await request(app)
      .post('/api/v1/medications/reconcile')
      .set('Authorization', `Bearer ${makeToken(CLINIC_A, 'PATIENT')}`)
      .send({
        patientId: PATIENT_A,
        items: [{ medicationName: 'Metformin', dosage: '500mg', frequency: 'daily' }],
      });

    expect(res.status).toBe(403);
  });
});
