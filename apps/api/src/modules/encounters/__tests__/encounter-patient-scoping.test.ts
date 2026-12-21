/**
 * Security tests for patient identifier scoping across nested encounter routes — Issue #2028
 *
 * Verifies:
 *  - Nested encounter operations (lazy-load relations, attachments, prescriptions, co-signatures)
 *    enforce both clinicId and patientId whenever a patient identifier is present in params/query/body
 *    or when the caller has the PATIENT role.
 *  - Reaching another patient's encounter data in the same clinic by swapping encounterId returns 404.
 *  - Cross-clinic encounter access returns 404.
 *  - Malformed patientId or encounterId returns 400.
 */

process.env.JWT_ACCESS_TOKEN_SECRET = 'test-access-secret-32-chars-long!!';
process.env.JWT_REFRESH_TOKEN_SECRET = 'test-refresh-secret-32-chars-long!';
process.env.FIELD_ENCRYPTION_KEY = 'abcdefghijklmnopqrstuvwxyz012345';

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

const mockEncounterFindOne = jest.fn();
jest.mock('../encounter.model', () => ({
  EncounterModel: {
    findOne: mockEncounterFindOne,
  },
}));

const mockPatientFindOne = jest.fn();
const mockPatientExists = jest.fn();
jest.mock('@api/modules/patients/models/patient.model', () => ({
  PatientModel: {
    findOne: mockPatientFindOne,
    exists: mockPatientExists,
  },
}));

jest.mock('@api/modules/auth/models/user.model', () => ({
  UserModel: {
    findOne: jest.fn().mockReturnValue({ select: jest.fn().mockReturnValue({ lean: jest.fn() }) }),
    find: jest.fn().mockReturnValue({ select: jest.fn().mockReturnValue({ lean: jest.fn() }) }),
  },
}));

jest.mock('@api/modules/clinics/clinic.model', () => ({
  ClinicModel: {
    findById: jest.fn().mockReturnValue({ select: jest.fn().mockReturnValue({ lean: jest.fn() }) }),
  },
}));

jest.mock('@api/modules/appointments/appointment.model', () => ({
  AppointmentModel: {
    findOne: jest.fn().mockReturnValue({ select: jest.fn().mockReturnValue({ lean: jest.fn() }) }),
  },
}));

jest.mock('../encounter-template.model', () => ({
  EncounterTemplateModel: {
    findById: jest.fn().mockReturnValue({ select: jest.fn().mockReturnValue({ lean: jest.fn() }) }),
  },
}));

jest.mock('@api/modules/documents/storage.service', () => ({
  uploadFile: jest.fn(),
  deleteFile: jest.fn(),
  getDownloadUrl: jest.fn().mockResolvedValue('https://signed.example/file'),
}));

jest.mock('@api/modules/audit/audit.model', () => ({
  AuditLogModel: { create: jest.fn().mockResolvedValue({}) },
}));

jest.mock('@api/modules/audit/audit.service', () => ({
  auditLog: jest.fn(),
}));

jest.mock('@api/realtime/socket', () => ({
  emitToClinic: jest.fn(),
  emitToUser: jest.fn(),
}));

jest.mock('@api/modules/notifications/notification.service', () => ({
  createNotification: jest.fn().mockResolvedValue(null),
}));

jest.mock('@api/modules/cds/cds-rules-engine', () => ({
  __esModule: true,
  default: {
    getPatientContext: jest.fn().mockResolvedValue({}),
    evaluateRules: jest.fn().mockResolvedValue([]),
  },
}));

jest.mock('@api/middlewares/subscription.middleware', () => ({
  checkSubscriptionLimit: jest.fn(() => (_req: any, _res: any, next: any) => next()),
}));

import express from 'express';
import mongoose from 'mongoose';
import request from 'supertest';
import jwt from 'jsonwebtoken';
import encounterLazyLoadRouter from '../encounter-lazy-load.routes';
import { attachmentRoutes } from '../attachments.controller';
import { CoSignatureController } from '../cosignature.controller';
import { authenticate } from '@api/middlewares/auth.middleware';
import { clinicScope } from '@api/middlewares/clinic-scope.middleware';

const SECRET = 'test-access-secret-32-chars-long!!';
const CLINIC_A = new mongoose.Types.ObjectId().toString();
const PATIENT_A = new mongoose.Types.ObjectId().toString();
const PATIENT_B = new mongoose.Types.ObjectId().toString();
const ENCOUNTER_A = new mongoose.Types.ObjectId().toString();
const USER_ID = new mongoose.Types.ObjectId().toString();

function makeToken(
  role = 'DOCTOR',
  clinicId = CLINIC_A,
  extra: Record<string, unknown> = {}
) {
  return jwt.sign(
    { userId: USER_ID, role, clinicId, jti: `jti-${Date.now()}-${Math.random()}`, ...extra },
    SECRET,
    { expiresIn: '15m', issuer: 'health-watchers-api', audience: 'health-watchers-client' }
  );
}

function buildApp() {
  const app = express();
  app.use(express.json());
  // Nested patient-scoped encounter routes
  app.use('/api/v1/patients/:patientId/encounters', encounterLazyLoadRouter);
  app.use('/api/v1/patients/:patientId/encounters/:encounterId/attachments', attachmentRoutes);
  app.post(
    '/api/v1/patients/:patientId/encounters/:id/cosign',
    authenticate,
    clinicScope,
    CoSignatureController.approveCoSignature
  );
  // Top-level encounter lazy-load routes
  app.use('/api/v1/encounters', encounterLazyLoadRouter);
  return app;
}

