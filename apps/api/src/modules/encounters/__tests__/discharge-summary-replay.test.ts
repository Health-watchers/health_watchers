import mongoose, { Types } from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { DischargeSummaryService } from '../discharge-summary.service';
import { EncounterModel } from '../encounter.model';
import { EncounterService } from '../encounter.service';
import { CoSignatureService } from '../cosignature.service';
import * as socket from '@api/realtime/socket';
import * as notificationService from '@api/modules/notifications/notification.service';

jest.mock('@api/utils/logger', () => ({
  __esModule: true,
  default: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));

jest.mock('@api/lib/email.service', () => ({
  sendMail: jest.fn().mockResolvedValue(undefined),
}));

jest.mock('../../ai/ai.service', () => ({
  isAIServiceAvailable: jest.fn(() => false),
  generatePatientFriendlySummary: jest.fn(),
}));

let mongod: MongoMemoryServer;

const CLINIC_A = new Types.ObjectId();
const CLINIC_B = new Types.ObjectId();
const DOCTOR_1 = new Types.ObjectId();
const DOCTOR_2 = new Types.ObjectId();
const PATIENT_1 = new Types.ObjectId();

beforeAll(async () => {
  mongod = await MongoMemoryServer.create();
  await mongoose.connect(mongod.getUri());
});

afterAll(async () => {
  await mongoose.disconnect();
  await mongod.stop();
});

afterEach(async () => {
  await EncounterModel.deleteMany({});
  jest.restoreAllMocks();
});

describe('DischargeSummaryService — replay & concurrency safety (#2042)', () => {
  async function createOpenEncounter(overrides: Record<string, unknown> = {}) {
    return EncounterModel.create({
      patientId: PATIENT_1,
      clinicId: CLINIC_A,
      attendingDoctorId: DOCTOR_1,
      chiefComplaint: 'Persistent cough and mild fever',
      status: 'open',
      ...overrides,
    });
  }

  it('generates discharge summary and sends notification once on initial completion', async () => {
    const encounter = await createOpenEncounter();
    const generateSummary = jest.fn(async () => 'Take fluids and rest for 5 days.');
    const sendNotifications = jest.fn(async () => true);
    const emitCompletedEvent = jest.fn();

    const service = new DischargeSummaryService({
      generateSummary,
      sendNotifications,
      emitCompletedEvent,
    });

    const result = await service.completeEncounter({
      encounterId: String(encounter._id),
      clinicId: String(CLINIC_A),
      userId: String(DOCTOR_1),
      userRole: 'DOCTOR',
      idempotencyKey: 'req-1',
    });

    expect(result.summary).toBe('Take fluids and rest for 5 days.');
    expect(result.summaryGenerated).toBe(true);
    expect(result.notificationSent).toBe(true);
    expect(result.replayed).toBe(false);
    expect(generateSummary).toHaveBeenCalledTimes(1);
    expect(sendNotifications).toHaveBeenCalledTimes(1);
    expect(emitCompletedEvent).toHaveBeenCalledTimes(1);

    const saved = await EncounterModel.findById(encounter._id).lean();
    expect(saved?.status).toBe('closed');
    expect(saved?.dischargeSummary).toBe('Take fluids and rest for 5 days.');
    expect(saved?.dischargeSummaryGeneratedAt).toBeInstanceOf(Date);
    expect(saved?.dischargeNotificationSentAt).toBeInstanceOf(Date);
  });

  it('deduplicates sequential completion retries without regenerating summary or notifications', async () => {
    const encounter = await createOpenEncounter();
    const generateSummary = jest.fn(async () => 'Discharge instructions v1.');
    const sendNotifications = jest.fn(async () => true);
    const emitCompletedEvent = jest.fn();

    const service = new DischargeSummaryService({
      generateSummary,
      sendNotifications,
      emitCompletedEvent,
    });

    const params = {
      encounterId: String(encounter._id),
      clinicId: String(CLINIC_A),
      userId: String(DOCTOR_1),
      userRole: 'DOCTOR',
      idempotencyKey: 'req-replay',
    };

    const first = await service.completeEncounter(params);
    const second = await service.completeEncounter(params);
    const third = await service.completeEncounter({
      ...params,
      idempotencyKey: 'req-replay-2',
    });

    expect(first.replayed).toBe(false);
    expect(second.replayed).toBe(true);
    expect(second.summaryGenerated).toBe(false);
    expect(second.notificationSent).toBe(false);
    expect(second.summary).toBe('Discharge instructions v1.');
    expect(third.replayed).toBe(true);
    expect(third.summary).toBe('Discharge instructions v1.');

    expect(generateSummary).toHaveBeenCalledTimes(1);
    expect(sendNotifications).toHaveBeenCalledTimes(1);
    expect(emitCompletedEvent).toHaveBeenCalledTimes(1);
  });

  it('coalesces concurrent completion replays into a single summary and notification', async () => {
    const encounter = await createOpenEncounter();
    const generateSummary = jest.fn(async () => {
      await new Promise((resolve) => setTimeout(resolve, 40));
      return 'Concurrent-safe summary.';
    });
    const sendNotifications = jest.fn(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
      return true;
    });
    const emitCompletedEvent = jest.fn();

    const service = new DischargeSummaryService({
      generateSummary,
      sendNotifications,
      emitCompletedEvent,
    });

    const results = await Promise.all(
      Array.from({ length: 5 }, (_, i) =>
        service.completeEncounter({
          encounterId: String(encounter._id),
          clinicId: String(CLINIC_A),
          userId: String(DOCTOR_1),
          userRole: 'DOCTOR',
          idempotencyKey: `concurrent-${i}`,
        })
      )
    );

    expect(generateSummary).toHaveBeenCalledTimes(1);
    expect(sendNotifications).toHaveBeenCalledTimes(1);
    expect(emitCompletedEvent).toHaveBeenCalledTimes(1);
    for (const res of results) {
      expect(res.summary).toBe('Concurrent-safe summary.');
    }
  });

  it('recovers from partial notification failure without regenerating the discharge summary', async () => {
    const encounter = await createOpenEncounter();
    const generateSummary = jest.fn(async () => 'Persisted summary on attempt 1.');
    const sendNotifications = jest
      .fn()
      .mockRejectedValueOnce(new Error('Transient notification outage'))
      .mockResolvedValueOnce(true);

    const service = new DischargeSummaryService({
      generateSummary,
      sendNotifications,
      emitCompletedEvent: jest.fn(),
    });

    const params = {
      encounterId: String(encounter._id),
      clinicId: String(CLINIC_A),
      userId: String(DOCTOR_1),
      userRole: 'DOCTOR',
    };

    await expect(service.completeEncounter(params)).rejects.toThrow(
      'Transient notification outage'
    );

    const retryResult = await service.completeEncounter(params);
    expect(retryResult.summary).toBe('Persisted summary on attempt 1.');
    expect(retryResult.summaryGenerated).toBe(false);
    expect(retryResult.notificationSent).toBe(true);
    expect(generateSummary).toHaveBeenCalledTimes(1);
    expect(sendNotifications).toHaveBeenCalledTimes(2);

    const thirdResult = await service.completeEncounter(params);
    expect(thirdResult.replayed).toBe(true);
    expect(thirdResult.notificationSent).toBe(false);
    expect(sendNotifications).toHaveBeenCalledTimes(2);
  });

  it('enforces clinic isolation, ownership, co-signature gate, and malformed ID rejection', async () => {
    const encounter = await createOpenEncounter();
    const service = new DischargeSummaryService({
      generateSummary: jest.fn(async () => 'summary'),
      sendNotifications: jest.fn(async () => true),
      emitCompletedEvent: jest.fn(),
    });

    await expect(
      service.completeEncounter({
        encounterId: 'not-an-objectid',
        clinicId: String(CLINIC_A),
        userId: String(DOCTOR_1),
        userRole: 'DOCTOR',
      })
    ).rejects.toThrow('Invalid encounter ID');

    await expect(
      service.completeEncounter({
        encounterId: String(encounter._id),
        clinicId: String(CLINIC_B),
        userId: String(DOCTOR_1),
        userRole: 'DOCTOR',
      })
    ).rejects.toThrow('Encounter not found');

    await expect(
      service.completeEncounter({
        encounterId: String(encounter._id),
        clinicId: String(CLINIC_A),
        userId: String(DOCTOR_2),
        userRole: 'DOCTOR',
      })
    ).rejects.toThrow('Forbidden');

    const cosignEncounter = await createOpenEncounter({
      requiresCoSignature: true,
      coSignatureStatus: 'pending',
    });
    await expect(
      service.completeEncounter({
        encounterId: String(cosignEncounter._id),
        clinicId: String(CLINIC_A),
        userId: String(DOCTOR_1),
        userRole: 'DOCTOR',
      })
    ).rejects.toThrow('co-signature');

    const cancelled = await createOpenEncounter({ status: 'cancelled' });
    await expect(
      service.completeEncounter({
        encounterId: String(cancelled._id),
        clinicId: String(CLINIC_A),
        userId: String(DOCTOR_1),
        userRole: 'DOCTOR',
      })
    ).rejects.toThrow('cancelled');
  });
});

