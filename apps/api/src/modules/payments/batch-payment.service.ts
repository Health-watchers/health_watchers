import { v4 as uuidv4 } from 'uuid';
import type { ClientSession } from 'mongoose';
import {
  BatchPaymentModel,
  BatchPaymentStatus,
  IBatchPayment,
  PaymentInstruction,
} from './models/batch-payment.model';
import { PaymentRecordModel } from './models/payment-record.model';
import { CreateBatchPaymentInput } from './batch-payment.validation';
import { auditLog } from '../audit/audit.service';
import { stellarClient } from './services/stellar-client';
import { AppError, Errors } from '@api/utils/errors';
import logger from '@api/utils/logger';

export interface RequestUser {
  _id?: string;
  userId?: string;
  clinicId: string;
}

export interface BatchSummary {
  batchId: string;
  status: BatchPaymentStatus;
  totalPayments: number;
  totalAmount: string;
  currency: string;
  txHash?: string;
  submittedAt?: Date;
  confirmedAt?: Date;
  cancelledAt?: Date;
  failureReason?: string;
  rolledBack: boolean;
  rolledBackAt?: Date;
}

export interface BatchItemOutcome {
  destination: string;
  success: boolean;
  txHash?: string;
  error?: string;
}

const VALID_TRANSITIONS: Record<BatchPaymentStatus, readonly BatchPaymentStatus[]> = {
  pending: ['submitted', 'failed', 'cancelled'],
  submitted: ['confirmed', 'failed'],
  confirmed: [],
  failed: [],
  cancelled: [],
};

const STROOPS_PER_XLM = 10_000_000;

function computeTotalAmount(payments: readonly PaymentInstruction[]): string {
  let totalStroops = 0;
  for (const payment of payments) {
    const numeric = Number(payment.amount);
    if (!Number.isFinite(numeric) || numeric <= 0) {
      throw AppError.badRequest(`Invalid payment amount for destination ${payment.destination}`);
    }
    totalStroops += Math.round(numeric * STROOPS_PER_XLM);
  }
  return (totalStroops / STROOPS_PER_XLM).toFixed(7);
}

function validateInstructions(payments: readonly PaymentInstruction[]): void {
  if (!payments.length) {
    throw AppError.badRequest('Batch must contain at least one payment instruction');
  }
  const seen = new Set<string>();
  for (const payment of payments) {
    const dest = payment.destination?.trim();
    if (!dest) {
      throw AppError.badRequest('Each payment instruction must include a destination address');
    }
    if (seen.has(dest)) {
      throw AppError.badRequest('Duplicate destination addresses found in batch');
    }
    seen.add(dest);

    const numeric = Number(payment.amount);
    if (!Number.isFinite(numeric) || numeric <= 0) {
      throw AppError.badRequest(`Invalid payment amount: ${payment.amount}`);
    }
  }
}

export class BatchPaymentService {
  async createBatch(input: CreateBatchPaymentInput, user: RequestUser): Promise<IBatchPayment> {
    const actorId = user._id ?? user.userId;
    if (!actorId || !user.clinicId) {
      throw AppError.unauthorized('Authenticated user and clinic context required');
    }

    validateInstructions(input.payments);
    const totalAmount = computeTotalAmount(input.payments);

    const batchId = uuidv4();
    const batch = await BatchPaymentModel.create({
      batchId,
      clinicId: user.clinicId,
      createdBy: actorId,
      payments: input.payments,
      status: 'pending',
      currency: input.currency,
      totalAmount,
    });

    await auditLog({
      userId: actorId,
      clinicId: user.clinicId,
      action: 'PAYMENT_CREATE',
      resourceType: 'BatchPayment',
      resourceId: batch._id.toString(),
      outcome: 'SUCCESS',
      metadata: {
        event: 'BATCH_PAYMENT_CREATED',
        batchId,
        paymentCount: input.payments.length,
        totalAmount,
        currency: input.currency,
      },
    });

    return batch;
  }

  async getBatch(batchId: string, clinicId: string): Promise<IBatchPayment | null> {
    return BatchPaymentModel.findOne({ batchId, clinicId });
  }

