/**
 * Focused coverage for issue #2096. `reminderSent24h`/`reminderSent1h` are
 * one-shot flags that `sendAppointmentReminders` (appointment-reminder-job.ts)
 * never clears once set. Without resetting them on reschedule, an appointment
 * moved to a new time that still falls inside an already-fired reminder
 * window (e.g. moved from 20h out to 23h out) would silently get no reminder
 * at all for the new time. `PUT /appointments/:id` must reset both flags
 * whenever `scheduledAt` actually changes, and must leave them untouched when
 * it doesn't (e.g. a status-only update).
 */
process.env.MONGO_URI = 'mongodb://localhost:27017/test';
process.env.JWT_ACCESS_TOKEN_SECRET = 'abcdefghijklmnopqrstuvwxyz012345';
process.env.JWT_REFRESH_TOKEN_SECRET = 'abcdefghijklmnopqrstuvwxyz012345';
process.env.API_PORT = '3001';
process.env.NODE_ENV = 'test';

jest.mock('@health-watchers/config', () => ({
  config: {
    jwt: {
      accessTokenSecret: 'abcdefghijklmnopqrstuvwxyz012345',
      refreshTokenSecret: 'abcdefghijklmnopqrstuvwxyz012345',
      issuer: 'health-watchers-api',
      audience: 'health-watchers-client',
    },
    apiPort: '3001',
    nodeEnv: 'test',
    mongoUri: '',
    stellarNetwork: 'testnet',
    horizonUrl: '',
    stellarSecretKey: '',
    stellar: { network: 'testnet', horizonUrl: '', secretKey: '', platformPublicKey: '' },
    supportedAssets: ['XLM'],
    stellarServiceUrl: '',
    geminiApiKey: '',
    fieldEncryptionKey: '',
    webUrl: 'http://localhost:3000',
  },
}));

jest.mock('@api/utils/logger', () => ({
  __esModule: true,
  default: { info: jest.fn(), error: jest.fn(), warn: jest.fn(), debug: jest.fn() },
}));

jest.mock(
  '@api/modules/outbox/outbox.service',
  () => require('@api/modules/outbox/__tests__/inline-outbox').inlineOutboxService
);

jest.mock('@api/realtime/socket', () => ({
  emitToUser: jest.fn(),
  getIO: jest.fn(),
  emitToClinic: jest.fn(),
}));

jest.mock('@api/services/socket.service', () => ({
  SocketService: {
    getInstance: () => ({
      emitAppointmentUpdate: jest.fn(),
      emitToClinic: jest.fn(),
      emitToUser: jest.fn(),
    }),
  },
}));

jest.mock('../schedules/schedules.service', () => ({
  isStaffAvailable: jest.fn().mockResolvedValue(true),
}));

const mockFindOne = jest.fn();
const mockFind = jest.fn();
const mockFindOneAndUpdate = jest.fn();
const mockCreate = jest.fn();
const mockCountDocuments = jest.fn();

jest.mock('@api/modules/appointments/appointment.model', () => ({
  AppointmentModel: {
    findOne: mockFindOne,
    find: mockFind,
    findOneAndUpdate: mockFindOneAndUpdate,
    create: mockCreate,
    countDocuments: mockCountDocuments,
  },
}));

jest.mock('../notifications/notification.model', () => ({
  NotificationModel: { create: jest.fn() },
}));

jest.mock('@api/middlewares/auth.middleware', () => ({
  authenticate: (req: any, _res: any, next: any) => {
    req.user = { userId: DOCTOR_ID, clinicId: CLINIC_ID, role: 'DOCTOR' };
    next();
  },
}));

import request from 'supertest';
import express from 'express';
import { Types } from 'mongoose';
import { appointmentRoutes } from './appointments.controller';

const CLINIC_ID = '507f1f77bcf86cd799439001';
const DOCTOR_ID = '507f1f77bcf86cd799439002';
const PATIENT_ID = '507f1f77bcf86cd799439003';
const APPT_ID = '507f1f77bcf86cd799439010';

const baseAppointment = {
  _id: APPT_ID,
  patientId: new Types.ObjectId(PATIENT_ID),
  doctorId: new Types.ObjectId(DOCTOR_ID),
  clinicId: new Types.ObjectId(CLINIC_ID),
  scheduledAt: new Date('2026-06-01T10:00:00Z'),
  duration: 30,
  type: 'consultation',
  status: 'confirmed',
  chiefComplaint: 'headache',
  reminderSent24h: true,
  reminderSent1h: false,
};

function leanResult(doc: unknown) {
  return { lean: () => Promise.resolve(doc) };
}

const app = express();
app.use(express.json());
app.use('/api/v1/appointments', appointmentRoutes);

beforeEach(() => {
  jest.clearAllMocks();
  mockFind.mockReturnValue({ select: () => ({ lean: () => Promise.resolve([]) }) });
  mockFindOneAndUpdate.mockReturnValue(leanResult({ ...baseAppointment }));
});

describe('PUT /api/v1/appointments/:id — reminder flag reset on reschedule (#2096)', () => {
  it('resets reminderSent24h/1h when scheduledAt changes', async () => {
    mockFindOne.mockResolvedValue({ ...baseAppointment });

    const res = await request(app)
      .put(`/api/v1/appointments/${APPT_ID}`)
      .send({ scheduledAt: '2026-06-02T10:00:00.000Z' });

    expect(res.status).toBe(200);
    expect(mockFindOneAndUpdate).toHaveBeenCalledWith(
      expect.objectContaining({ _id: APPT_ID, clinicId: CLINIC_ID }),
      expect.objectContaining({ reminderSent24h: false, reminderSent1h: false }),
      expect.anything()
    );
  });

  it('leaves reminderSent24h/1h untouched on a status-only update', async () => {
    mockFindOne.mockResolvedValue({ ...baseAppointment });

    const res = await request(app)
      .put(`/api/v1/appointments/${APPT_ID}`)
      .send({ status: 'completed' });

    expect(res.status).toBe(200);
    const [, update] = mockFindOneAndUpdate.mock.calls[0];
    expect(update).not.toHaveProperty('reminderSent24h');
    expect(update).not.toHaveProperty('reminderSent1h');
  });
});
