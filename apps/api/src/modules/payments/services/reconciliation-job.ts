import { PaymentRecordModel } from '../models/payment-record.model';
import { stellarClient } from './stellar-client';
import { isTransientVerifyError, reconcilePendingRefunds } from './refund.service';
import logger from '@api/utils/logger';

const STALE_PENDING_HOURS = 24;

/**
 * Check stale pending payments and refunds against Horizon and update their status.
 */
export async function reconcileStalePending(): Promise<number> {
  const refundCount = await reconcilePendingRefunds();
  const threshold = new Date(Date.now() - STALE_PENDING_HOURS * 60 * 60 * 1000);

  const stale = await PaymentRecordModel.find({
    status: 'pending',
    createdAt: { $lt: threshold },
    txHash: { $exists: true, $nin: [null, ''] },
  }).lean();

  let updated = 0;
  for (const record of stale) {
    try {
      const result = await stellarClient.verifyTransaction(record.txHash!);
      if (result.found && result.transaction?.success) {
        await PaymentRecordModel.updateOne(
          { _id: record._id },
          { status: 'confirmed', confirmedAt: new Date() }
        );
        updated++;
      } else if (!isTransientVerifyError(result.error)) {
        await PaymentRecordModel.updateOne({ _id: record._id }, { status: 'failed' });
        updated++;
      }
    } catch (err) {
      logger.warn({ err, intentId: record.intentId }, 'Failed to verify stale payment');
    }
  }

  // Also mark stale pending records with no txHash (missing, null, or empty) as failed
  const noHashResult = await PaymentRecordModel.updateMany(
    {
      status: 'pending',
      createdAt: { $lt: threshold },
      $or: [{ txHash: { $exists: false } }, { txHash: null }, { txHash: '' }],
    },
    { status: 'failed' }
  );

  const total = refundCount + updated + noHashResult.modifiedCount;
  if (total > 0) logger.info({ event: 'stale_pending_reconciled', count: total });
  return total;
}
