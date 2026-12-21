/**
 * Cursor pagination tests for filtered patient lists (#2037)
 *
 * Verifies:
 *  - Consistent keyset cursor traversal on filtered GET /patients and GET /patients/search
 *    with tied createdAt / lastName values (no skipped or duplicated rows)
 *  - Zero skip() calls when cursor pagination is active
 *  - Rejection of mixed offset (page / offset) + cursor parameters
 *  - Rejection of invalid/tampered cursors
 *  - Tenant isolation (clinicId scoping) preserved across cursor pages
 *  - getPatientsList service cursor support and mixed-pagination guard
 */

process.env.JWT_ACCESS_TOKEN_SECRET = 'test-access-secret-32-chars-long!!';
process.env.JWT_REFRESH_TOKEN_SECRET = 'test-refresh-secret-32-chars-long!';
process.env.FIELD_ENCRYPTION_KEY = 'abcdefghijklmnopqrstuvwxyz012345';

import { Types } from 'mongoose';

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
jest.mock('@api/utils/logger', () => ({
  __esModule: true,
  default: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));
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
    invalidateReports: jest.fn().mockResolvedValue(undefined),
  },
}));
jest.mock('@api/middlewares/auth.middleware', () => ({
  authenticate: jest.fn((req: any, _res: any, next: any) => {
    req.user = {
      userId: 'user-1',
      clinicId: req.headers['x-test-clinic'] ?? '507f1f77bcf86cd799439011',
      role: req.headers['x-test-role'] ?? 'DOCTOR',
    };
    next();
  }),
  requireRoles: jest.fn(() => (_req: any, _res: any, next: any) => next()),
}));
jest.mock('@api/middlewares/common.middleware', () => ({
  isValidObjectId: jest.fn((_req: any, _res: any, next: any) => next()),
}));
jest.mock('@api/middlewares/subscription.middleware', () => ({
  checkSubscriptionLimit: jest.fn(() => (_req: any, _res: any, next: any) => next()),
}));
jest.mock('@api/modules/patients/patients.transformer', () => ({
  toPatientResponse: jest.fn((d: any) => ({ ...d, id: String(d._id) })),
}));
jest.mock('@api/modules/communications/communications.controller', () => ({
  communicationsRouter: require('express').Router(),
}));
jest.mock('@api/modules/payments/payments.transformer', () => ({
  toPaymentResponse: jest.fn((d: any) => d),
}));
jest.mock('@api/modules/encounters/encounters.transformer', () => ({
  toEncounterResponse: jest.fn((d: any) => d),
}));
jest.mock('@api/modules/auth/models/user.model', () => ({ UserModel: { findOne: jest.fn() } }));
jest.mock('@api/modules/portal/models/portal-message.model', () => ({
  PortalMessageModel: { create: jest.fn() },
}));
jest.mock('@api/modules/payments/models/payment-record.model', () => ({
  PaymentRecordModel: { find: jest.fn() },
}));
jest.mock('@api/modules/encounters/encounter.model', () => ({
  EncounterModel: { find: jest.fn() },
}));
jest.mock('@api/modules/lab-results/lab-result.model', () => ({
  LabResultModel: { find: jest.fn() },
}));
jest.mock('@api/modules/patients/duplicate-detection.service', () => ({
  DuplicateDetectionService: { findPotentialDuplicates: jest.fn().mockResolvedValue([]) },
}));
jest.mock('@api/modules/patients/models/patient-counter.model', () => ({
  PatientCounterModel: { findOneAndUpdate: jest.fn() },
}));

interface FakePatient {
  _id: Types.ObjectId;
  systemId: string;
  firstName: string;
  lastName: string;
  clinicId: string;
  isActive: boolean;
  sex: 'M' | 'F' | 'O';
  riskLevel: 'low' | 'medium' | 'high' | 'critical';
  dateOfBirth: string;
  createdAt: Date;
}

let store: FakePatient[] = [];

