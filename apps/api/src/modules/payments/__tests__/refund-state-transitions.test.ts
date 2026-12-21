/**
 * Refund state transition tests (#2040):
 * - Pending -> failed transition on Horizon rejection or timeout
 * - Recovery & verification when a timeout returns a txHash or leaves an orphan pending record
 * - Retryability on POST /disputes/:id/refund and PUT /disputes/:id/resolve
 * - Reconciliation of stale pending refund and payment records
 */

process.env.MONGO_URI = 'mongodb://localhost:27017/test';
process.env.JWT_ACCESS_TOKEN_SECRET = 'abcdefghijklmnopqrstuvwxyz012345';
process.env.JWT_REFRESH_TOKEN_SECRET = 'abcdefghijklmnopqrstuvwxyz012345';
process.env.API_PORT = '3001';
process.env.NODE_ENV = 'test';

jest.mock('@health-watchers/config', () => ({
  config: {
    jwt: {
      accessTokenSecret: 'test-access-secret',
      refreshTokenSecret: 'test-refresh-secret',
      issuer: 'health-watchers-api',
      audience: 'health-watchers-client',
    },
    apiPort: '3001',
    nodeEnv: 'test',
    mongoUri: '',
    stellarNetwork: 'testnet',
    stellarHorizonUrl: '',
    stellarSecretKey: '',
    stellar: { network: 'testnet', horizonUrl: '', secretKey: '', platformPublicKey: '' },
    supportedAssets: ['XLM'],
    stellarServiceUrl: '',
    geminiApiKey: '',
    fieldEncryptionKey: '',
  },
}));

jest.mock('@api/modules/auth/auth.controller', () => ({ authRoutes: require('express').Router() }));
jest.mock('@api/modules/patients/patients.controller', () => ({
  patientRoutes: require('express').Router(),
}));
jest.mock('@api/modules/encounters/encounters.controller', () => ({
  encounterRoutes: require('express').Router(),
}));
jest.mock('@api/modules/ai/ai.routes', () => require('express').Router());
jest.mock('@api/modules/dashboard/dashboard.routes', () => require('express').Router());
jest.mock('@api/modules/appointments/appointments.controller', () => ({
  appointmentRoutes: require('express').Router(),
}));
jest.mock('@api/modules/clinics/clinics.controller', () => ({
  clinicRoutes: require('express').Router(),
}));
jest.mock('@api/config/db', () => ({
  connectDB: jest.fn().mockReturnValue(new Promise(() => {})),
}));
jest.mock('@api/docs/swagger', () => ({ setupSwagger: jest.fn() }));
jest.mock('@api/modules/payments/services/payment-expiration-job', () => ({
  startPaymentExpirationJob: jest.fn(),
  stopPaymentExpirationJob: jest.fn(),
}));
jest.mock('@api/utils/logger', () => ({
  __esModule: true,
  default: { info: jest.fn(), error: jest.fn(), warn: jest.fn(), debug: jest.fn() },
}));

jest.mock('@api/modules/payments/models/payment-record.model', () => ({
  PaymentRecordModel: {
    findOne: jest.fn(),
    findByIdAndUpdate: jest.fn(),
    updateOne: jest.fn(),
    updateMany: jest.fn(),
    create: jest.fn(),
    countDocuments: jest.fn(),
    find: jest.fn(),
  },
}));

jest.mock('@api/modules/payments/models/payment-dispute.model', () => ({
  PaymentDisputeModel: {
    findOne: jest.fn(),
    find: jest.fn(),
    create: jest.fn(),
  },
}));

jest.mock('@api/modules/payments/services/stellar-client', () => ({
  stellarClient: {
    verifyTransaction: jest.fn(),
    findPaths: jest.fn(),
    getOrderbook: jest.fn(),
    getFeeEstimate: jest.fn(),
    issueRefund: jest.fn(),
  },
}));

jest.mock('@api/modules/audit/audit.service', () => ({
  auditLog: jest.fn().mockResolvedValue(undefined),
}));

