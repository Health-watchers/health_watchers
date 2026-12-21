process.env.MONGO_URI = 'mongodb://localhost:27017/test';
process.env.JWT_ACCESS_TOKEN_SECRET = 'abcdefghijklmnopqrstuvwxyz012345';
process.env.JWT_REFRESH_TOKEN_SECRET = 'abcdefghijklmnopqrstuvwxyz012345';
process.env.API_PORT = '3001';

const mockClinicSettingsFindOne = jest.fn();
jest.mock('../clinics/clinic-settings.model', () => ({
  ClinicSettingsModel: {
    findOne: mockClinicSettingsFindOne,
  },
}));

const mockStaffScheduleFind = jest.fn();
jest.mock('../schedules/models/staff-schedule.model', () => ({
  StaffScheduleModel: {
    find: mockStaffScheduleFind,
  },
}));

const mockApptFind = jest.fn();
const mockApptFindOne = jest.fn();
const mockApptFindOneAndUpdate = jest.fn();
const mockApptCreate = jest.fn();
const mockApptCountDocuments = jest.fn();
jest.mock('./appointment.model', () => ({
  AppointmentModel: {
    find: mockApptFind,
    findOne: mockApptFindOne,
    findOneAndUpdate: mockApptFindOneAndUpdate,
    create: mockApptCreate,
    countDocuments: mockApptCountDocuments,
  },
}));

jest.mock('../notifications/notification.model', () => ({
  NotificationModel: { create: jest.fn().mockResolvedValue({}) },
}));

jest.mock('./waitlist.service', () => ({
  notifyNextOnWaitlist: jest.fn().mockResolvedValue(undefined),
}));

jest.mock('@api/realtime/socket', () => ({
  emitToUser: jest.fn(),
  emitToClinic: jest.fn(),
}));

jest.mock('../outbox/outbox.service', () => ({
  withOutboxTransaction: jest.fn(),
}));

jest.mock('@api/middlewares/auth.middleware', () => ({
  authenticate: (req: any, _res: any, next: any) => {
    req.user = {
      userId: '507f1f77bcf86cd799439002',
      clinicId: '507f1f77bcf86cd799439001',
      role: 'DOCTOR',
    };
    next();
  },
}));

