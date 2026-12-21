import { Injectable, Logger } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository, LessThanOrEqual, In } from 'typeorm';
import { EmergencyAccess } from './entities/emergency-access.entity';
import { EmergencyAccessStatus } from './enums/emergency-access-status.enum';

/**
 * Context provided by the job scheduler to every job handler.
 * `idempotencyKey` is stable across retries and replicas for a given
 * scheduled run, allowing handlers to avoid duplicate work.
 */
export interface JobContext {
  idempotencyKey: string;
  runId?: string;
  attempt?: number;
}

export interface ExpiryJobResult {
  expiredCount: number;
  scannedCount: number;
  skippedCount: number;
  idempotencyKey: string;
}

const DEFAULT_BATCH_SIZE = 100;
const MAX_BATCHES_PER_RUN = 50;

@Injectable()
export class EmergencyAccessExpiryJob {
  private readonly logger = new Logger(EmergencyAccessExpiryJob.name);

  constructor(
    @InjectRepository(EmergencyAccess)
    private readonly emergencyAccessRepository: Repository<EmergencyAccess>,
  ) {}

  /**
   * Expires all emergency-access grants whose `expiresAt` has passed.
   *
   * Concurrency safety:
   * - Each record is transitioned with a single conditional UPDATE
   *   (`WHERE id = :id AND status = 'ACTIVE' AND expiresAt <= :now`), so
   *   concurrent approval/expiry jobs cannot both win on the same row.
   * - The job is idempotent: re-running with the same `idempotencyKey`
   *   is a no-op for already-expired records because the conditional
   *   update matches zero rows.
   * - Work is processed in bounded batches to keep transactions short
   *   and avoid long-held locks that could block approvals.
   */
  async run(context: JobContext): Promise<ExpiryJobResult> {
    const now = new Date();
    const idempotencyKey = context?.idempotencyKey ?? 'unknown';

    let expiredCount = 0;
    let scannedCount = 0;
    let skippedCount = 0;

    for (let batch = 0; batch < MAX_BATCHES_PER_RUN; batch++) {
      const candidates = await this.emergencyAccessRepository.find({
        select: ['id'],
        where: {
          status: EmergencyAccessStatus.ACTIVE,
          expiresAt: LessThanOrEqual(now),
        },
        order: { expiresAt: 'ASC' },
        take: DEFAULT_BATCH_SIZE,
      });

      if (candidates.length === 0) {
        break;
      }

      scannedCount += candidates.length;
      const ids = candidates.map((c) => c.id);

      // Atomic conditional transition: only rows still ACTIVE and past
      // their deadline are updated. This is the root-cause fix for the
      // approval/expiry race — an approval that flips status to ACTIVE
      // after this query will not be clobbered, and an expiry that runs
      // concurrently with approval will only win if the row is still
      // ACTIVE and expired.
      const updateResult = await this.emergencyAccessRepository
        .createQueryBuilder()
        .update(EmergencyAccess)
        .set({
          status: EmergencyAccessStatus.EXPIRED,
          expiredAt: now,
        })
        .where('id IN (:...ids)', { ids })
        .andWhere('status = :activeStatus', {
          activeStatus: EmergencyAccessStatus.ACTIVE,
        })
        .andWhere('expiresAt <= :now', { now })
        .execute();

      const affected = updateResult.affected ?? 0;
      expiredCount += affected;
      skippedCount += ids.length - affected;

      // Log only record IDs and counts — never PHI or patient identifiers.
      this.logger.log(
        JSON.stringify({
          event: 'emergency_access_expiry_batch',
          idempotencyKey,
          batch,
          scanned: ids.length,
          expired: affected,
          skipped: ids.length - affected,
          recordIds: ids,
        }),
      );

      if (candidates.length < DEFAULT_BATCH_SIZE) {
        break;
      }
    }

    this.logger.log(
      JSON.stringify({
        event: 'emergency_access_expiry_complete',
        idempotencyKey,
        scannedCount,
        expiredCount,
        skippedCount,
      }),
    );

    return { expiredCount, scannedCount, skippedCount, idempotencyKey };
  }
}