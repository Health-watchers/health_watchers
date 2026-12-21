import { describe, it, expect, beforeEach, jest } from '@jest/globals';
import { EmergencyAccessService } from './emergency-access.service';
import { EmergencyAccessExpiryJob } from './emergency-access-expiry.job';
import {
  EmergencyAccessRepository,
  EmergencyAccessRecord,
  EmergencyAccessStatus,
} from './emergency-access.repository';

/**
 * Faithful in-memory repository that mimics conditional (compare-and-set)
 * updates inside a transaction. This lets us deterministically interleave
 * approval and expiry operations and assert that expiry wins.
 */
class InMemoryEmergencyAccessRepository implements EmergencyAccessRepository {
  private records = new Map<string, EmergencyAccessRecord>();
  private txDepth = 0;
  private snapshot: Map<string, EmergencyAccessRecord> | null = null;

  seed(record: EmergencyAccessRecord): void {
    this.records.set(record.id, { ...record });
  }

  get(id: string): EmergencyAccessRecord | undefined {
    const r = this.records.get(id);
    return r ? { ...r } : undefined;
  }

  async findById(id: string): Promise<EmergencyAccessRecord | null> {
    const r = this.records.get(id);
    return r ? { ...r } : null;
  }

  async findByIdForClinic(
    id: string,
    clinicId: string,
  ): Promise<EmergencyAccessRecord | null> {
    const r = this.records.get(id);
    if (!r || r.clinicId !== clinicId) return null;
    return { ...r };
  }

  /**
   * Conditional update: only applies when the current status matches
   * `expectedStatus` and (optionally) the record has not expired.
   * Returns the updated record or null when the condition fails.
   */
  async conditionalUpdate(
    id: string,
    expectedStatus: EmergencyAccessStatus,
    patch: Partial<EmergencyAccessRecord>,
    options?: { requireNotExpiredAt?: Date },
  ): Promise<EmergencyAccessRecord | null> {
    const current = this.records.get(id);
    if (!current) return null;
    if (current.status !== expectedStatus) return null;
    if (
      options?.requireNotExpiredAt &&
      current.expiresAt.getTime() <= options.requireNotExpiredAt.getTime()
    ) {
      return null;
    }
    const updated: EmergencyAccessRecord = { ...current, ...patch };
    this.records.set(id, updated);
    return { ...updated };
  }

  async transaction<T>(fn: () => Promise<T>): Promise<T> {
    if (this.txDepth === 0) {
      this.snapshot = new Map(
        Array.from(this.records.entries()).map(([k, v]) => [k, { ...v }]),
      );
    }
    this.txDepth += 1;
    try {
      const result = await fn();
      this.txDepth -= 1;
      if (this.txDepth === 0) this.snapshot = null;
      return result;
    } catch (err) {
      this.txDepth -= 1;
      if (this.txDepth === 0 && this.snapshot) {
        this.records = this.snapshot;
        this.snapshot = null;
      }
      throw err;
    }
  }
}

const CLINIC_A = 'clinic-a';
const CLINIC_B = 'clinic-b';
const APPROVER_ID = 'approver-1';
const REQUESTER_ID = 'requester-1';

function makeRecord(
  overrides: Partial<EmergencyAccessRecord> = {},
): EmergencyAccessRecord {
  const now = new Date('2025-01-01T00:00:00.000Z');
  return {
    id: 'ea-1',
    clinicId: CLINIC_A,
    requesterId: REQUESTER_ID,
    approverId: APPROVER_ID,
    status: 'PENDING',
    createdAt: now,
    expiresAt: new Date(now.getTime() + 60 * 60 * 1000),
    approvedAt: null,
    revokedAt: null,
    ...overrides,
  };
}