jest.mock('@api/lib/email.service', () => ({
  sendDisputeOpenedEmail: jest.fn(),
  sendDisputeResolvedEmail: jest.fn(),
  sendDisputeEvidenceSubmittedEmail: jest.fn(),
  sendPaymentConfirmationEmail: jest.fn(),
}));

import request from 'supertest';
import jwt from 'jsonwebtoken';
import app from '@api/app';
import { PaymentRecordModel } from '../models/payment-record.model';
import { PaymentDisputeModel } from '../models/payment-dispute.model';
import { stellarClient } from '../services/stellar-client';
import { reconcilePendingRefunds } from '../services/refund.service';
import { reconcileStalePending } from '../services/reconciliation-job';

const CLINIC_ID = 'clinic-refund-1';
const USER_ID = '507f1f77bcf86cd799439011';
const DISPUTE_ID = '507f1f77bcf86cd799439020';
const INTENT_ID = 'intent-refund-test-1';

function makeToken(role = 'CLINIC_ADMIN') {
  return jwt.sign(
    { userId: USER_ID, role, clinicId: CLINIC_ID, jti: 'jti-refund-test' },
    'test-access-secret',
    {
      expiresIn: '15m',
      issuer: 'health-watchers-api',
      audience: 'health-watchers-client',
    }
  );
}

const mockPayment = {
  _id: '507f1f77bcf86cd799439012',
  intentId: INTENT_ID,
  amount: '50.00',
  destination: 'GDEST123',
  assetCode: 'XLM',
  clinicId: CLINIC_ID,
  status: 'confirmed',
  createdAt: new Date(),
};

function makeDispute(overrides: Record<string, unknown> = {}) {
  return {
    _id: DISPUTE_ID,
    paymentIntentId: INTENT_ID,
    clinicId: CLINIC_ID,
    patientId: 'patient-1',
    reason: 'duplicate_payment',
    description: 'Charged twice',
    status: 'open',
    openedBy: USER_ID,
    openedAt: new Date(),
    refundIntentId: undefined,
    save: jest.fn().mockResolvedValue(undefined),
    ...overrides,
  };
}

