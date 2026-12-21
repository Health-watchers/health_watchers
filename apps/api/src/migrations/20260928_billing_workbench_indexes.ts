/**
 * Migration: 20260928_billing_workbench_indexes
 *
 * Adds a compound index on encounters to efficiently power the Billing Workbench
 * unbilled / denied encounter queries (Issue #1428).
 *
 * Index supports:
 *   - Filter by { clinicId, 'billing.billingStatus' }
 *   - Sort by { createdAt } (date), { 'billing.totalFee' } (amount)
 *
 * The `date` field in the index name maps to the Mongoose `createdAt` timestamp.
 *
 * Also adds supporting indexes for the concurrency-safe billing path
 * (Issue #2052):
 *   - A compound index on the claim/invoice collection supporting the
 *     optimistic-concurrency filter and tenant scoping
 *     ({ clinicId, _id, billingVersion }).
 *   - A compound index on claim line items by { clinicId, claimId } so
 *     line-item reads and total recomputation inside the transaction are
 *     covered.
 */
import { Db } from 'mongodb';

export const INDEX_NAME = 'clinicId_1_billingStatus_1_date_1';

export const CLAIM_CONCURRENCY_INDEX_NAME = 'clinicId_1__id_1_billingVersion_1';

export const CLAIM_LINE_ITEMS_INDEX_NAME = 'clinicId_1_claimId_1';

export async function up(db: Db): Promise<void> {
  await db.collection('encounters').createIndex(
    {
      clinicId: 1,
      'billing.billingStatus': 1,
      createdAt: -1,
    },
    {
      background: true,
      name: INDEX_NAME,
    }
  );

  // Secondary index for amount-based sorting within a billing status
  await db.collection('encounters').createIndex(
    {
      clinicId: 1,
      'billing.billingStatus': 1,
      'billing.totalFee': -1,
    },
    {
      background: true,
      name: 'clinicId_1_billingStatus_1_totalFee_-1',
    }
  );

  // Optimistic-concurrency filter + tenant scoping for claim/invoice updates
  await db.collection('claims').createIndex(
    {
      clinicId: 1,
      _id: 1,
      billingVersion: 1,
    },
    {
      background: true,
      name: CLAIM_CONCURRENCY_INDEX_NAME,
    }
  );

  // Covering index for line-item reads and total recomputation in transactions
  await db.collection('claim_line_items').createIndex(
    {
      clinicId: 1,
      claimId: 1,
    },
    {
      background: true,
      name: CLAIM_LINE_ITEMS_INDEX_NAME,
    }
  );
}

export async function down(db: Db): Promise<void> {
  await db.collection('encounters').dropIndex(INDEX_NAME).catch(() => {});
  await db
    .collection('encounters')
    .dropIndex('clinicId_1_billingStatus_1_totalFee_-1')
    .catch(() => {});
  await db
    .collection('claims')
    .dropIndex(CLAIM_CONCURRENCY_INDEX_NAME)
    .catch(() => {});
  await db
    .collection('claim_line_items')
    .dropIndex(CLAIM_LINE_ITEMS_INDEX_NAME)
    .catch(() => {});
}