  getBatchSummary(batch: IBatchPayment): BatchSummary {
    const summary: BatchSummary = {
      batchId: batch.batchId,
      status: batch.status,
      totalPayments: Array.isArray(batch.payments) ? batch.payments.length : 0,
      totalAmount: batch.totalAmount,
      currency: batch.currency,
      rolledBack: Boolean(batch.rolledBack),
    };
    if (batch.txHash !== undefined) summary.txHash = batch.txHash;
    if (batch.submittedAt !== undefined) summary.submittedAt = batch.submittedAt;
    if (batch.confirmedAt !== undefined) summary.confirmedAt = batch.confirmedAt;
    if (batch.cancelledAt !== undefined) summary.cancelledAt = batch.cancelledAt;
    if (batch.failureReason !== undefined) summary.failureReason = batch.failureReason;
    if (batch.rolledBackAt !== undefined) summary.rolledBackAt = batch.rolledBackAt;
    return summary;
  }

  async cancelBatch(batchId: string, clinicId: string): Promise<IBatchPayment | null> {
    const existing = await BatchPaymentModel.findOne({ batchId, clinicId });
    if (!existing) {
      return null;
    }

    if (existing.status !== 'pending') {
      throw AppError.conflict(`Cannot cancel batch in "${existing.status}" status`);
    }

    const cancelled = await BatchPaymentModel.findOneAndUpdate(
      { batchId, clinicId, status: 'pending' },
      { status: 'cancelled', cancelledAt: new Date() },
      { new: true }
    );

    if (!cancelled) {
      throw AppError.conflict('Batch status changed concurrently and could not be cancelled');
    }

    return cancelled;
  }

  async updateBatchStatus(
    batchId: string,
    status: Exclude<BatchPaymentStatus, 'pending'>,
    txHash?: string,
    failureReason?: string,
    clinicId?: string
  ): Promise<IBatchPayment | null> {
    const filter: Record<string, unknown> = clinicId ? { batchId, clinicId } : { batchId };
    const existing = await BatchPaymentModel.findOne(filter);
    if (!existing) {
      return null;
    }

    const allowed = VALID_TRANSITIONS[existing.status] ?? [];
    if (!allowed.includes(status)) {
      throw AppError.conflict(`Invalid batch status transition from "${existing.status}" to "${status}"`);
    }

    const update: Record<string, unknown> = { status };
    if (status === 'submitted' && txHash) {
      update.txHash = txHash;
      update.submittedAt = new Date();
    } else if (status === 'confirmed' && txHash) {
      update.txHash = txHash;
      update.confirmedAt = new Date();
    } else if (status === 'failed' && failureReason) {
      update.failureReason = failureReason;
    } else if (status === 'cancelled') {
      update.cancelledAt = new Date();
    }

    return BatchPaymentModel.findOneAndUpdate(
      { ...filter, status: existing.status },
      update,
      { new: true }
    );
  }

  /**
   * Persist PaymentRecord documents for a confirmed batch atomically inside a
   * MongoDB transaction. If any record fails validation or insertion, the entire
   * batch insert is rolled back so zero partial records remain.
   */
  async createPaymentRecordsFromBatch(
    batch: IBatchPayment,
    externalSession?: ClientSession
  ): Promise<void> {
    if (batch.status !== 'confirmed' || !batch.txHash) {
      throw AppError.badRequest('Batch must be confirmed with a transaction hash');
    }

    validateInstructions(batch.payments);

    const confirmedAt = batch.confirmedAt ?? new Date();
    const paymentRecords = batch.payments.map((payment) => ({
      intentId: uuidv4(),
      clinicId: String(batch.clinicId),
      destination: payment.destination,
      amount: payment.amount,
      assetCode: batch.currency,
      status: 'confirmed' as const,
      txHash: batch.txHash,
      confirmedAt,
      batchId: batch._id,
      ...(payment.memo !== undefined ? { memo: payment.memo } : {}),
    }));

    if (externalSession) {
      await PaymentRecordModel.insertMany(paymentRecords, {
        session: externalSession,
        ordered: true,
      });
      return;
    }

    const session = await BatchPaymentModel.startSession();
    try {
      await session.withTransaction(async () => {
        await PaymentRecordModel.insertMany(paymentRecords, {
          session,
          ordered: true,
        });
      });
    } finally {
      await session.endSession();
    }
  }