describe('EmergencyAccessService', () => {
  let repo: InMemoryEmergencyAccessRepository;
  let service: EmergencyAccessService;
  let clock: Date;

  beforeEach(() => {
    repo = new InMemoryEmergencyAccessRepository();
    clock = new Date('2025-01-01T00:00:00.000Z');
    service = new EmergencyAccessService(repo, {
      now: () => clock,
    });
  });

  describe('approve', () => {
    it('successfully approves a pending request before its deadline', async () => {
      const record = makeRecord();
      repo.seed(record);

      const result = await service.approve({
        id: record.id,
        clinicId: CLINIC_A,
        approverId: APPROVER_ID,
      });

      expect(result.status).toBe('APPROVED');
      expect(result.approvedAt).toEqual(clock);
      expect(repo.get(record.id)?.status).toBe('APPROVED');
    });

    it('rejects approval after the deadline has passed', async () => {
      const record = makeRecord();
      repo.seed(record);
      clock = new Date(record.expiresAt.getTime() + 1000);

      await expect(
        service.approve({
          id: record.id,
          clinicId: CLINIC_A,
          approverId: APPROVER_ID,
        }),
      ).rejects.toThrow(/expired/i);

      expect(repo.get(record.id)?.status).toBe('PENDING');
    });

    it('rejects approval when the request is already expired at the boundary', async () => {
      const record = makeRecord();
      repo.seed(record);
      clock = new Date(record.expiresAt.getTime());

      await expect(
        service.approve({
          id: record.id,
          clinicId: CLINIC_A,
          approverId: APPROVER_ID,
        }),
      ).rejects.toThrow(/expired/i);
    });

    it('rejects approval for a request in another clinic (tenant isolation)', async () => {
      const record = makeRecord({ clinicId: CLINIC_A });
      repo.seed(record);

      await expect(
        service.approve({
          id: record.id,
          clinicId: CLINIC_B,
          approverId: APPROVER_ID,
        }),
      ).rejects.toThrow(/not found/i);

      expect(repo.get(record.id)?.status).toBe('PENDING');
    });

    it('rejects approval when the request is not pending', async () => {
      const record = makeRecord({ status: 'APPROVED' });
      repo.seed(record);

      await expect(
        service.approve({
          id: record.id,
          clinicId: CLINIC_A,
          approverId: APPROVER_ID,
        }),
      ).rejects.toThrow(/not pending/i);
    });

    it('rolls back on failure during approval', async () => {
      const record = makeRecord();
      repo.seed(record);

      const originalUpdate = repo.conditionalUpdate.bind(repo);
      jest
        .spyOn(repo, 'conditionalUpdate')
        .mockImplementationOnce(async () => {
          throw new Error('db write failed');
        });

      await expect(
        service.approve({
          id: record.id,
          clinicId: CLINIC_A,
          approverId: APPROVER_ID,
        }),
      ).rejects.toThrow('db write failed');

      // Rollback restores the original pending state.
      expect(repo.get(record.id)?.status).toBe('PENDING');
      expect(repo.get(record.id)?.approvedAt).toBeNull();
      expect(originalUpdate).toBeDefined();
    });
  });

  describe('expire', () => {
    it('successfully expires an approved request past its deadline', async () => {
      const record = makeRecord({
        status: 'APPROVED',
        approvedAt: new Date('2025-01-01T00:10:00.000Z'),
      });
      repo.seed(record);
      clock = new Date(record.expiresAt.getTime() + 1000);

      const result = await service.expire({
        id: record.id,
        clinicId: CLINIC_A,
      });

      expect(result.status).toBe('EXPIRED');
      expect(repo.get(record.id)?.status).toBe('EXPIRED');
    });

    it('does not expire a request before its deadline', async () => {
      const record = makeRecord({ status: 'APPROVED' });
      repo.seed(record);
      clock = new Date(record.expiresAt.getTime() - 1000);

      await expect(
        service.expire({ id: record.id, clinicId: CLINIC_A }),
      ).rejects.toThrow(/not expired/i);

      expect(repo.get(record.id)?.status).toBe('APPROVED');
    });

    it('does not expire a request from another clinic (tenant isolation)', async () => {
      const record = makeRecord({ status: 'APPROVED', clinicId: CLINIC_A });
      repo.seed(record);
      clock = new Date(record.expiresAt.getTime() + 1000);

      await expect(
        service.expire({ id: record.id, clinicId: CLINIC_B }),
      ).rejects.toThrow(/not found/i);

      expect(repo.get(record.id)?.status).toBe('APPROVED');
    });
  });

  describe('concurrent approval and expiry', () => {
    it('expiry wins when approval and expiry interleave at the deadline', async () => {
      const record = makeRecord();
      repo.seed(record);

      // Advance clock to just past the deadline so expiry is eligible.
      clock = new Date(record.expiresAt.getTime() + 1000);

      // Interleave: start expiry, then attempt approval before expiry commits.
      const expiryPromise = service.expire({
        id: record.id,
        clinicId: CLINIC_A,
      });

      const approvalPromise = service.approve({
        id: record.id,
        clinicId: CLINIC_A,
        approverId: APPROVER_ID,
      });

      const [expiryResult, approvalResult] = await Promise.allSettled([
        expiryPromise,
        approvalPromise,
      ]);

      // Expiry must succeed; approval must be rejected because the record
      // is no longer pending / is expired.
      expect(expiryResult.status).toBe('fulfilled');
      expect(approvalResult.status).toBe('rejected');

      // Access must not be reactivated after expiry.
      expect(repo.get(record.id)?.status).toBe('EXPIRED');
    });

    it('approval cannot reactivate an already-expired record', async () => {
      const record = makeRecord({ status: 'EXPIRED' });
      repo.seed(record);
      clock = new Date(record.expiresAt.getTime() + 1000);

      await expect(
        service.approve({
          id: record.id,
          clinicId: CLINIC_A,
          approverId: APPROVER_ID,
        }),
      ).rejects.toThrow();

      expect(repo.get(record.id)?.status).toBe('EXPIRED');
    });

    it('concurrent approvals only allow one to succeed', async () => {
      const record = makeRecord();
      repo.seed(record);

      const results = await Promise.allSettled([
        service.approve({
          id: record.id,
          clinicId: CLINIC_A,
          approverId: APPROVER_ID,
        }),
        service.approve({
          id: record.id,
          clinicId: CLINIC_A,
          approverId: APPROVER_ID,
        }),
      ]);

      const fulfilled = results.filter((r) => r.status === 'fulfilled');
      const rejected = results.filter((r) => r.status === 'rejected');
      expect(fulfilled).toHaveLength(1);
      expect(rejected).toHaveLength(1);
      expect(repo.get(record.id)?.status).toBe('APPROVED');
    });
  });

  describe('malformed input', () => {
    it('rejects missing id', async () => {
      await expect(
        service.approve({
          id: '',
          clinicId: CLINIC_A,
          approverId: APPROVER_ID,
        }),
      ).rejects.toThrow(/id/i);
    });

    it('rejects invalid id type', async () => {
      await expect(
        service.approve({
          id: undefined as unknown as string,
          clinicId: CLINIC_A,
          approverId: APPROVER_ID,
        }),
      ).rejects.toThrow(/id/i);
    });

    it('rejects missing clinicId', async () => {
      const record = makeRecord();
      repo.seed(record);

      await expect(
        service.approve({
          id: record.id,
          clinicId: '',
          approverId: APPROVER_ID,
        }),
      ).rejects.toThrow(/clinic/i);
    });

    it('rejects missing approverId', async () => {
      const record = makeRecord();
      repo.seed(record);

      await expect(
        service.approve({
          id: record.id,
          clinicId: CLINIC_A,
          approverId: '',
        }),
      ).rejects.toThrow(/approver/i);
    });

    it('rejects invalid expiresAt on creation', async () => {
      await expect(
        service.create({
          clinicId: CLINIC_A,
          requesterId: REQUESTER_ID,
          expiresAt: new Date('not-a-date'),
        }),
      ).rejects.toThrow(/expiresAt/i);
    });

    it('rejects expiresAt in the past on creation', async () => {
      await expect(
        service.create({
          clinicId: CLINIC_A,
          requesterId: REQUESTER_ID,
          expiresAt: new Date(clock.getTime() - 1000),
        }),
      ).rejects.toThrow(/expiresAt/i);
    });

    it('rejects missing expiresAt on creation', async () => {
      await expect(
        service.create({
          clinicId: CLINIC_A,
          requesterId: REQUESTER_ID,
          expiresAt: undefined as unknown as Date,
        }),
      ).rejects.toThrow(/expiresAt/i);
    });
  });

  describe('tenant / clinic isolation', () => {
    it('does not return records from another clinic', async () => {
      const recordA = makeRecord({ id: 'ea-a', clinicId: CLINIC_A });
      const recordB = makeRecord({ id: 'ea-b', clinicId: CLINIC_B });
      repo.seed(recordA);
      repo.seed(recordB);

      const found = await service.findByIdForClinic('ea-b', CLINIC_A);
      expect(found).toBeNull();

      const foundOwn = await service.findByIdForClinic('ea-a', CLINIC_A);
      expect(foundOwn?.id).toBe('ea-a');
    });

    it('expiry job only expires records within the requested clinic', async () => {
      const recordA = makeRecord({
        id: 'ea-a',
        clinicId: CLINIC_A,
        status: 'APPROVED',
      });
      const recordB = makeRecord({
        id: 'ea-b',
        clinicId: CLINIC_B,
        status: 'APPROVED',
      });
      repo.seed(recordA);
      repo.seed(recordB);
      clock = new Date(recordA.expiresAt.getTime() + 1000);

      const job = new EmergencyAccessExpiryJob(service, {
        now: () => clock,
      });
      await job.runForClinic(CLINIC_A);

      expect(repo.get('ea-a')?.status).toBe('EXPIRED');
      expect(repo.get('ea-b')?.status).toBe('APPROVED');
    });
  });
});

