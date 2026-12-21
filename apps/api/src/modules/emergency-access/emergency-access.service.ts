import { Injectable, Logger } from '@nestjs/common';
import { Prisma, PrismaClient } from '@prisma/client';

/**
 * Result of attempting to approve an emergency-access request.
 *
 * - `approved`: the request transitioned from PENDING to APPROVED atomically.
 * - `expired`: the request was still PENDING but its deadline had passed; it
 *   was transitioned to EXPIRED instead of being approved.
 * - `conflict`: the request was already in a terminal state (APPROVED,
 *   EXPIRED, REVOKED, etc.) and could not be transitioned.
 * - `not-found`: no request matched the id within the caller's clinic scope.
 */
export type ApproveEmergencyAccessResult =
  | { status: 'approved'; requestId: string; approvedAt: Date }
  | { status: 'expired'; requestId: string; expiredAt: Date }
  | { status: 'conflict'; requestId: string; currentStatus: string }
  | { status: 'not-found'; requestId: string };

/**
 * Result of attempting to expire an emergency-access request.
 *
 * - `expired`: the request transitioned from PENDING to EXPIRED atomically.
 * - `conflict`: the request was already in a terminal state.
 * - `not-found`: no request matched the id within the caller's clinic scope.
 */
export type ExpireEmergencyAccessResult =
  | { status: 'expired'; requestId: string; expiredAt: Date }
  | { status: 'conflict'; requestId: string; currentStatus: string }
  | { status: 'not-found'; requestId: string };

export interface ApproveEmergencyAccessInput {
  requestId: string;
  clinicId: string;
  approverId: string;
  now?: Date;
}

export interface ExpireEmergencyAccessInput {
  requestId: string;
  clinicId: string;
  now?: Date;
}

export interface ExpireDueEmergencyAccessInput {
  clinicId: string;
  now?: Date;
  limit?: number;
}

const DEFAULT_EXPIRE_BATCH_LIMIT = 100;

/**
 * Atomic state-transition service for emergency-access requests.
 *
 * All transitions are implemented as conditional `UPDATE ... WHERE` statements
 * so that concurrent approval and expiry jobs cannot overwrite each other or
 * leave access active past its deadline. Every query is scoped to `clinicId`
 * to preserve tenant isolation.
 *
 * No PHI is ever logged; only opaque identifiers and status values are emitted.
 */
@Injectable()
export class EmergencyAccessService {
  private readonly logger = new Logger(EmergencyAccessService.name);

  constructor(private readonly prisma: PrismaClient) {}

  /**
   * Atomically approve a pending emergency-access request.
   *
   * The update only succeeds when the row is still PENDING *and* its deadline
   * has not passed. If the deadline has passed, the row is transitioned to
   * EXPIRED instead, preventing stale approvals from reactivating expired
   * access. Concurrent callers race on the same conditional update; exactly
   * one wins and the others observe a conflict.
   */
  async approve(
    input: ApproveEmergencyAccessInput,
  ): Promise<ApproveEmergencyAccessResult> {
    const { requestId, clinicId, approverId } = input;
    const now = input.now ?? new Date();

    return this.prisma.$transaction(async (tx) => {
      // Conditional approval: only a PENDING, non-expired request may be
      // approved. `expiresAt > now` enforces the deadline at approval time.
      const approved = await tx.$queryRaw<
        Array<{ id: string; approvedAt: Date }>
      >(Prisma.sql`
        UPDATE "EmergencyAccessRequest"
        SET "status" = 'APPROVED',
            "approvedAt" = ${now},
            "approvedById" = ${approverId},
            "updatedAt" = ${now}
        WHERE "id" = ${requestId}
          AND "clinicId" = ${clinicId}
          AND "status" = 'PENDING'
          AND "expiresAt" > ${now}
        RETURNING "id", "approvedAt"
      `);

      if (approved.length === 1) {
        return {
          status: 'approved',
          requestId: approved[0].id,
          approvedAt: approved[0].approvedAt,
        };
      }

      // Approval did not apply. Determine why, still scoped to the clinic.
      const current = await tx.emergencyAccessRequest.findFirst({
        where: { id: requestId, clinicId },
        select: { id: true, status: true, expiresAt: true },
      });

      if (!current) {
        return { status: 'not-found', requestId };
      }

      if (current.status !== 'PENDING') {
        return {
          status: 'conflict',
          requestId: current.id,
          currentStatus: current.status,
        };
      }

      // Still PENDING but the deadline has passed: transition to EXPIRED
      // atomically so a stale approval cannot reactivate expired access.
      const expired = await tx.$queryRaw<
        Array<{ id: string; expiredAt: Date }>
      >(Prisma.sql`
        UPDATE "EmergencyAccessRequest"
        SET "status" = 'EXPIRED',
            "expiredAt" = ${now},
            "updatedAt" = ${now}
        WHERE "id" = ${requestId}
          AND "clinicId" = ${clinicId}
          AND "status" = 'PENDING'
          AND "expiresAt" <= ${now}
        RETURNING "id", "expiredAt"
      `);

      if (expired.length === 1) {
        return {
          status: 'expired',
          requestId: expired[0].id,
          expiredAt: expired[0].expiredAt,
        };
      }

      // Another concurrent transaction changed the row between our read and
      // write. Re-read to report the terminal state.
      const latest = await tx.emergencyAccessRequest.findFirst({
        where: { id: requestId, clinicId },
        select: { id: true, status: true },
      });

      if (!latest) {
        return { status: 'not-found', requestId };
      }

      return {
        status: 'conflict',
        requestId: latest.id,
        currentStatus: latest.status,
      };
    });
  }