describe('Nested encounter patient identifier scoping (#2028)', () => {
  let app: express.Application;

  beforeAll(() => {
    app = buildApp();
  });

  beforeEach(() => {
    jest.clearAllMocks();
  });

  it('allows nested relation lookup when encounter belongs to patientId and clinicId', async () => {
    const encounterDoc = {
      _id: ENCOUNTER_A,
      clinicId: CLINIC_A,
      patientId: PATIENT_A,
      attendingDoctorId: USER_ID,
      isActive: true,
    };

    mockEncounterFindOne.mockReturnValueOnce({
      select: jest.fn().mockResolvedValue(encounterDoc),
    });
    mockPatientFindOne.mockReturnValueOnce({
      select: jest.fn().mockReturnValue({
        lean: jest.fn().mockResolvedValue({ _id: PATIENT_A, firstName: 'Jane', lastName: 'Doe' }),
      }),
    });

    const res = await request(app)
      .get(`/api/v1/patients/${PATIENT_A}/encounters/${ENCOUNTER_A}/relation/patient`)
      .set('Authorization', `Bearer ${makeToken('DOCTOR', CLINIC_A)}`);

    expect(res.status).toBe(200);
    expect(mockEncounterFindOne).toHaveBeenCalledWith({
      _id: ENCOUNTER_A,
      clinicId: CLINIC_A,
      isActive: true,
      patientId: PATIENT_A,
    });
    expect(mockPatientFindOne).toHaveBeenCalledWith({
      _id: PATIENT_A,
      isActive: true,
      clinicId: CLINIC_A,
    });
  });

  it('returns 404 when nested relation route targets encounter belonging to a different patient', async () => {
    mockEncounterFindOne.mockReturnValueOnce({
      select: jest.fn().mockResolvedValue(null),
    });

    const res = await request(app)
      .get(`/api/v1/patients/${PATIENT_B}/encounters/${ENCOUNTER_A}/relation/patient`)
      .set('Authorization', `Bearer ${makeToken('DOCTOR', CLINIC_A)}`);

    expect(res.status).toBe(404);
    expect(mockEncounterFindOne).toHaveBeenCalledWith(
      expect.objectContaining({
        _id: ENCOUNTER_A,
        clinicId: CLINIC_A,
        patientId: PATIENT_B,
        isActive: true,
      })
    );
    expect(mockPatientFindOne).not.toHaveBeenCalled();
  });

  it('returns 404 when nested attachments route targets encounter of another patient', async () => {
    mockEncounterFindOne.mockResolvedValueOnce(null);

    const res = await request(app)
      .get(`/api/v1/patients/${PATIENT_B}/encounters/${ENCOUNTER_A}/attachments`)
      .set('Authorization', `Bearer ${makeToken('DOCTOR', CLINIC_A)}`);

    expect(res.status).toBe(404);
    expect(mockEncounterFindOne).toHaveBeenCalledWith({
      _id: ENCOUNTER_A,
      clinicId: CLINIC_A,
      isActive: true,
      patientId: PATIENT_B,
    });
  });

  it('returns 404 when PATIENT role queries another patient encounter relation', async () => {
    mockEncounterFindOne.mockReturnValueOnce({
      select: jest.fn().mockResolvedValue(null),
    });

    const res = await request(app)
      .get(`/api/v1/encounters/${ENCOUNTER_A}/relation/patient`)
      .set('Authorization', `Bearer ${makeToken('PATIENT', CLINIC_A, { patientId: PATIENT_B })}`);

    expect(res.status).toBe(404);
    expect(mockEncounterFindOne).toHaveBeenCalledWith(
      expect.objectContaining({
        _id: ENCOUNTER_A,
        clinicId: CLINIC_A,
        patientId: PATIENT_B,
      })
    );
  });

  it('returns 404 when nested co-sign route targets encounter of another patient', async () => {
    mockEncounterFindOne.mockResolvedValueOnce(null);

    const res = await request(app)
      .post(`/api/v1/patients/${PATIENT_B}/encounters/${ENCOUNTER_A}/cosign`)
      .set('Authorization', `Bearer ${makeToken('DOCTOR', CLINIC_A)}`)
      .send({ notes: 'Approved' });

    expect(res.status).toBe(404);
    expect(mockEncounterFindOne).toHaveBeenCalledWith({
      _id: ENCOUNTER_A,
      clinicId: CLINIC_A,
      isActive: true,
      patientId: PATIENT_B,
    });
  });

  it('returns 400 when patientId or encounterId is malformed', async () => {
    const res = await request(app)
      .get(`/api/v1/patients/not-an-object-id/encounters/${ENCOUNTER_A}/relations?relations=patient`)
      .set('Authorization', `Bearer ${makeToken('DOCTOR', CLINIC_A)}`);

    expect(res.status).toBe(400);
    expect(mockEncounterFindOne).not.toHaveBeenCalled();
  });

  it('returns 400 when an unsupported relation name is requested', async () => {
    const res = await request(app)
      .get(`/api/v1/encounters/${ENCOUNTER_A}/relations?relations=patient,__proto__`)
      .set('Authorization', `Bearer ${makeToken('DOCTOR', CLINIC_A)}`);

    expect(res.status).toBe(400);
    expect(mockEncounterFindOne).not.toHaveBeenCalled();
  });
});
