import { randomUUID } from 'crypto';
import { Request } from 'express';
import { PaymentRecordModel, PaymentRecord } from '../models/payment-record.model';
import { PaymentDisputeModel, IPaymentDispute } from '../models/payment-dispute.model';
import { stellarClient } from './stellar-client';
import { auditLog } from '../../audit/audit.service';
import logger from '@api/utils/logger';

const REFUND_WINDOW_DAYS = 30;
const REFUND_EXPIRY_MS = 24 * 60 * 60 * 1000;
const DEFAULT_PENDING_REFUND_MAX_AGE_MS = 15 * 60 * 1000;

export type RefundExecutionResult =
  | { ok: true; transactionHash: string; refundIntentId: string; refundAmount: number }
  | { ok: false; status: number; error: string };

export type ExistingRefundResolution =
  | { canProceed: true }
  | { canProceed: false; status: number; error: string };

async function execQuery<T>(queryOrPromise: unknown): Promise<T | null> {
  if (queryOrPromise && typeof (queryOrPromise as { lean?: unknown }).lean === 'function') {
    return (queryOrPromise as { lean: () => Promise<T | null> }).lean();
  }
  return (await queryOrPromise) as T | null;
}

export function isStellarTimeoutError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const e = err as {
    code?: string;
    message?: string;
    response?: { status?: number };
  };
  const status = e.response?.status;
  return (
    e.code === 'ECONNABORTED' ||
    e.code === 'ETIMEDOUT' ||
    status === 408 ||
    status === 504 ||
    /timeout|timed out/i.test(e.message ?? '')
  );
}

export function isTransientVerifyError(errorMsg?: string | undefined): boolean {
  if (!errorMsg) return false;
  return (
    errorMsg.startsWith('Request failed:') ||
    errorMsg.startsWith('Stellar service error') ||
    /timeout|timed out|ECONN|ETIMEDOUT|502|503|504/i.test(errorMsg)
  );
}

function extractTxHashFromError(err: unknown): string | null {
  if (!err || typeof err !== 'object') return null;
  const e = err as {
    txHash?: unknown;
    transactionHash?: unknown;
    hash?: unknown;
    response?: { data?: { txHash?: unknown; transactionHash?: unknown; hash?: unknown } };
  };
  const candidate =
    e.txHash ??
    e.transactionHash ??
    e.hash ??
    e.response?.data?.transactionHash ??
    e.response?.data?.txHash ??
    e.response?.data?.hash;
  return typeof candidate === 'string' && candidate.trim().length > 0 ? candidate.trim() : null;
}

function extractStellarErrorMessage(err: unknown): string {
  if (!err || typeof err !== 'object') return 'Unknown Stellar error';
  const e = err as { message?: string; response?: { data?: { error?: string; message?: string } } };
  return e.response?.data?.error ?? e.response?.data?.message ?? e.message ?? 'Unknown Stellar error';
}

async function markRecordStatus(
  record: (Partial<PaymentRecord> & { _id?: unknown }) | null | undefined,
  update: Record<string, unknown>
): Promise<void> {
  if (record && record._id) {
    await PaymentRecordModel.findByIdAndUpdate(record._id, update);
  }
}

/**
 * Inspect an existing `dispute.refundIntentId` to determine if a refund was truly
 * completed, left pending after an incomplete Stellar submission, or failed.
 */