describe('Refund state transitions on incomplete Stellar submission (#2040)', () => {
  beforeEach(() => jest.clearAllMocks());

  it('transitions pending refund record to failed when Horizon rejects', async () => {
    const dispute = makeDispute();
    (PaymentDisputeModel.findOne as jest.Mock).mockResolvedValue(dispute);
    (PaymentRecordModel.findOne as jest.Mock).mockReturnValue({
      lean: jest.fn().mockResolvedValue(mockPayment),
    });
    (PaymentRecordModel.create as jest.Mock).mockResolvedValue({
      _id: 'refund-rec-1',
      intentId: 'refund-intent-1',
      status: 'pending',
    });
    (stellarClient.issueRefund as jest.Mock).mockRejectedValue(
      Object.assign(new Error('Request failed with status code 400'), {
        response: { status: 400, data: { error: 'op_no_destination' } },
      })
    );

    const res = await request(app)
      .post(`/api/v1/payments/disputes/${DISPUTE_ID}/refund`)
      .set('Authorization', `Bearer ${makeToken()}`)
      .send({ amount: '25.00', destinationPublicKey: 'GDEST123' });

    expect(res.status).toBe(502);
    expect(res.body.error).toContain('op_no_destination');
    expect(PaymentRecordModel.create).toHaveBeenCalledWith(
      expect.objectContaining({ status: 'pending' })
    );
    expect(PaymentRecordModel.findByIdAndUpdate).toHaveBeenCalledWith('refund-rec-1', {
      status: 'failed',
    });
    expect(dispute.status).toBe('open');
    expect(dispute.refundIntentId).toBeUndefined();
    expect(dispute.save).not.toHaveBeenCalled();
  });

  it('transitions pending refund record to failed with 504 when Horizon times out', async () => {
    const dispute = makeDispute();
    (PaymentDisputeModel.findOne as jest.Mock).mockResolvedValue(dispute);
    (PaymentRecordModel.findOne as jest.Mock).mockReturnValue({
      lean: jest.fn().mockResolvedValue(mockPayment),
    });
    (PaymentRecordModel.create as jest.Mock).mockResolvedValue({
      _id: 'refund-rec-2',
      intentId: 'refund-intent-2',
      status: 'pending',
    });
    (stellarClient.issueRefund as jest.Mock).mockRejectedValue(
      Object.assign(new Error('timeout of 10000ms exceeded'), { code: 'ECONNABORTED' })
    );

    const res = await request(app)
      .post(`/api/v1/payments/disputes/${DISPUTE_ID}/refund`)
      .set('Authorization', `Bearer ${makeToken()}`)
      .send({ amount: '25.00', destinationPublicKey: 'GDEST123' });

    expect(res.status).toBe(504);
    expect(res.body.error).toMatch(/timed out/i);
    expect(PaymentRecordModel.findByIdAndUpdate).toHaveBeenCalledWith('refund-rec-2', {
      status: 'failed',
    });
    expect(dispute.refundIntentId).toBeUndefined();
  });

  it('confirms refund if timeout error carries a txHash already committed on Horizon', async () => {
    const dispute = makeDispute();
    (PaymentDisputeModel.findOne as jest.Mock).mockResolvedValue(dispute);
    (PaymentRecordModel.findOne as jest.Mock).mockReturnValue({
      lean: jest.fn().mockResolvedValue(mockPayment),
    });
    (PaymentRecordModel.create as jest.Mock).mockResolvedValue({
      _id: 'refund-rec-3',
      intentId: 'refund-intent-3',
      status: 'pending',
    });
    (stellarClient.issueRefund as jest.Mock).mockRejectedValue(
      Object.assign(new Error('Gateway timeout'), {
        code: 'ETIMEDOUT',
        response: { status: 504, data: { transactionHash: 'tx-onchain-123' } },
      })
    );
    (stellarClient.verifyTransaction as jest.Mock).mockResolvedValue({
      found: true,
      transaction: { hash: 'tx-onchain-123', success: true },
    });

    const res = await request(app)
      .post(`/api/v1/payments/disputes/${DISPUTE_ID}/refund`)
      .set('Authorization', `Bearer ${makeToken()}`)
      .send({ amount: '50.00', destinationPublicKey: 'GDEST123' });

    expect(res.status).toBe(200);
    expect(res.body.data.transactionHash).toBe('tx-onchain-123');
    expect(PaymentRecordModel.findByIdAndUpdate).toHaveBeenCalledWith(
      'refund-rec-3',
      expect.objectContaining({ status: 'confirmed', txHash: 'tx-onchain-123' })
    );
    expect(dispute.status).toBe('resolved_refund');
    expect(dispute.save).toHaveBeenCalled();
  });

  it('allows retrying refund when prior refundIntentId points to a failed or orphan pending record', async () => {
    const dispute = makeDispute({ refundIntentId: 'orphan-pending-refund' });
    (PaymentDisputeModel.findOne as jest.Mock).mockResolvedValue(dispute);
    (PaymentRecordModel.findOne as jest.Mock)
      .mockReturnValueOnce({
        lean: jest.fn().mockResolvedValue({
          _id: 'old-rec',
          intentId: 'orphan-pending-refund',
          status: 'pending',
          txHash: undefined,
        }),
      })
      .mockReturnValueOnce({
        lean: jest.fn().mockResolvedValue(mockPayment),
      });
    (PaymentRecordModel.create as jest.Mock).mockResolvedValue({
      _id: 'new-rec',
      intentId: 'new-refund-intent',
      status: 'pending',
    });
    (stellarClient.issueRefund as jest.Mock).mockResolvedValue({
      transactionHash: 'tx-retry-ok',
    });

    const res = await request(app)
      .post(`/api/v1/payments/disputes/${DISPUTE_ID}/refund`)
      .set('Authorization', `Bearer ${makeToken()}`)
      .send({ amount: '20.00', destinationPublicKey: 'GDEST123' });

    expect(res.status).toBe(200);
    expect(PaymentRecordModel.findByIdAndUpdate).toHaveBeenCalledWith('old-rec', {
      status: 'failed',
    });
    expect(PaymentRecordModel.findByIdAndUpdate).toHaveBeenCalledWith(
      'new-rec',
      expect.objectContaining({ status: 'confirmed', txHash: 'tx-retry-ok' })
    );
    expect(dispute.status).toBe('resolved_refund');
  });

  it('reconciles a pending refund with txHash confirmed on Horizon and blocks duplicate refund', async () => {
    const dispute = makeDispute({ refundIntentId: 'pending-with-hash' });
    (PaymentDisputeModel.findOne as jest.Mock).mockResolvedValue(dispute);
    (PaymentRecordModel.findOne as jest.Mock).mockReturnValueOnce({
      lean: jest.fn().mockResolvedValue({
        _id: 'rec-with-hash',
        intentId: 'pending-with-hash',
        status: 'pending',
        txHash: 'tx-already-settled',
      }),
    });
    (stellarClient.verifyTransaction as jest.Mock).mockResolvedValue({
      found: true,
      transaction: { hash: 'tx-already-settled', success: true },
    });

    const res = await request(app)
      .put(`/api/v1/payments/disputes/${DISPUTE_ID}/resolve`)
      .set('Authorization', `Bearer ${makeToken()}`)
      .send({
        status: 'resolved_refund',
        refundAmount: '50.00',
        refundDestination: 'GDEST123',
      });

    expect(res.status).toBe(409);
    expect(stellarClient.issueRefund).not.toHaveBeenCalled();
    expect(PaymentRecordModel.findByIdAndUpdate).toHaveBeenCalledWith(
      'rec-with-hash',
      expect.objectContaining({ status: 'confirmed' })
    );
    expect(dispute.status).toBe('resolved_refund');
    expect(dispute.save).toHaveBeenCalled();
  });
});