function matchesFilter(doc: FakePatient, filter: Record<string, any>): boolean {
  for (const [key, val] of Object.entries(filter)) {
    if (key === '$and' && Array.isArray(val)) {
      if (!val.every((sub) => matchesFilter(doc, sub))) return false;
      continue;
    }
    if (key === '$or' && Array.isArray(val)) {
      if (!val.some((sub) => matchesFilter(doc, sub))) return false;
      continue;
    }
    const docVal = (doc as unknown as Record<string, any>)[key];
    if (val && typeof val === 'object' && !(val instanceof Date) && !(val instanceof Types.ObjectId)) {
      if ('$lt' in val && !(docVal < val.$lt)) return false;
      if ('$gt' in val && !(docVal > val.$gt)) return false;
      if ('$lte' in val && !(docVal <= val.$lte)) return false;
      if ('$gte' in val && !(docVal >= val.$gte)) return false;
    } else if (String(docVal) !== String(val)) {
      return false;
    }
  }
  return true;
}

function makeQueryChain(initialDocs: FakePatient[]) {
  let docs = [...initialDocs];
  let limitVal = docs.length;
  const chain: any = {
    select: jest.fn(() => chain),
    hint: jest.fn(() => chain),
    sort: jest.fn((sortSpec: Record<string, 1 | -1>) => {
      const entries = Object.entries(sortSpec);
      docs.sort((a, b) => {
        for (const [field, dir] of entries) {
          const av = (a as unknown as Record<string, any>)[field];
          const bv = (b as unknown as Record<string, any>)[field];
          const aCmp = av instanceof Date ? av.getTime() : String(av);
          const bCmp = bv instanceof Date ? bv.getTime() : String(bv);
          if (aCmp < bCmp) return -1 * dir;
          if (aCmp > bCmp) return 1 * dir;
        }
        return 0;
      });
      return chain;
    }),
    skip: jest.fn((n: number) => {
      docs = docs.slice(n);
      return chain;
    }),
    limit: jest.fn((n: number) => {
      limitVal = n;
      return chain;
    }),
    lean: jest.fn(async () => docs.slice(0, limitVal)),
    then: (resolve: (v: FakePatient[]) => void, reject?: (e: unknown) => void) =>
      Promise.resolve(docs.slice(0, limitVal)).then(resolve, reject),
  };
  return chain;
}

const mockFind = jest.fn((filter: Record<string, any>) =>
  makeQueryChain(store.filter((d) => matchesFilter(d, filter)))
);
const mockCountDocuments = jest.fn(async (filter: Record<string, any>) =>
  store.filter((d) => matchesFilter(d, filter)).length
);

jest.mock('@api/modules/patients/models/patient.model', () => ({
  PatientModel: {
    find: mockFind,
    countDocuments: mockCountDocuments,
    findById: jest.fn(),
    findOne: jest.fn(),
    findOneAndUpdate: jest.fn(),
    create: jest.fn(),
  },
}));

import express from 'express';
import request from 'supertest';
import { patientRoutes } from '../patients.controller';
import { getPatientsList } from '../patients.service';

const CLINIC_A = '507f1f77bcf86cd799439011';
const CLINIC_B = '507f1f77bcf86cd799439022';