describe('EncounterService.completeEncounter — replay protection', () => {
  it('completes once and deduplicates retries and concurrent replays', async () => {
    const store: Record<string, Record<string, unknown>> = {
      'enc-1': {
        _id: 'enc-1',
        doctorId: 'doc-1',
        clinicId: 'clinic-1',
        status: 'in_progress',
      },
    };

    const repository = {
      findById: jest.fn(async (id: string) => store[id] ?? null),
      update: jest.fn(async (id: string, data: Record<string, unknown>) => {
        store[id] = { ...store[id], ...data };
        return store[id];
      }),
    } as any;

    const generateDischargeSummary = jest.fn(async () => {
      await new Promise((resolve) => setTimeout(resolve, 25));
      return 'Follow up in 2 weeks.';
    });
    const sendDischargeNotification = jest.fn(async () => undefined);
    const emitEvent = jest.fn();

    const service = new EncounterService(repository, emitEvent, {
      generateDischargeSummary,
      sendDischargeNotification,
    });

    const user = { id: 'doc-1', role: 'DOCTOR' };

    const concurrent = await Promise.all([
      service.completeEncounter('enc-1', user, { idempotencyKey: 'k1' }),
      service.completeEncounter('enc-1', user, { idempotencyKey: 'k1' }),
      service.completeEncounter('enc-1', user, { idempotencyKey: 'k1' }),
    ]);

    const sequentialReplay = await service.completeEncounter('enc-1', user, {
      idempotencyKey: 'k1',
    });

    expect(generateDischargeSummary).toHaveBeenCalledTimes(1);
    expect(sendDischargeNotification).toHaveBeenCalledTimes(1);
    expect(emitEvent).toHaveBeenCalledTimes(1);
    for (const r of concurrent) {
      expect(r.dischargeSummary).toBe('Follow up in 2 weeks.');
    }
    expect(sequentialReplay.replayed).toBe(true);
    expect(sequentialReplay.summaryGenerated).toBe(false);
    expect(sequentialReplay.notificationSent).toBe(false);
  });
});