  /**
   * Atomically expire a single pending emergency-access request whose deadline
   * has passed. Scoped to `clinicId`.
   */
  async expire(
    input: ExpireEmergencyAccessInput,
  ): Promise<ExpireEmergencyAccessResult> {
    const { requestId, clinicId } = input;
    const now = input.now ?? new Date();

    return this.prisma.$transaction(async (tx) => {
      const expired = await tx.$queryRaw<
        Array<{ id: string; expiredAt: Date }>
      >(Prisma.sql`
        UPDATE "EmergencyAccessRequest"
        SET "status" = 'EXPIRED',
            "expiredAt" = ${now},
            "updatedAt" = ${now}
        WHERE "id" = ${requestId}
          AND "clinicId" = ${clinicId}
          AND "status" = 'PENDING'
          AND "expiresAt" <= ${now}
        RETURNING "id", "expiredAt"
      `);

      if (expired.length === 1) {
        return {
          status: 'expired',
          requestId: expired[0].id,
          expiredAt: expired[0].expiredAt,
        };
      }

      const current = await tx.emergencyAccessRequest.findFirst({
        where: { id: requestId, clinicId },
        select: { id: true, status: true },
      });

      if (!current) {
        return { status: 'not-found', requestId };
      }

      return {
        status: 'conflict',
        requestId: current.id,
        currentStatus: current.status,
      };
    });
  }

  /**
   * Expire all pending requests for a clinic whose deadline has passed.
   *
   * Uses a single conditional `UPDATE ... RETURNING` so concurrent expiry jobs
   * and approvals cannot double-process or overwrite each other. Returns the
   * identifiers of the rows this call transitioned.
   */
  async expireDue(
    input: ExpireDueEmergencyAccessInput,
  ): Promise<{ expiredIds: string[] }> {
    const { clinicId } = input;
    const now = input.now ?? new Date();
    const limit = input.limit ?? DEFAULT_EXPIRE_BATCH_LIMIT;

    const expired = await this.prisma.$queryRaw<Array<{ id: string }>>(
      Prisma.sql`
        UPDATE "EmergencyAccessRequest"
        SET "status" = 'EXPIRED',
            "expiredAt" = ${now},
            "updatedAt" = ${now}
        WHERE "id" IN (
          SELECT "id"
          FROM "EmergencyAccessRequest"
          WHERE "clinicId" = ${clinicId}
            AND "status" = 'PENDING'
            AND "expiresAt" <= ${now}
          ORDER BY "expiresAt" ASC
          LIMIT ${limit}
          FOR UPDATE SKIP LOCKED
        )
        AND "clinicId" = ${clinicId}
        AND "status" = 'PENDING'
        AND "expiresAt" <= ${now}
        RETURNING "id"
      `,
    );

    const expiredIds = expired.map((row) => row.id);

    if (expiredIds.length > 0) {
      // Log only counts and opaque identifiers — never PHI.
      this.logger.log(
        `Expired ${expiredIds.length} emergency-access request(s) for clinic ${clinicId}`,
      );
    }

    return { expiredIds };
  }
}