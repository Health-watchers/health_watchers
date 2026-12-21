/**
 * Stellar Testnet Integration Suite — Issue #1855
 *
 * Exercises every money-moving function in stellar-service against the live
 * Stellar Testnet (Horizon + Friendbot):
 *  - Horizon health, balance queries, and live fee statistics
 *  - Payment intent creation, submission, and on-chain verification
 *  - Refund submission
 *  - Batch payments
 *  - USDC trustline creation (and idempotency)
 *  - Claimable balance (escrow) creation, lookup, and claiming
 *  - Fee-bump transaction sponsorship
 *  - On-chain digest anchoring
 *  - Ledger transaction fetching and payment reconciliation
 *
 * Automatically skips with a clear message when the Stellar Testnet network
 * (Horizon / Friendbot) is unreachable.
 */

import { describe, it, expect, beforeAll } from '@jest/globals';
import crypto from 'crypto';
import {
  Asset,
  BASE_FEE,
  Horizon,
  Keypair,
  Networks,
  Operation,
  Transaction,
  TransactionBuilder,
} from '@stellar/stellar-sdk';

const TESTNET_HORIZON_URL = 'https://horizon-testnet.stellar.org';
const FRIENDBOT_URL = 'https://friendbot.stellar.org';
// Official Circle Stellar Testnet USDC issuer
const TESTNET_USDC_ISSUER = 'GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5';

let networkAvailable = false;
let skipReason = '';

let platformKeypair: Keypair;
let recipientKeypair: Keypair;
let secondaryRecipientKeypair: Keypair;

let stellarModule: typeof import('../../stellar.js');
let claimableModule: typeof import('../../claimable-balances.js');
let reconciliationModule: typeof import('../../payment-reconciliation.js');
let feeCalculatorModule: typeof import('../../fee-calculator.js');

let submittedPaymentHash = '';
let submittedRefundHash = '';

async function probeTestnetAvailability(): Promise<{ ok: boolean; reason?: string }> {
  if (process.env.SKIP_STELLAR_TESTNET === 'true') {
    return { ok: false, reason: 'SKIP_STELLAR_TESTNET=true is set' };
  }

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 8000);
  try {
    const res = await fetch(`${TESTNET_HORIZON_URL}/`, { signal: controller.signal });
    if (!res.ok) {
      return { ok: false, reason: `Horizon returned HTTP ${res.status}` };
    }
    return { ok: true };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return { ok: false, reason: `Unable to reach ${TESTNET_HORIZON_URL}: ${message}` };
  } finally {
    clearTimeout(timeout);
  }
}

async function fundViaFriendbot(publicKey: string): Promise<void> {
  const res = await fetch(`${FRIENDBOT_URL}?addr=${encodeURIComponent(publicKey)}`);
  if (!res.ok) {
    const body = await res.text().catch(() => '');
    throw new Error(`Friendbot funding failed for ${publicKey}: HTTP ${res.status} ${body}`);
  }
}

function skipIfOffline(): boolean {
  if (!networkAvailable) {
    console.warn(`[stellar-testnet] Skipping test — ${skipReason}`);
    return true;
  }
  return false;
}

beforeAll(async () => {
  const probe = await probeTestnetAvailability();
  if (!probe.ok) {
    networkAvailable = false;
    skipReason = probe.reason ?? 'Stellar Testnet unavailable';
    console.warn(
      `[stellar-testnet] Stellar Testnet unavailable (${skipReason}). Testnet suite will be skipped.`
    );
    return;
  }

  platformKeypair = Keypair.random();
  recipientKeypair = Keypair.random();
  secondaryRecipientKeypair = Keypair.random();

  try {
    await Promise.all([
      fundViaFriendbot(platformKeypair.publicKey()),
      fundViaFriendbot(recipientKeypair.publicKey()),
      fundViaFriendbot(secondaryRecipientKeypair.publicKey()),
    ]);
  } catch (err) {
    networkAvailable = false;
    skipReason = err instanceof Error ? err.message : String(err);
    console.warn(
      `[stellar-testnet] Friendbot unavailable (${skipReason}). Testnet suite will be skipped.`
    );
    return;
  }

  process.env.STELLAR_NETWORK = 'testnet';
  process.env.STELLAR_DRY_RUN = 'false';
  process.env.STELLAR_SECRET_KEY = platformKeypair.secret();
  process.env.STELLAR_PLATFORM_PUBLIC_KEY = platformKeypair.publicKey();
  process.env.STELLAR_SERVICE_SECRET = 'testnet-integration-shared-secret';
  process.env.STELLAR_HORIZON_URLS = TESTNET_HORIZON_URL;

  stellarModule = await import('../../stellar.js');
  claimableModule = await import('../../claimable-balances.js');
  reconciliationModule = await import('../../payment-reconciliation.js');
  feeCalculatorModule = await import('../../fee-calculator.js');

  networkAvailable = true;
}, 90_000);