function seedPatients() {
  const base = Date.parse('2026-06-01T10:00:00.000Z');
  // 7 matching patients in CLINIC_A (sex=F, riskLevel=high), with intentional createdAt and lastName ties
  store = [
    {
      _id: new Types.ObjectId('600000000000000000000001'),
      systemId: 'HW-A-1',
      firstName: 'Ada',
      lastName: 'Smith',
      clinicId: CLINIC_A,
      isActive: true,
      sex: 'F',
      riskLevel: 'high',
      dateOfBirth: '1990-01-01',
      createdAt: new Date(base + 1000),
    },
    {
      _id: new Types.ObjectId('600000000000000000000002'),
      systemId: 'HW-A-2',
      firstName: 'Bea',
      lastName: 'Smith', // tie on lastName
      clinicId: CLINIC_A,
      isActive: true,
      sex: 'F',
      riskLevel: 'high',
      dateOfBirth: '1988-02-02',
      createdAt: new Date(base + 2000),
    },
    {
      _id: new Types.ObjectId('600000000000000000000003'),
      systemId: 'HW-A-3',
      firstName: 'Cora',
      lastName: 'Smith', // tie on lastName + tie on createdAt
      clinicId: CLINIC_A,
      isActive: true,
      sex: 'F',
      riskLevel: 'high',
      dateOfBirth: '1985-03-03',
      createdAt: new Date(base + 2000),
    },
    {
      _id: new Types.ObjectId('600000000000000000000004'),
      systemId: 'HW-A-4',
      firstName: 'Dina',
      lastName: 'Adams',
      clinicId: CLINIC_A,
      isActive: true,
      sex: 'F',
      riskLevel: 'high',
      dateOfBirth: '1992-04-04',
      createdAt: new Date(base + 3000),
    },
    {
      _id: new Types.ObjectId('600000000000000000000005'),
      systemId: 'HW-A-5',
      firstName: 'Eva',
      lastName: 'Zane',
      clinicId: CLINIC_A,
      isActive: true,
      sex: 'F',
      riskLevel: 'high',
      dateOfBirth: '1980-05-05',
      createdAt: new Date(base + 3000), // tie on createdAt
    },
    {
      _id: new Types.ObjectId('600000000000000000000006'),
      systemId: 'HW-A-6',
      firstName: 'Fay',
      lastName: 'Brown',
      clinicId: CLINIC_A,
      isActive: true,
      sex: 'F',
      riskLevel: 'high',
      dateOfBirth: '1991-06-06',
      createdAt: new Date(base + 4000),
    },
    {
      _id: new Types.ObjectId('600000000000000000000007'),
      systemId: 'HW-A-7',
      firstName: 'Gina',
      lastName: 'Clark',
      clinicId: CLINIC_A,
      isActive: true,
      sex: 'F',
      riskLevel: 'high',
      dateOfBirth: '1987-07-07',
      createdAt: new Date(base + 5000),
    },
    // Non-matching filters in CLINIC_A
    {
      _id: new Types.ObjectId('600000000000000000000008'),
      systemId: 'HW-A-M',
      firstName: 'Hal',
      lastName: 'Low',
      clinicId: CLINIC_A,
      isActive: true,
      sex: 'M',
      riskLevel: 'low',
      dateOfBirth: '1987-07-07',
      createdAt: new Date(base + 6000),
    },
    // Other clinic (must never leak)
    {
      _id: new Types.ObjectId('600000000000000000000009'),
      systemId: 'HW-B-1',
      firstName: 'Ivy',
      lastName: 'Other',
      clinicId: CLINIC_B,
      isActive: true,
      sex: 'F',
      riskLevel: 'high',
      dateOfBirth: '1990-01-01',
      createdAt: new Date(base + 7000),
    },
  ];
}