describe('CoSignatureService.approveCoSignature — concurrent replay', () => {
  it('allows only one concurrent co-signature approval to emit notifications', async () => {
    const emitSpy = jest.spyOn(socket, 'emitToUser').mockReturnValue();
    const notifySpy = jest
      .spyOn(notificationService, 'createNotification')
      .mockResolvedValue(null as any);

    const encounter = await EncounterModel.create({
      patientId: PATIENT_1,
      clinicId: CLINIC_A,
      attendingDoctorId: DOCTOR_1,
      chiefComplaint: 'Chest discomfort',
      status: 'pending_cosignature',
      requiresCoSignature: true,
      coSignatureStatus: 'pending',
      coSignatureRequestedBy: DOCTOR_1,
    });

    const outcomes = await Promise.allSettled([
      CoSignatureService.approveCoSignature(String(encounter._id), String(DOCTOR_2)),
      CoSignatureService.approveCoSignature(String(encounter._id), String(DOCTOR_2)),
    ]);

    const fulfilled = outcomes.filter((o) => o.status === 'fulfilled');
    const rejected = outcomes.filter((o) => o.status === 'rejected');

    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(1);
    expect(emitSpy).toHaveBeenCalledTimes(1);
    expect(notifySpy).toHaveBeenCalledTimes(1);
  });
});