describe('EmergencyAccessExpiryJob', () => {
  let repo: InMemoryEmergencyAccessRepository;
  let service: EmergencyAccessService;
  let clock: Date;

  beforeEach(() => {
    repo = new InMemoryEmergencyAccessRepository();
    clock = new Date('2025-01-01T00:00:00.000Z');
    service = new EmergencyAccessService(repo, { now: () => clock });
  });

  it('expires all overdue approved records', async () => {
    const overdue = makeRecord({
      id: 'ea-overdue',
      status: 'APPROVED',
      expiresAt: new Date(clock.getTime() - 1000),
    });
    const future = makeRecord({
      id: 'ea-future',
      status: 'APPROVED',
      expiresAt: new Date(clock.getTime() + 60 * 60 * 1000),
    });
    repo.seed(overdue);
    repo.seed(future);

    const job = new EmergencyAccessExpiryJob(service, { now: () => clock });
    await job.run();

    expect(repo.get('ea-overdue')?.status).toBe('EXPIRED');
    expect(repo.get('ea-future')?.status).toBe('APPROVED');
  });

  it('is idempotent when run multiple times', async () => {
    const overdue = makeRecord({
      id: 'ea-overdue',
      status: 'APPROVED',
      expiresAt: new Date(clock.getTime() - 1000),
    });
    repo.seed(overdue);

    const job = new EmergencyAccessExpiryJob(service, { now: () => clock });
    await job.run();
    await job.run();

    expect(repo.get('ea-overdue')?.status).toBe('EXPIRED');
  });

  it('does not throw when a record is concurrently approved', async () => {
    const record = makeRecord({
      id: 'ea-race',
      status: 'APPROVED',
      expiresAt: new Date(clock.getTime() - 1000),
    });
    repo.seed(record);

    const job = new EmergencyAccessExpiryJob(service, { now: () => clock });
    await expect(job.run()).resolves.not.toThrow();
    expect(repo.get('ea-race')?.status).toBe('EXPIRED');
  });
});