describe('Stellar Testnet Integration Suite (#1855)', () => {
  it('checks Horizon connectivity, account balances, and live fee statistics', async () => {
    if (skipIfOffline()) return;

    const health = await stellarModule.checkHorizon();
    expect(health.status).toBe('healthy');
    expect(typeof health.latency).toBe('number');

    const accountInfo = await stellarModule.getAccountBalance(platformKeypair.publicKey());
    expect(parseFloat(accountInfo.balance)).toBeGreaterThan(100);

    const feeStats = await stellarModule.getFeeStats();
    expect(parseInt(String(feeStats.standard.stroops), 10)).toBeGreaterThanOrEqual(100);

    const calculated = feeCalculatorModule.calculateCompleteFeatures({
      numberOfOperations: 1,
      baseFeeRate: parseInt(String(feeStats.standard.stroops), 10),
    });
    expect(calculated.totalFee).toBeGreaterThanOrEqual(0);
  });

  it('creates a payment intent, submits it to Testnet, and verifies confirmation', async () => {
    if (skipIfOffline()) return;

    const intent = await stellarModule.createIntent(
      platformKeypair.publicKey(),
      recipientKeypair.publicKey(),
      '5'
    );
    expect(intent.xdr).toBeTruthy();
    expect(intent.hash).toMatch(/^[0-9a-f]{64}$/i);

    const server = new Horizon.Server(TESTNET_HORIZON_URL);
    const tx = new Transaction(intent.xdr, Networks.TESTNET);
    const submitRes = await server.submitTransaction(tx);
    expect(submitRes.hash).toBe(intent.hash);

    submittedPaymentHash = submitRes.hash;

    const verified = await stellarModule.verifyIntent(submittedPaymentHash);
    expect(verified.found).toBe(true);
    expect(verified.successful).toBe(true);
  });

  it('issues a refund on Testnet and verifies it on-chain', async () => {
    if (skipIfOffline()) return;

    const refund = await stellarModule.issueRefund(
      recipientKeypair.publicKey(),
      '2',
      'testnet-refund-1855'
    );
    expect(refund.transactionHash).toMatch(/^[0-9a-f]{64}$/i);
    submittedRefundHash = refund.transactionHash;

    const verified = await stellarModule.verifyIntent(submittedRefundHash);
    expect(verified.found).toBe(true);
    expect(verified.successful).toBe(true);
  });

  it('processes a batch payment to multiple recipients on Testnet', async () => {
    if (skipIfOffline()) return;

    const batch = await stellarModule.processBatchPayments(platformKeypair.publicKey(), [
      { toPublicKey: recipientKeypair.publicKey(), amount: '1' },
      { toPublicKey: secondaryRecipientKeypair.publicKey(), amount: '1' },
    ]);

    expect(batch.hash).toMatch(/^[0-9a-f]{64}$/i);
    expect(batch.count).toBe(2);

    const verified = await stellarModule.verifyIntent(batch.hash);
    expect(verified.found).toBe(true);
    expect(verified.successful).toBe(true);
  });

  it('creates a USDC trustline and handles idempotent retries', async () => {
    if (skipIfOffline()) return;

    const first = await stellarModule.createUsdcTrustline(
      platformKeypair.publicKey(),
      TESTNET_USDC_ISSUER
    );
    expect(first.created).toBe(true);
    expect(first.hash).toMatch(/^[0-9a-f]{64}$/i);

    const second = await stellarModule.createUsdcTrustline(
      platformKeypair.publicKey(),
      TESTNET_USDC_ISSUER
    );
    expect(second.alreadyExists).toBe(true);
    expect(second.trustline).toBe('USDC');
  });

  it('creates, queries, and claims a claimable balance (escrow) on Testnet', async () => {
    if (skipIfOffline()) return;

    const escrowService = new claimableModule.ClaimableBalanceService(
      TESTNET_HORIZON_URL,
      Networks.TESTNET
    );

    const created = await escrowService.createEscrow({
      sourceKeypair: platformKeypair,
      destinationPublicKey: recipientKeypair.publicKey(),
      amount: '3',
      asset: Asset.native(),
      escrowTimeoutSeconds: 300,
    });

    expect(created.balanceId).toBeTruthy();
    expect(created.transactionHash).toMatch(/^[0-9a-f]{64}$/i);

    const fetched = await escrowService.getBalance(created.balanceId);
    expect(fetched.id).toBe(created.balanceId);

    const listed = await escrowService.listBalancesForAccount(recipientKeypair.publicKey());
    expect(listed.some((b) => b.id === created.balanceId)).toBe(true);

    const claimed = await escrowService.claimBalance(recipientKeypair, created.balanceId);
    expect(claimed.transactionHash).toMatch(/^[0-9a-f]{64}$/i);
    expect(parseFloat(claimed.claimedAmount)).toBeCloseTo(3, 5);
  });

  it('sponsors an inner transaction using a fee-bump transaction on Testnet', async () => {
    if (skipIfOffline()) return;

    const server = new Horizon.Server(TESTNET_HORIZON_URL);
    const innerAccount = await server.loadAccount(recipientKeypair.publicKey());

    const innerTx = new TransactionBuilder(innerAccount, {
      fee: BASE_FEE,
      networkPassphrase: Networks.TESTNET,
    })
      .addOperation(
        Operation.payment({
          destination: platformKeypair.publicKey(),
          asset: Asset.native(),
          amount: '1',
        })
      )
      .setTimeout(120)
      .build();

    innerTx.sign(recipientKeypair);

    const bumped = await stellarModule.buildFeeBumpTransaction(innerTx.toXDR());
    expect(bumped.hash).toMatch(/^[0-9a-f]{64}$/i);
    expect(bumped.feeStroops).toBeGreaterThan(0);

    const verified = await stellarModule.verifyIntent(bumped.hash);
    expect(verified.found).toBe(true);
    expect(verified.successful).toBe(true);
  });

  it('anchors a 32-byte digest on-chain on Testnet', async () => {
    if (skipIfOffline()) return;

    const digestHex = crypto
      .createHash('sha256')
      .update('health-watchers-testnet-1855')
      .digest('hex');
    const anchored = await stellarModule.anchorDigest('hw_testnet_1855', digestHex);
    expect(anchored.transactionHash).toMatch(/^[0-9a-f]{64}$/i);
  });

  it('reconciles expected payments against live Testnet ledger transactions', async () => {
    if (skipIfOffline()) return;

    const now = new Date();
    const expectedPayments = [
      {
        id: 'testnet-pay-1',
        txHash: submittedPaymentHash,
        amount: 5,
        asset: 'XLM',
        from: platformKeypair.publicKey(),
        to: recipientKeypair.publicKey(),
        timestamp: now,
        status: 'confirmed' as const,
      },
      {
        id: 'testnet-refund-1',
        txHash: submittedRefundHash,
        amount: 2,
        asset: 'XLM',
        from: platformKeypair.publicKey(),
        to: recipientKeypair.publicKey(),
        timestamp: now,
        status: 'confirmed' as const,
      },
    ];

    const report = await reconciliationModule.runReconciliation(
      expectedPayments,
      recipientKeypair.publicKey()
    );

    expect(report.totalExpected).toBe(expectedPayments.length);
    expect(report.totalMatched).toBeGreaterThanOrEqual(1);
    expect(report.reportId).toBeTruthy();
  });
});