describe('reconcilePendingRefunds & reconcileStalePending', () => {
  beforeEach(() => jest.clearAllMocks());

  it('transitions stale pending refund records without txHash to failed and unlocks dispute', async () => {
    const linkedDispute = makeDispute({
      status: 'open',
      refundIntentId: 'stale-refund-1',
    });
    (PaymentRecordModel.find as jest.Mock).mockReturnValue({
      lean: jest.fn().mockResolvedValue([
        {
          _id: 'rec-1',
          intentId: 'stale-refund-1',
          status: 'pending',
          memo: 'refund-intent-1',
          txHash: null,
        },
      ]),
    });
    (PaymentDisputeModel.findOne as jest.Mock).mockResolvedValue(linkedDispute);

    const count = await reconcilePendingRefunds(1000);

    expect(count).toBe(1);
    expect(PaymentRecordModel.findByIdAndUpdate).toHaveBeenCalledWith('rec-1', {
      status: 'failed',
    });
    expect(linkedDispute.refundIntentId).toBeUndefined();
    expect(linkedDispute.save).toHaveBeenCalled();
  });

  it('reconciles stale pending records with null or empty txHash and skips transient errors', async () => {
    (PaymentRecordModel.find as jest.Mock)
      .mockReturnValueOnce({ lean: jest.fn().mockResolvedValue([]) }) // reconcilePendingRefunds
      .mockReturnValueOnce({
        lean: jest.fn().mockResolvedValue([
          { _id: 'p1', intentId: 'i1', txHash: 'hash-transient' },
          { _id: 'p2', intentId: 'i2', txHash: 'hash-missing' },
        ]),
      });
    (stellarClient.verifyTransaction as jest.Mock)
      .mockResolvedValueOnce({ found: false, error: 'Request failed: timeout of 10000ms exceeded' })
      .mockResolvedValueOnce({ found: false, error: 'Transaction not found' });
    (PaymentRecordModel.updateMany as jest.Mock).mockResolvedValue({ modifiedCount: 2 });

    const total = await reconcileStalePending();

    expect(total).toBe(3); // 1 definitive missing + 2 with null/empty/missing txHash
    expect(PaymentRecordModel.updateOne).toHaveBeenCalledTimes(1);
    expect(PaymentRecordModel.updateOne).toHaveBeenCalledWith(
      { _id: 'p2' },
      { status: 'failed' }
    );
    expect(PaymentRecordModel.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        status: 'pending',
        $or: [{ txHash: { $exists: false } }, { txHash: null }, { txHash: '' }],
      }),
      { status: 'failed' }
    );
  });
});
