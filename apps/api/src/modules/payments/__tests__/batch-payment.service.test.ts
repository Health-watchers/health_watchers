import { Types } from 'mongoose';

const mockStartSession = jest.fn();
const mockBatchCreate = jest.fn();
const mockBatchFindOne = jest.fn();
const mockBatchFindOneAndUpdate = jest.fn();

jest.mock('../models/batch-payment.model', () => ({
  BatchPaymentModel: {
    startSession: mockStartSession,
    create: mockBatchCreate,
    findOne: mockBatchFindOne,
    findOneAndUpdate: mockBatchFindOneAndUpdate,
  },
}));

const mockInsertMany = jest.fn();
const mockDeleteMany = jest.fn();

jest.mock('../models/payment-record.model', () => ({
  PaymentRecordModel: {
    insertMany: mockInsertMany,
    deleteMany: mockDeleteMany,
  },
}));

const mockAuditLog = jest.fn().mockResolvedValue(undefined);
jest.mock('../../audit/audit.service', () => ({
  auditLog: mockAuditLog,
}));

const mockVerifyTransaction = jest.fn();
jest.mock('../services/stellar-client', () => ({
  stellarClient: {
    verifyTransaction: mockVerifyTransaction,
  },
}));

jest.mock('@api/utils/logger', () => ({
  __esModule: true,
  default: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));

import { BatchPaymentService } from '../batch-payment.service';

const CLINIC_ID = new Types.ObjectId().toString();
const USER_ID = new Types.ObjectId().toString();
const BATCH_OBJECT_ID = new Types.ObjectId();

const DEST_1 = 'GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF';
const DEST_2 = 'GBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB5Q6';

function makeSession() {
  const session = {
    withTransaction: jest.fn(async (fn: () => Promise<void>) => {
      await fn();
    }),
    endSession: jest.fn().mockResolvedValue(undefined),
  };
  return session;
}

describe('BatchPaymentService', () => {
  let service: BatchPaymentService;

  beforeEach(() => {
    jest.clearAllMocks();
    service = new BatchPaymentService();
  });

  describe('createBatch', () => {
    it('creates a pending batch with exact 7-decimal totalAmount and emits audit log', async () => {
      const created = {
        _id: BATCH_OBJECT_ID,
        batchId: 'batch-uuid-1',
        clinicId: CLINIC_ID,
        createdBy: USER_ID,
        payments: [
          { destination: DEST_1, amount: '0.1000000' },
          { destination: DEST_2, amount: '0.2000000' },
        ],
        status: 'pending',
        currency: 'XLM',
        totalAmount: '0.3000000',
      };
      mockBatchCreate.mockResolvedValue(created);

      const batch = await service.createBatch(
        {
          currency: 'XLM',
          payments: [
            { destination: DEST_1, amount: '0.1' },
            { destination: DEST_2, amount: '0.2' },
          ],
        },
        { userId: USER_ID, clinicId: CLINIC_ID }
      );

      expect(batch).toBe(created);
      expect(mockBatchCreate).toHaveBeenCalledWith(
        expect.objectContaining({
          clinicId: CLINIC_ID,
          createdBy: USER_ID,
          totalAmount: '0.3000000',
          status: 'pending',
        })
      );
      expect(mockAuditLog).toHaveBeenCalledWith(
        expect.objectContaining({
          userId: USER_ID,
          clinicId: CLINIC_ID,
          action: 'PAYMENT_CREATE',
          outcome: 'SUCCESS',
        })
      );
    });

    it('rejects duplicate destination addresses', async () => {
      await expect(
        service.createBatch(
          {
            currency: 'XLM',
            payments: [
              { destination: DEST_1, amount: '10' },
              { destination: DEST_1, amount: '5' },
            ],
          },
          { userId: USER_ID, clinicId: CLINIC_ID }
        )
      ).rejects.toThrow(/Duplicate destination/);
      expect(mockBatchCreate).not.toHaveBeenCalled();
    });

    it('rejects zero or non-numeric payment amounts', async () => {
      await expect(
        service.createBatch(
          {
            currency: 'XLM',
            payments: [{ destination: DEST_1, amount: '0' }],
          },
          { userId: USER_ID, clinicId: CLINIC_ID }
        )
      ).rejects.toThrow(/Invalid payment amount/);
    });
  });

  describe('confirmBatch & transaction rollback', () => {
    it('atomically confirms batch and creates PaymentRecords with intentId, assetCode, and batchId', async () => {
      const session = makeSession();
      mockStartSession.mockResolvedValue(session);

      const pendingBatch = {
        _id: BATCH_OBJECT_ID,
        batchId: 'batch-1',
        clinicId: CLINIC_ID,
        status: 'submitted',
        currency: 'XLM',
        totalAmount: '15.0000000',
        payments: [
          { destination: DEST_1, amount: '10.0000000', memo: 'p1' },
          { destination: DEST_2, amount: '5.0000000', memo: 'p2' },
        ],
      };
      const confirmedBatch = {
        ...pendingBatch,
        status: 'confirmed',
        txHash: 'tx-stellar-123',
        confirmedAt: new Date('2026-06-01T12:00:00Z'),
      };

      mockBatchFindOne.mockResolvedValue(pendingBatch);
      mockVerifyTransaction.mockResolvedValue({
        found: true,
        transaction: { hash: 'tx-stellar-123', success: true },
      });
      mockBatchFindOneAndUpdate.mockResolvedValue(confirmedBatch);
      mockInsertMany.mockResolvedValue([]);

      const result = await service.confirmBatch('batch-1', CLINIC_ID, 'tx-stellar-123');

      expect(result.status).toBe('confirmed');
      expect(session.withTransaction).toHaveBeenCalledTimes(1);
      expect(mockBatchFindOneAndUpdate).toHaveBeenCalledWith(
        { batchId: 'batch-1', clinicId: CLINIC_ID, status: { $in: ['pending', 'submitted'] } },
        expect.objectContaining({ status: 'confirmed', txHash: 'tx-stellar-123' }),
        { new: true, session }
      );
      expect(mockInsertMany).toHaveBeenCalledWith(
        expect.arrayContaining([
          expect.objectContaining({
            intentId: expect.any(String),
            clinicId: CLINIC_ID,
            destination: DEST_1,
            amount: '10.0000000',
            assetCode: 'XLM',
            status: 'confirmed',
            txHash: 'tx-stellar-123',
            batchId: BATCH_OBJECT_ID,
          }),
          expect.objectContaining({
            intentId: expect.any(String),
            destination: DEST_2,
            amount: '5.0000000',
          }),
        ]),
        { session, ordered: true }
      );
      expect(session.endSession).toHaveBeenCalledTimes(1);
    });

    it('rolls back batch confirmation when PaymentRecord insertMany fails partway', async () => {
      const confirmSession = makeSession();
      const rollbackSession = makeSession();
      mockStartSession
        .mockResolvedValueOnce(confirmSession)
        .mockResolvedValueOnce(rollbackSession);

      const submittedBatch = {
        _id: BATCH_OBJECT_ID,
        batchId: 'batch-partial-fail',
        clinicId: CLINIC_ID,
        status: 'submitted',
        currency: 'USDC',
        totalAmount: '30.0000000',
        payments: [
          { destination: DEST_1, amount: '10.0000000' },
          { destination: DEST_2, amount: '20.0000000' },
        ],
      };

      mockBatchFindOne.mockResolvedValue(submittedBatch);
      mockVerifyTransaction.mockResolvedValue({
        found: true,
        transaction: { hash: 'tx-stellar-456', success: true },
      });
      mockBatchFindOneAndUpdate
        .mockResolvedValueOnce({
          ...submittedBatch,
          status: 'confirmed',
          txHash: 'tx-stellar-456',
          confirmedAt: new Date(),
        })
        .mockResolvedValueOnce({
          ...submittedBatch,
          status: 'failed',
          rolledBack: true,
          failureReason: 'Write conflict on item 2',
        });

      mockInsertMany.mockRejectedValue(new Error('Write conflict on item 2'));
      mockDeleteMany.mockResolvedValue({ deletedCount: 0 });

      await expect(
        service.confirmBatch('batch-partial-fail', CLINIC_ID, 'tx-stellar-456')
      ).rejects.toThrow('Write conflict on item 2');

      expect(mockDeleteMany).toHaveBeenCalledWith(
        { batchId: BATCH_OBJECT_ID, clinicId: CLINIC_ID },
        { session: rollbackSession }
      );
      expect(mockBatchFindOneAndUpdate).toHaveBeenLastCalledWith(
        { batchId: 'batch-partial-fail', clinicId: CLINIC_ID, status: { $ne: 'confirmed' } },
        expect.objectContaining({
          status: 'failed',
          rolledBack: true,
          failureReason: 'Write conflict on item 2',
        }),
        { new: true, session: rollbackSession }
      );
      expect(confirmSession.endSession).toHaveBeenCalled();
      expect(rollbackSession.endSession).toHaveBeenCalled();
    });

    it('rolls back and marks failed without inserting records when Stellar verification fails', async () => {
      const rollbackSession = makeSession();
      mockStartSession.mockResolvedValue(rollbackSession);

      mockBatchFindOne.mockResolvedValue({
        _id: BATCH_OBJECT_ID,
        batchId: 'batch-stellar-fail',
        clinicId: CLINIC_ID,
        status: 'submitted',
        currency: 'XLM',
        payments: [{ destination: DEST_1, amount: '5.0000000' }],
      });
      mockVerifyTransaction.mockResolvedValue({
        found: false,
        error: 'Transaction not found on Horizon',
      });
      mockDeleteMany.mockResolvedValue({ deletedCount: 0 });
      mockBatchFindOneAndUpdate.mockResolvedValue({
        _id: BATCH_OBJECT_ID,
        batchId: 'batch-stellar-fail',
        status: 'failed',
        rolledBack: true,
      });

      await expect(
        service.confirmBatch('batch-stellar-fail', CLINIC_ID, 'bad-tx')
      ).rejects.toThrow(/Transaction not found on Horizon/);

      expect(mockInsertMany).not.toHaveBeenCalled();
      expect(mockDeleteMany).toHaveBeenCalledTimes(1);
    });

    it('rolls back all records when handlePartialBatchFailure receives any failed item', async () => {
      const rollbackSession = makeSession();
      mockStartSession.mockResolvedValue(rollbackSession);

      mockBatchFindOne.mockResolvedValue({
        _id: BATCH_OBJECT_ID,
        batchId: 'batch-partial-1',
        clinicId: CLINIC_ID,
        status: 'submitted',
        currency: 'XLM',
        payments: [
          { destination: DEST_1, amount: '10.0000000' },
          { destination: DEST_2, amount: '20.0000000' },
        ],
      });
      mockDeleteMany.mockResolvedValue({ deletedCount: 1 });
      mockBatchFindOneAndUpdate.mockResolvedValue({
        _id: BATCH_OBJECT_ID,
        batchId: 'batch-partial-1',
        status: 'failed',
        rolledBack: true,
        failureReason: 'Partial batch failure (1/2 failed): op_no_destination',
      });

      const res = await service.handlePartialBatchFailure('batch-partial-1', CLINIC_ID, [
        { destination: DEST_1, success: true, txHash: 'tx-1' },
        { destination: DEST_2, success: false, error: 'op_no_destination' },
      ]);

      expect(res.status).toBe('failed');
      expect(res.rolledBack).toBe(true);
      expect(mockDeleteMany).toHaveBeenCalledWith(
        { batchId: BATCH_OBJECT_ID, clinicId: CLINIC_ID },
        { session: rollbackSession }
      );
      expect(mockAuditLog).toHaveBeenCalledWith(
        expect.objectContaining({
          clinicId: CLINIC_ID,
          action: 'PAYMENT_CREATE',
          outcome: 'FAILURE',
        })
      );
    });
  });

  describe('cancelBatch & state transitions', () => {
    it('cancels a pending batch scoped to clinicId', async () => {
      mockBatchFindOne.mockResolvedValue({
        _id: BATCH_OBJECT_ID,
        batchId: 'batch-cancel',
        clinicId: CLINIC_ID,
        status: 'pending',
      });
      mockBatchFindOneAndUpdate.mockResolvedValue({
        _id: BATCH_OBJECT_ID,
        batchId: 'batch-cancel',
        clinicId: CLINIC_ID,
        status: 'cancelled',
      });

      const res = await service.cancelBatch('batch-cancel', CLINIC_ID);
      expect(res?.status).toBe('cancelled');
    });

    it('throws 409 conflict when cancelling an already submitted batch', async () => {
      mockBatchFindOne.mockResolvedValue({
        _id: BATCH_OBJECT_ID,
        batchId: 'batch-submitted',
        clinicId: CLINIC_ID,
        status: 'submitted',
      });

      await expect(service.cancelBatch('batch-submitted', CLINIC_ID)).rejects.toThrow(
        /Cannot cancel batch/
      );
    });

    it('rejects invalid backward transitions in updateBatchStatus', async () => {
      mockBatchFindOne.mockResolvedValue({
        _id: BATCH_OBJECT_ID,
        batchId: 'batch-done',
        clinicId: CLINIC_ID,
        status: 'confirmed',
      });

      await expect(
        service.updateBatchStatus('batch-done', 'failed', undefined, 'late error', CLINIC_ID)
      ).rejects.toThrow(/Invalid batch status transition/);
    });
  });
});