export async function resolveExistingDisputeRefund(
  dispute: IPaymentDispute
): Promise<ExistingRefundResolution> {
  if (!dispute.refundIntentId) {
    return { canProceed: true };
  }

  const existing = await execQuery<PaymentRecord & { _id?: unknown }>(
    PaymentRecordModel.findOne({ intentId: dispute.refundIntentId })
  );

  // If no record exists (e.g. legacy or mocked dispute with refundIntentId) or confirmed, block retry.
  if (!existing || existing.status === 'confirmed') {
    return { canProceed: false, status: 409, error: 'Refund already issued for this dispute' };
  }

  if (existing.status === 'failed') {
    return { canProceed: true };
  }

  // Existing refund record is still 'pending' from an incomplete submission.
  if (existing.txHash) {
    try {
      const verification = await stellarClient.verifyTransaction(existing.txHash);
      if (verification.found && verification.transaction?.success) {
        await markRecordStatus(existing, {
          status: 'confirmed',
          confirmedAt: new Date(),
        });
        dispute.status = 'resolved_refund';
        if (!dispute.resolvedAt) {
          dispute.resolvedAt = new Date();
        }
        await dispute.save();
        return { canProceed: false, status: 409, error: 'Refund already issued for this dispute' };
      }

      if (isTransientVerifyError(verification.error)) {
        return {
          canProceed: false,
          status: 503,
          error: 'Unable to verify existing pending refund with Horizon; please retry shortly.',
        };
      }
    } catch (err) {
      logger.warn(
        { err, refundIntentId: dispute.refundIntentId },
        'Failed to verify pending refund transaction with Horizon'
      );
      return {
        canProceed: false,
        status: 503,
        error: 'Unable to verify existing pending refund with Horizon; please retry shortly.',
      };
    }
  }

  // Either no txHash was ever returned or Horizon confirmed the tx did not succeed.
  await markRecordStatus(existing, { status: 'failed' });
  return { canProceed: true };
}

/**
 * Issue a Stellar refund for a dispute with explicit pending -> confirmed | failed
 * state transitions so incomplete submissions never leave orphan pending records.
 */
export async function issueDisputeRefund(
  dispute: IPaymentDispute,
  amount: string,
  destinationPublicKey: string,
  userId: string,
  clinicId: string,
  req: Request
): Promise<RefundExecutionResult> {
  const payment = await execQuery<PaymentRecord & { createdAt?: Date }>(
    PaymentRecordModel.findOne({ intentId: dispute.paymentIntentId })
  );
  if (!payment) return { ok: false, status: 404, error: 'Original payment not found' };

  const paymentDate = payment.createdAt;
  if (paymentDate) {
    const daysSince = (Date.now() - new Date(paymentDate).getTime()) / (1000 * 60 * 60 * 24);
    if (daysSince > REFUND_WINDOW_DAYS) {
      return {
        ok: false,
        status: 400,
        error: `Refund window expired. Refunds must be issued within ${REFUND_WINDOW_DAYS} days of original payment.`,
      };
    }
  }

  const originalAmount = parseFloat(payment.amount);
  const refundAmount = parseFloat(amount);
  if (isNaN(refundAmount) || refundAmount <= 0 || refundAmount > originalAmount) {
    return {
      ok: false,
      status: 400,
      error: `Refund amount must be between 0 and ${originalAmount}`,
    };
  }

  if (typeof destinationPublicKey !== 'string' || destinationPublicKey.trim().length === 0) {
    return {
      ok: false,
      status: 400,
      error: 'destinationPublicKey is required',
    };
  }

  const destination = destinationPublicKey.trim();
  const memo = `refund-${dispute.paymentIntentId.slice(0, 16)}`;
  const refundIntentId = randomUUID();

  const refundRecord = await PaymentRecordModel.create({
    intentId: refundIntentId,
    clinicId,
    patientId: dispute.patientId,
    amount: refundAmount.toString(),
    destination,
    memo,
    status: 'pending',
    assetCode: payment.assetCode || 'XLM',
    expiresAt: new Date(Date.now() + REFUND_EXPIRY_MS),
  });

  let transactionHash: string;
  try {
    const response = await stellarClient.issueRefund(
      destination,
      refundAmount.toString(),
      memo
    );
    if (!response?.transactionHash) {
      throw new Error('Stellar refund submission returned without a transactionHash');
    }
    transactionHash = response.transactionHash;
  } catch (err) {
    const maybeHash = extractTxHashFromError(err);
    if (maybeHash) {
      try {
        const verification = await stellarClient.verifyTransaction(maybeHash);
        if (verification.found && verification.transaction?.success) {
          await markRecordStatus(refundRecord as PaymentRecord & { _id?: unknown }, {
            status: 'confirmed',
            txHash: maybeHash,
            confirmedAt: new Date(),
          });

          await auditLog(
            {
              action: 'REFUND_ISSUED',
              userId,
              clinicId,
              resourceType: 'PaymentDispute',
              resourceId: String(dispute._id),
              metadata: { refundIntentId, amount: refundAmount, transactionHash: maybeHash },
            },
            req
          );

          return { ok: true, transactionHash: maybeHash, refundIntentId, refundAmount };
        }
      } catch (verifyErr) {
        logger.warn(
          { verifyErr, refundIntentId, txHash: maybeHash },
          'Refund verification after Horizon error failed'
        );
      }
    }

    await markRecordStatus(refundRecord as PaymentRecord & { _id?: unknown }, {
      status: 'failed',
      ...(maybeHash ? { txHash: maybeHash } : {}),
    });

    const timedOut = isStellarTimeoutError(err);
    logger.error(
      { err, disputeId: String(dispute._id), refundIntentId, timedOut },
      'Stellar refund submission failed; refund record transitioned to failed'
    );

    if (timedOut) {
      return {
        ok: false,
        status: 504,
        error: 'Stellar refund submission timed out; refund marked as failed and can be retried.',
      };
    }

    return {
      ok: false,
      status: 502,
      error: `Stellar refund rejected: ${extractStellarErrorMessage(err)}`,
    };
  }

  await markRecordStatus(refundRecord as PaymentRecord & { _id?: unknown }, {
    status: 'confirmed',
    txHash: transactionHash,
    confirmedAt: new Date(),
  });

  await auditLog(
    {
      action: 'REFUND_ISSUED',
      userId,
      clinicId,
      resourceType: 'PaymentDispute',
      resourceId: String(dispute._id),
      metadata: { refundIntentId, amount: refundAmount, transactionHash },
    },
    req
  );

  return { ok: true, transactionHash, refundIntentId, refundAmount };
}