  /**
   * Confirm a submitted/pending batch after verifying the transaction on Stellar.
   * Wraps the BatchPayment status transition and all PaymentRecord inserts in a
   * single MongoDB transaction so any partial failure rolls back all DB changes,
   * keeping the database and Stellar records consistent.
   */
  async confirmBatch(batchId: string, clinicId: string, txHash: string): Promise<IBatchPayment> {
    if (!txHash || !txHash.trim()) {
      throw AppError.badRequest('Transaction hash is required to confirm a batch');
    }

    const existing = await BatchPaymentModel.findOne({ batchId, clinicId });
    if (!existing) {
      throw Errors.payment.notFound(batchId);
    }

    if (existing.status === 'confirmed') {
      if (existing.txHash === txHash) {
        return existing;
      }
      throw Errors.payment.alreadyConfirmed();
    }

    if (existing.status === 'failed' || existing.status === 'cancelled') {
      throw AppError.conflict(`Cannot confirm a batch in "${existing.status}" status`);
    }

    const verification = await stellarClient.verifyTransaction(txHash);
    if (!verification.found || !verification.transaction || !verification.transaction.success) {
      const reason =
        verification.error || 'Stellar transaction verification failed for batch payment';
      await this.rollbackFailedBatch(batchId, clinicId, existing._id, reason);
      throw Errors.payment.failed(reason);
    }

    const confirmedAt = new Date();
    let updatedBatch: IBatchPayment | null = null;
    const session = await BatchPaymentModel.startSession();

    try {
      await session.withTransaction(async () => {
        updatedBatch = await BatchPaymentModel.findOneAndUpdate(
          { batchId, clinicId, status: { $in: ['pending', 'submitted'] } },
          {
            status: 'confirmed',
            txHash,
            confirmedAt,
            rolledBack: false,
          },
          { new: true, session }
        );

        if (!updatedBatch) {
          throw AppError.conflict('Batch payment was modified concurrently');
        }

        await this.createPaymentRecordsFromBatch(updatedBatch, session);
      });
    } catch (error) {
      const reason = error instanceof Error ? error.message : 'Batch payment confirmation failed';
      logger.error(
        { batchId, clinicId, error: reason },
        'Batch payment confirmation failed; database transaction rolled back'
      );
      if (!(error instanceof AppError && error.category === 'conflict')) {
        await this.rollbackFailedBatch(batchId, clinicId, existing._id, reason);
      }
      throw error;
    } finally {
      await session.endSession();
    }

    if (!updatedBatch) {
      throw AppError.conflict('Batch payment was modified concurrently');
    }

    return updatedBatch;
  }

  /**
   * Enforce all-or-nothing rollback when a batch encounters one or more item
   * failures: removes any uncommitted/partial payment records for the batch
   * and marks the batch as failed + rolledBack inside a transaction.
   */
  async handlePartialBatchFailure(
    batchId: string,
    clinicId: string,
    outcomes: readonly BatchItemOutcome[],
    reason?: string
  ): Promise<IBatchPayment> {
    const existing = await BatchPaymentModel.findOne({ batchId, clinicId });
    if (!existing) {
      throw Errors.payment.notFound(batchId);
    }

    if (existing.status === 'confirmed' || existing.status === 'cancelled') {
      throw AppError.conflict(`Cannot roll back a batch in "${existing.status}" status`);
    }

    const failedItems = outcomes.filter((o) => !o.success);
    if (failedItems.length === 0) {
      throw AppError.badRequest('No failed payment outcomes provided for rollback');
    }

    const failureSummary =
      reason ||
      `Partial batch failure (${failedItems.length}/${outcomes.length} failed): ${failedItems[0]?.error || 'unknown error'}`;

    const rolledBack = await this.rollbackFailedBatch(
      batchId,
      clinicId,
      existing._id,
      failureSummary
    );

    if (!rolledBack) {
      throw Errors.payment.notFound(batchId);
    }

    await auditLog({
      clinicId,
      action: 'PAYMENT_CREATE',
      resourceType: 'BatchPayment',
      resourceId: existing._id.toString(),
      outcome: 'FAILURE',
      metadata: {
        event: 'BATCH_PAYMENT_ROLLED_BACK',
        batchId,
        failedCount: failedItems.length,
        totalCount: outcomes.length,
        failureReason: failureSummary,
      },
    });

    return rolledBack;
  }

  private async rollbackFailedBatch(
    batchId: string,
    clinicId: string,
    batchObjectId: IBatchPayment['_id'],
    failureReason: string
  ): Promise<IBatchPayment | null> {
    const session = await BatchPaymentModel.startSession();
    try {
      let result: IBatchPayment | null = null;
      await session.withTransaction(async () => {
        await PaymentRecordModel.deleteMany(
          { batchId: batchObjectId, clinicId },
          { session }
        );
        result = await BatchPaymentModel.findOneAndUpdate(
          { batchId, clinicId, status: { $ne: 'confirmed' } },
          {
            status: 'failed',
            failureReason,
            rolledBack: true,
            rolledBackAt: new Date(),
          },
          { new: true, session }
        );
      });
      return result;
    } finally {
      await session.endSession();
    }
  }
}

export const batchPaymentService = new BatchPaymentService();