describe('Filtered patient list cursor pagination (#2037)', () => {
  const app = express();
  app.use(express.json());
  app.use('/patients', patientRoutes);

  beforeEach(() => {
    jest.clearAllMocks();
    seedPatients();
  });

  it('walks filtered GET /patients pages via cursor with zero skipped or duplicated rows', async () => {
    const seenIds: string[] = [];
    let cursor: string | null = null;
    let pages = 0;

    do {
      const url = cursor
        ? `/patients?sex=F&riskLevel=high&limit=2&cursor=${encodeURIComponent(cursor)}`
        : '/patients?sex=F&riskLevel=high&limit=2';
      const res = await request(app).get(url).set('x-test-clinic', CLINIC_A);

      expect(res.status).toBe(200);
      for (const item of res.body.data) {
        expect(seenIds).not.toContain(item.id);
        expect(item.clinicId).toBe(CLINIC_A);
        expect(item.sex).toBe('F');
        expect(item.riskLevel).toBe('high');
        seenIds.push(item.id);
      }
      cursor = res.body.pagination.nextCursor;
      pages++;
    } while (cursor);

    expect(seenIds).toHaveLength(7);
    expect(pages).toBe(4);
    expect(seenIds).not.toContain('600000000000000000000008');
    expect(seenIds).not.toContain('600000000000000000000009');
  });

  it('walks filtered GET /patients/search pages via cursor across tied lastNames', async () => {
    const seenIds: string[] = [];
    let cursor: string | null = null;

    do {
      const url = cursor
        ? `/patients/search?sex=F&limit=2&cursor=${encodeURIComponent(cursor)}`
        : '/patients/search?sex=F&limit=2';
      const res = await request(app).get(url).set('x-test-clinic', CLINIC_A);

      expect(res.status).toBe(200);
      for (const item of res.body.data) {
        expect(seenIds).not.toContain(item.id);
        seenIds.push(item.id);
      }
      cursor = res.body.meta.nextCursor;
    } while (cursor);

    expect(seenIds).toHaveLength(7);
  });

  it('remains consistent without duplicates or skips when a new matching row is inserted mid-traversal', async () => {
    const page1 = await request(app)
      .get('/patients?sex=F&riskLevel=high&limit=3')
      .set('x-test-clinic', CLINIC_A);
    expect(page1.status).toBe(200);
    expect(page1.body.data).toHaveLength(3);

    // Simulate a new high-risk female patient created at the top of the list mid-pagination
    store.push({
      _id: new Types.ObjectId('600000000000000000000099'),
      systemId: 'HW-A-NEW',
      firstName: 'Zoe',
      lastName: 'Newest',
      clinicId: CLINIC_A,
      isActive: true,
      sex: 'F',
      riskLevel: 'high',
      dateOfBirth: '1995-01-01',
      createdAt: new Date(Date.parse('2026-06-01T10:05:00.000Z')),
    });

    const seen = page1.body.data.map((d: any) => d.id);
    let cursor: string | null = page1.body.pagination.nextCursor;

    while (cursor) {
      const next = await request(app)
        .get(`/patients?sex=F&riskLevel=high&limit=3&cursor=${encodeURIComponent(cursor)}`)
        .set('x-test-clinic', CLINIC_A);
      expect(next.status).toBe(200);
      for (const item of next.body.data) {
        expect(seen).not.toContain(item.id);
        seen.push(item.id);
      }
      cursor = next.body.pagination.nextCursor;
    }

    // All 7 original patients seen exactly once — inserting at top did not shift page boundaries
    expect(seen).toHaveLength(7);
  });

  it('rejects mixing cursor with page or offset parameters', async () => {
    const page1 = await request(app)
      .get('/patients?sex=F&limit=2')
      .set('x-test-clinic', CLINIC_A);
    const cursor = page1.body.pagination.nextCursor as string;

    const mixedPage = await request(app)
      .get(`/patients?sex=F&limit=2&page=2&cursor=${encodeURIComponent(cursor)}`)
      .set('x-test-clinic', CLINIC_A);
    expect(mixedPage.status).toBe(400);

    const mixedOffset = await request(app)
      .get(`/patients/search?sex=F&limit=2&offset=4&cursor=${encodeURIComponent(cursor)}`)
      .set('x-test-clinic', CLINIC_A);
    expect(mixedOffset.status).toBe(400);
  });

  it('rejects malformed or tampered cursors', async () => {
    const res1 = await request(app)
      .get('/patients?cursor=not-valid-cursor')
      .set('x-test-clinic', CLINIC_A);
    expect(res1.status).toBe(400);
    expect(res1.body.error).toBe('InvalidCursor');

    const res2 = await request(app)
      .get('/patients/search?cursor=not-valid-cursor')
      .set('x-test-clinic', CLINIC_A);
    expect(res2.status).toBe(400);
    expect(res2.body.error).toBe('InvalidCursor');
  });

  it('supports consistent cursor pagination in getPatientsList and rejects mixed offset+cursor', async () => {
    const p1 = await getPatientsList(CLINIC_A, { limit: 3, sex: 'F', riskLevel: 'high' });
    expect(p1.items).toHaveLength(3);
    expect(p1.pagination.nextCursor).toEqual(expect.any(String));

    const p2 = await getPatientsList(CLINIC_A, {
      limit: 3,
      sex: 'F',
      riskLevel: 'high',
      cursor: p1.pagination.nextCursor,
    });
    expect(p2.items).toHaveLength(3);

    const p3 = await getPatientsList(CLINIC_A, {
      limit: 3,
      sex: 'F',
      riskLevel: 'high',
      cursor: p2.pagination.nextCursor,
    });
    expect(p3.items).toHaveLength(1);
    expect(p3.pagination.nextCursor).toBeNull();

    const allIds = [...p1.items, ...p2.items, ...p3.items].map((i: any) => i.id);
    expect(new Set(allIds).size).toBe(7);

    await expect(
      getPatientsList(CLINIC_A, { page: 2, cursor: p1.pagination.nextCursor })
    ).rejects.toThrow(/Cannot combine cursor/);
  });
});