/**
 * Reconcile pending refund records (`memo: /^refund-/`) whose Horizon submission
 * timed out, failed, or crashed mid-flight.
 */
export async function reconcilePendingRefunds(
  maxAgeMs: number = DEFAULT_PENDING_REFUND_MAX_AGE_MS
): Promise<number> {
  const cutoff = new Date(Date.now() - maxAgeMs);
  const pendingRefunds = await execQuery<Array<PaymentRecord & { _id?: unknown }>>(
    PaymentRecordModel.find({
      status: 'pending',
      memo: { $regex: /^refund-/ },
      createdAt: { $lt: cutoff },
    })
  );

  if (!pendingRefunds || pendingRefunds.length === 0) {
    return 0;
  }

  let reconciled = 0;

  for (const record of pendingRefunds) {
    try {
      if (record.txHash) {
        const result = await stellarClient.verifyTransaction(record.txHash);
        if (result.found && result.transaction?.success) {
          await markRecordStatus(record, {
            status: 'confirmed',
            confirmedAt: new Date(),
          });
          const linkedDispute = await PaymentDisputeModel.findOne({
            refundIntentId: record.intentId,
          });
          if (linkedDispute && linkedDispute.status !== 'resolved_refund') {
            linkedDispute.status = 'resolved_refund';
            if (!linkedDispute.resolvedAt) linkedDispute.resolvedAt = new Date();
            await linkedDispute.save();
          }
          reconciled++;
          continue;
        }

        if (isTransientVerifyError(result.error)) {
          continue;
        }
      }

      await markRecordStatus(record, { status: 'failed' });
      const linkedDispute = await PaymentDisputeModel.findOne({
        refundIntentId: record.intentId,
      });
      if (linkedDispute && linkedDispute.status !== 'resolved_refund') {
        if (typeof (linkedDispute as { set?: unknown }).set === 'function') {
          linkedDispute.set('refundIntentId', undefined);
        } else {
          delete (linkedDispute as { refundIntentId?: string }).refundIntentId;
        }
        await linkedDispute.save();
      }
      reconciled++;
    } catch (err) {
      logger.warn(
        { err, intentId: record.intentId },
        'Failed to reconcile pending refund record'
      );
    }
  }

  return reconciled;
}