jest.mock('@api/utils/logger', () => ({
  __esModule: true,
  default: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));

import express from 'express';
import request from 'supertest';
import { Types } from 'mongoose';
import {
  compareAppointmentInstants,
  formatAppointmentTimeInZone,
  generateDaySlotsInTimeZone,
  getClinicDayBoundsUtc,
  getWallClockInTimeZone,
  zonedWallClockToUtc,
} from './timezone.utils';
import { isStaffAvailable } from '../schedules/schedules.service';
import { appointmentRoutes } from './appointments.controller';

const CLINIC_ID = '507f1f77bcf86cd799439001';
const DOCTOR_ID = '507f1f77bcf86cd799439002';

function mockClinicTz(timezone: string) {
  mockClinicSettingsFindOne.mockReturnValue({
    select: jest.fn().mockReturnValue({
      lean: jest.fn().mockResolvedValue({ timezone }),
    }),
  });
}

describe('Appointment DST & timezone reconciliation (#2030)', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  describe('timezone.utils DST boundary behavior', () => {
    it('computes 23-hour day bounds on America/New_York spring-forward (2026-03-08)', () => {
      const bounds = getClinicDayBoundsUtc('2026-03-08', 'America/New_York');
      expect(bounds.start.toISOString()).toBe('2026-03-08T05:00:00.000Z');
      expect(bounds.nextDayStart.toISOString()).toBe('2026-03-09T04:00:00.000Z');
      const hours = (bounds.nextDayStart.getTime() - bounds.start.getTime()) / 3_600_000;
      expect(hours).toBe(23);
    });

    it('computes 25-hour day bounds on America/New_York fall-back (2026-11-01)', () => {
      const bounds = getClinicDayBoundsUtc('2026-11-01', 'America/New_York');
      expect(bounds.start.toISOString()).toBe('2026-11-01T04:00:00.000Z');
      expect(bounds.nextDayStart.toISOString()).toBe('2026-11-02T05:00:00.000Z');
      const hours = (bounds.nextDayStart.getTime() - bounds.start.getTime()) / 3_600_000;
      expect(hours).toBe(25);
    });

    it('keeps 08:00-17:00 slots anchored to clinic wall-clock across spring-forward and fall-back', () => {
      const winterSlots = generateDaySlotsInTimeZone('2026-03-07', 'America/New_York', 8, 17, 30);
      const springSlots = generateDaySlotsInTimeZone('2026-03-08', 'America/New_York', 8, 17, 30);
      const fallSlots = generateDaySlotsInTimeZone('2026-11-01', 'America/New_York', 8, 17, 30);

      expect(winterSlots).toHaveLength(18);
      expect(springSlots).toHaveLength(18);
      expect(fallSlots).toHaveLength(18);

      // 08:00 EST is 13:00Z; 08:00 EDT is 12:00Z
      expect(winterSlots[0]!.start.toISOString()).toBe('2026-03-07T13:00:00.000Z');
      expect(springSlots[0]!.start.toISOString()).toBe('2026-03-08T12:00:00.000Z');
      // After 02:00 fall-back on 2026-11-01, 08:00 is back to EST (13:00Z)
      expect(fallSlots[0]!.start.toISOString()).toBe('2026-11-01T13:00:00.000Z');
    });

    it('flags nonexistent spring-forward wall-clock time (02:30) and ambiguous fall-back time (01:30)', () => {
      const nonexistent = zonedWallClockToUtc('2026-03-08', '02:30', 'America/New_York');
      expect(nonexistent.nonexistent).toBe(true);
      expect(nonexistent.ambiguous).toBe(false);
      // Shifted forward cleanly past the 02:00-03:00 gap to 03:30 EDT (07:30Z)
      expect(nonexistent.utc.toISOString()).toBe('2026-03-08T07:30:00.000Z');

      const ambiguous = zonedWallClockToUtc('2026-11-01', '01:30', 'America/New_York');
      expect(ambiguous.nonexistent).toBe(false);
      expect(ambiguous.ambiguous).toBe(true);
      // Deterministically resolves to the earlier EDT occurrence (05:30Z)
      expect(ambiguous.utc.toISOString()).toBe('2026-11-01T05:30:00.000Z');
    });

    it('skips nonexistent spring-forward hour when generating slots spanning 01:00-04:00', () => {
      const slots = generateDaySlotsInTimeZone('2026-03-08', 'America/New_York', 1, 4, 30);
      // 01:00 EST, 01:30 EST, 03:00 EDT, 03:30 EDT -> 4 real-time slots
      expect(slots.map((s) => s.localTime)).toEqual(['01:00', '01:30', '03:00', '03:30']);
    });

    it('compares appointment instants accurately across DST offset representations', () => {
      expect(
        compareAppointmentInstants('2026-03-08T01:30:00-05:00', '2026-03-08T06:30:00.000Z')
      ).toBe(0);
      expect(
        compareAppointmentInstants('2026-11-01T01:30:00-04:00', '2026-11-01T01:30:00-05:00')
      ).toBeLessThan(0);
    });

    it('extracts wall clock and formats reminder times in clinic timezone', () => {
      const instant = new Date('2026-03-08T13:00:00.000Z'); // 09:00 EDT
      const wall = getWallClockInTimeZone(instant, 'America/New_York');
      expect(wall.dateKey).toBe('2026-03-08');
      expect(wall.hour).toBe(9);
      expect(wall.minute).toBe(0);

      const formatted = formatAppointmentTimeInZone(instant, 'America/New_York');
      expect(formatted).toMatch(/9:00/);
      expect(formatted).toMatch(/EDT|GMT-4/);
    });
  });

  describe('isStaffAvailable across DST boundaries', () => {
    it('evaluates 09:00-17:00 schedule in clinic IANA timezone before and after spring-forward', async () => {
      mockClinicTz('America/New_York');
      mockStaffScheduleFind.mockReturnValue({
        lean: jest.fn().mockResolvedValue([]),
      });

      // 2026-03-07 09:00 EST = 14:00 UTC -> available
      const beforeDst = await isStaffAvailable(
        DOCTOR_ID,
        CLINIC_ID,
        new Date('2026-03-07T14:00:00.000Z'),
        30
      );
      expect(beforeDst).toBe(true);

      // 2026-03-08 09:00 EDT = 13:00 UTC -> available (without timezone awareness, 13:00 UTC would still be 08:00 EST if fixed offset)
      const afterDst = await isStaffAvailable(
        DOCTOR_ID,
        CLINIC_ID,
        new Date('2026-03-08T13:00:00.000Z'),
        30
      );
      expect(afterDst).toBe(true);

      // 2026-03-08 08:00 EDT = 12:00 UTC -> outside default 09:00-17:00
      const tooEarly = await isStaffAvailable(
        DOCTOR_ID,
        CLINIC_ID,
        new Date('2026-03-08T12:00:00.000Z'),
        30
      );
      expect(tooEarly).toBe(false);
    });
  });

  describe('GET /api/v1/appointments/doctor/:doctorId/availability', () => {
    it('returns clinic-timezone DST-aligned slots and marks overlapping booked slot unavailable', async () => {
      mockClinicTz('America/New_York');
      mockApptFind.mockReturnValue({
        select: jest.fn().mockReturnValue({
          sort: jest.fn().mockReturnValue({
            lean: jest.fn().mockResolvedValue([
              {
                // 09:00 EDT on 2026-03-08 is 13:00 UTC
                scheduledAt: new Date('2026-03-08T13:00:00.000Z'),
                duration: 30,
              },
            ]),
          }),
        }),
      });

      const app = express();
      app.use(express.json());
      app.use('/api/v1/appointments', appointmentRoutes);

      const res = await request(app).get(
        `/api/v1/appointments/doctor/${new Types.ObjectId().toString()}/availability?date=2026-03-08`
      );

      expect(res.status).toBe(200);
      expect(res.body.data).toHaveLength(18);
      expect(res.body.data[0]).toEqual({ time: '2026-03-08T12:00:00.000Z', available: true });
      // 09:00 EDT = 13:00Z is slot index 2
      expect(res.body.data[2]).toEqual({ time: '2026-03-08T13:00:00.000Z', available: false });
    });

    it('rejects invalid IANA timezone query param with 400', async () => {
      const app = express();
      app.use(express.json());
      app.use('/api/v1/appointments', appointmentRoutes);

      const res = await request(app).get(
        `/api/v1/appointments/doctor/${new Types.ObjectId().toString()}/availability?date=2026-03-08&timezone=Invalid/Zone`
      );

      expect(res.status).toBe(400);
    });
  });
});
