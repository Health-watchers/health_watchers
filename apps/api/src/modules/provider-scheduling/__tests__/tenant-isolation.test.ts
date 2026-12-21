/**
 * Cross-clinic tenant isolation tests for provider-scheduling (#2039)
 */
import express from 'express';
import request from 'supertest';
import { Types } from 'mongoose';

const CLINIC_A = new Types.ObjectId().toString();
const CLINIC_B = new Types.ObjectId().toString();
const PROVIDER_A = new Types.ObjectId().toString();
const ROTATION_B = new Types.ObjectId().toString();
const USER_ID = new Types.ObjectId().toString();

jest.mock('@api/middlewares/auth.middleware', () => ({
  authenticate: (req: any, _res: any, next: any) => {
    const clinicHeader = req.headers['x-test-clinic'];
    req.user = {
      userId: USER_ID,
      role: req.headers['x-test-role'] ?? 'CLINIC_ADMIN',
      clinicId: clinicHeader === 'none' ? '' : (clinicHeader ?? CLINIC_A),
    };
    next();
  },
  requireRoles: () => (_req: any, _res: any, next: any) => next(),
}));

jest.mock('@api/middlewares/validate.middleware', () => ({
  validateRequest: () => (_req: any, _res: any, next: any) => next(),
}));

jest.mock('@api/utils/logger', () => ({
  __esModule: true,
  default: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));

jest.mock('../../../realtime/socket', () => ({
  emitToClinic: jest.fn(),
}));

jest.mock('../../appointments/appointment.model', () => ({
  AppointmentModel: {
    find: jest.fn(),
    aggregate: jest.fn(),
  },
}));

jest.mock('../models/provider-availability.model', () => ({
  ProviderAvailabilityModel: {
    findOne: jest.fn(),
    findOneAndUpdate: jest.fn(),
    find: jest.fn(),
  },
}));

jest.mock('../models/schedule-template.model', () => ({
  ScheduleTemplateModel: {
    create: jest.fn(),
    find: jest.fn(),
    findOne: jest.fn(),
  },
}));

jest.mock('../models/shift-rotation.model', () => ({
  ShiftRotationModel: {
    create: jest.fn(),
    findOne: jest.fn(),
  },
}));

jest.mock('../models/time-off.model', () => ({
  TimeOffModel: {
    create: jest.fn(),
    find: jest.fn(),
    findOneAndUpdate: jest.fn(),
  },
}));

jest.mock('../models/on-call-schedule.model', () => ({
  OnCallScheduleModel: {
    create: jest.fn(),
    find: jest.fn(),
  },
}));

import { providerSchedulingRoutes } from '../provider-scheduling.controller';
import {
  getAvailability,
  generateSlots,
  providerOnRotationDate,
} from '../provider-scheduling.service';
import { ProviderAvailabilityModel } from '../models/provider-availability.model';
import { ShiftRotationModel } from '../models/shift-rotation.model';
import { AppointmentModel } from '../../appointments/appointment.model';
import { TimeOffModel } from '../models/time-off.model';

function leanResult<T>(value: T) {
  return { lean: jest.fn().mockResolvedValue(value) };
}

describe('provider-scheduling cross-clinic isolation (#2039)', () => {
  const app = express();
  app.use(express.json());
  app.use('/api/v1/provider-scheduling', providerSchedulingRoutes);

  beforeEach(() => jest.clearAllMocks());

  it('scopes shift rotation queries to the authenticated clinicId', async () => {
    (ShiftRotationModel.findOne as jest.Mock).mockReturnValue(leanResult(null));

    const res = await request(app)
      .get(`/api/v1/provider-scheduling/rotations/${ROTATION_B}/on-date?date=2026-09-07&clinicId=${CLINIC_B}`)
      .set('x-test-clinic', CLINIC_A);

    expect(res.status).toBe(404);
    expect(ShiftRotationModel.findOne).toHaveBeenCalledWith({
      _id: new Types.ObjectId(ROTATION_B),
      clinicId: new Types.ObjectId(CLINIC_A),
    });
  });

  it('returns rotation assignments when queried by the owning clinic', async () => {
    (ShiftRotationModel.findOne as jest.Mock).mockReturnValue(
      leanResult({
        _id: new Types.ObjectId(ROTATION_B),
        clinicId: new Types.ObjectId(CLINIC_B),
        startDate: new Date('2026-09-01T00:00:00.000Z'),
        cycleLengthDays: 7,
        pattern: [{ dayOffset: 0, providerId: new Types.ObjectId(PROVIDER_A), role: 'day' }],
      })
    );

    const result = await providerOnRotationDate(
      ROTATION_B,
      CLINIC_B,
      new Date('2026-09-01T00:00:00.000Z')
    );

    expect(result).not.toBeNull();
    expect(result?.assignments).toEqual([{ providerId: PROVIDER_A, role: 'day' }]);
  });

  it('ignores client-supplied clinicId query param on availability and slots endpoints', async () => {
    (ProviderAvailabilityModel.findOne as jest.Mock).mockReturnValue(leanResult(null));

    const availRes = await request(app)
      .get(`/api/v1/provider-scheduling/availability/${PROVIDER_A}?clinicId=${CLINIC_B}`)
      .set('x-test-clinic', CLINIC_A);

    expect(availRes.status).toBe(404);
    expect(ProviderAvailabilityModel.findOne).toHaveBeenCalledWith({
      providerId: new Types.ObjectId(PROVIDER_A),
      clinicId: new Types.ObjectId(CLINIC_A),
    });

    (ProviderAvailabilityModel.findOne as jest.Mock).mockReturnValue(leanResult(null));

    const slotsRes = await request(app)
      .get(
        `/api/v1/provider-scheduling/slots?providerId=${PROVIDER_A}&clinicId=${CLINIC_B}&from=2026-09-07&to=2026-09-08`
      )
      .set('x-test-clinic', CLINIC_A);

    expect(slotsRes.status).toBe(200);
    expect(slotsRes.body.data).toEqual({ slots: [], availabilityFound: false, count: 0 });
    expect(ProviderAvailabilityModel.findOne).toHaveBeenLastCalledWith({
      providerId: new Types.ObjectId(PROVIDER_A),
      clinicId: new Types.ObjectId(CLINIC_A),
      isActive: true,
    });
  });

  it('ignores body clinicId on POST /availability and enforces authenticated clinicId', async () => {
    (ProviderAvailabilityModel.findOneAndUpdate as jest.Mock).mockReturnValue(
      leanResult({ providerId: PROVIDER_A, clinicId: CLINIC_A })
    );

    const res = await request(app)
      .post('/api/v1/provider-scheduling/availability')
      .set('x-test-clinic', CLINIC_A)
      .send({
        providerId: PROVIDER_A,
        clinicId: CLINIC_B,
        updatedBy: new Types.ObjectId().toString(),
        weeklyHours: [],
      });

    expect(res.status).toBe(201);
    expect(ProviderAvailabilityModel.findOneAndUpdate).toHaveBeenCalledWith(
      {
        providerId: new Types.ObjectId(PROVIDER_A),
        clinicId: new Types.ObjectId(CLINIC_A),
      },
      expect.objectContaining({
        $set: expect.objectContaining({
          updatedBy: new Types.ObjectId(USER_ID),
        }),
      }),
      expect.any(Object)
    );
  });

  it('scopes getAvailability and generateSlots busy intervals strictly to clinicId', async () => {
    (ProviderAvailabilityModel.findOne as jest.Mock).mockReturnValue(
      leanResult({
        providerId: new Types.ObjectId(PROVIDER_A),
        clinicId: new Types.ObjectId(CLINIC_A),
        weeklyHours: [{ dayOfWeek: 1, blocks: [{ start: '09:00', end: '10:00' }] }],
        overrides: [],
        slotDurationMinutes: 30,
        bufferMinutes: 0,
      })
    );
    (AppointmentModel.find as jest.Mock).mockReturnValue({
      select: jest.fn().mockReturnValue(leanResult([])),
    });
    (TimeOffModel.find as jest.Mock).mockReturnValue({
      select: jest.fn().mockReturnValue(leanResult([])),
    });

    await getAvailability(PROVIDER_A, CLINIC_A);
    const result = await generateSlots({
      providerId: PROVIDER_A,
      clinicId: CLINIC_A,
      from: new Date('2026-09-07T00:00:00Z'),
      to: new Date('2026-09-07T23:59:59Z'),
    });

    expect(result.availabilityFound).toBe(true);
    expect(AppointmentModel.find).toHaveBeenCalledWith(
      expect.objectContaining({ clinicId: new Types.ObjectId(CLINIC_A) })
    );
    expect(TimeOffModel.find).toHaveBeenCalledWith(
      expect.objectContaining({ clinicId: new Types.ObjectId(CLINIC_A) })
    );
  });

  it('rejects requests without an authenticated clinic context', async () => {
    const res = await request(app)
      .get(`/api/v1/provider-scheduling/availability/${PROVIDER_A}`)
      .set('x-test-clinic', 'none');

    expect(res.status).toBe(403);
  });
});
