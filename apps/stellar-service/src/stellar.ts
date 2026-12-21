import {
  Keypair,
  Horizon,
  TransactionBuilder,
  BASE_FEE,
  Networks,
  Operation,
  Asset,
  Memo,
} from '@stellar/stellar-sdk';
import { stellarConfig } from './config.js';
import { assertTransactionLimit } from './guards.js';
import logger from './logger.js';
import { batchProcessor } from './batch-processor.js';
import ResilientHorizonClient from './horizon-client.js';
import {
  discoverPaths,
  quoteConversion,
  buildPathPaymentOperation,
  DEFAULT_SLIPPAGE_TOLERANCE,
  type DexAsset,
  type DexPathQuote,
} from './dex.js';
import {
  transactionsSubmittedTotal,
  transactionsConfirmedTotal,
  transactionsFailedTotal,
  transactionConfirmationDuration,
  accountBalanceXlm,
  networkFeeStroops,
} from './metrics.js';

// Initialize resilient Horizon client
const horizonClient = new ResilientHorizonClient(stellarConfig.horizonUrls);
horizonClient.startHealthChecks();

/**
 * Normalise a thrown value into a fully-detailed error context for logging.
 * Captures the message, stack, name, and any Horizon-specific result codes —
 * which are essential for debugging failed (and irreversible) transactions.
 */
export function toErrorContext(error: unknown): Record<string, unknown> {
  const err = error as any;
  return {
    message: err?.message ?? String(error),
    name: err?.name,
    stack: err?.stack,
    status: err?.response?.status,
    horizonResultCodes: err?.response?.data?.extras?.result_codes,
    horizonDetail: err?.response?.data?.detail ?? err?.response?.data?.title,
  };
}

/**
 * Instrument a single Horizon API call: logs the request and the response
 * (with timing + outcome) at debug level, and any failure with full context.
 * Returns the wrapped call's result so callers keep their existing behaviour.
 */
export async function withHorizonCall<T>(
  horizonOp: string,
  meta: Record<string, unknown>,
  fn: () => Promise<T>
): Promise<T> {
  const start = Date.now();
  logger.debug({ horizonOp, ...meta, phase: 'request' }, `Horizon request: ${horizonOp}`);
  try {
    const result = await fn();
    logger.debug(
      { horizonOp, ...meta, phase: 'response', outcome: 'success', durationMs: Date.now() - start },
      `Horizon response: ${horizonOp}`
    );
    return result;
  } catch (error) {
    logger.error(
      {
        horizonOp,
        ...meta,
        phase: 'response',
        outcome: 'failure',
        durationMs: Date.now() - start,
        error: toErrorContext(error),
      },
      `Horizon call failed: ${horizonOp}`
    );
    throw error;
  }
}

/**
 * Record a successful transaction submission: increments the submitted and
 * confirmed counters and observes the confirmation duration histogram.
 */
export function recordTransactionSuccess(
  operation: string,
  durationMs: number,
  hash?: string
): void {
  transactionsSubmittedTotal.inc({ operation });
  transactionsConfirmedTotal.inc({ operation });
  transactionConfirmationDuration.observe({ operation }, durationMs / 1000);
  logger.debug(
    { operation, hash, durationMs, outcome: 'confirmed' },
    'Recorded transaction success metrics'
  );
}

/**
 * Record a failed transaction submission: increments the submitted and failed
 * counters. The confirmation duration histogram is not observed for failures.
 */
export function recordTransactionFailure(operation: string, durationMs: number): void {
  transactionsSubmittedTotal.inc({ operation });
  transactionsFailedTotal.inc({ operation });
  logger.debug(
    { operation, durationMs, outcome: 'failed' },
    'Recorded transaction failure metrics'
  );
}

/**
 * Update the account balance gauge for the platform account.
 */
export function recordAccountBalance(publicKey: string, balanceXlm: string | number): void {
  const value = typeof balanceXlm === 'number' ? balanceXlm : parseFloat(balanceXlm);
  if (!Number.isFinite(value)) return;
  accountBalanceXlm.set({ account: publicKey }, value);
}

/**
 * Update the network fee gauge (in stroops).
 */
export function recordNetworkFee(feeStroops: string | number): void {
  const value = typeof feeStroops === 'number' ? feeStroops : parseInt(feeStroops, 10);
  if (!Number.isFinite(value)) return;
  networkFeeStroops.set(value);
}

/**
 * Get the appropriate network passphrase using SDK constants
 */
export function getNetworkPassphrase(): string {
  return stellarConfig.network === 'mainnet' ? Networks.PUBLIC : Networks.TESTNET;
}

/**
 * Get Horizon server instance
 */
export function getHorizonServer(): Horizon.Server {
  return horizonClient.getServer();
}

/**
 * Get network status
 */
export async function getNetworkStatus() {
  return horizonClient.getNetworkStatus();
}

/**
 * Fund an account using Friendbot (testnet only)
 * Returns 403 on mainnet as Friendbot is testnet-only
 */
export async function fundAccount(publicKey: string, amount?: number) {
  // Friendbot is testnet-only
  if (stellarConfig.network === 'mainnet') {
    throw new Error('Friendbot funding is not available on mainnet. Use real XLM instead.');
  }

  const start = Date.now();
  logger.info({ operation: 'fundAccount', publicKey, amount }, 'Funding account via Friendbot');

  try {
    const response = await fetch(
      `https://friendbot.stellar.org?addr=${encodeURIComponent(publicKey)}`
    );

    if (!response.ok) {
      const body = (await response.json().catch(() => ({}))) as { detail?: string };
      throw new Error(body.detail ?? `Friendbot request failed: ${response.statusText}`);
    }

    const json = (await response.json()) as { hash: string; ledger: number };
    const durationMs = Date.now() - start;
    logger.info(
      {
        operation: 'fundAccount',
        publicKey,
        asset: 'XLM',
        hash: json.hash,
        ledger: json.ledger,
        outcome: 'success',
        durationMs,
      },
      'Account funded successfully'
    );

    return {
      funded: true,
      hash: json.hash,
      ledger: json.ledger,
      durationMs,
    };
  } catch (error) {
    logger.error(
      {
        operation: 'fundAccount',
        publicKey,
        asset: 'XLM',
        outcome: 'failure',
        durationMs: Date.now() - start,
        error: toErrorContext(error),
      },
      'Failed to fund account'
    );
    throw error;
  }
}

/**
 * Get account balance and recent transactions
 */
export async function getAccountBalance(publicKey: string) {
  const server = getHorizonServer();
  try {
    const start = Date.now();
    logger.info({ operation: 'getAccountBalance', publicKey }, 'Loading account from Horizon');
    const account = await withHorizonCall('loadAccount', { publicKey }, () =>
      server.loadAccount(publicKey)
    );
    const xlmBalance = account.balances.find((b: any) => b.asset_type === 'native');
    const usdcBalance = account.balances.find(
      (b: any) => b.asset_code === 'USDC' && b.asset_type !== 'native'
    );

    if (xlmBalance) {
      recordAccountBalance(publicKey, xlmBalance.balance);
    }

    const payments = await withHorizonCall('payments', { publicKey }, () =>
      server.payments().forAccount(publicKey).limit(10).order('desc').call()
    );
    const transactions = payments.records
      .filter((r: any) => r.type === 'payment' || r.type === 'create_account')
      .map((r: any) => ({
        id: r.id,
        type: r.type,
        amount: r.amount ?? r.starting_balance ?? '0',
        asset: r.asset_type === 'native' ? 'XLM' : `${r.asset_code}:${r.asset_issuer}`,
        from: r.from ?? r.funder,
        to: r.to ?? r.account,
        hash: r.transaction_hash,
        createdAt: r.created_at,
      }));

    const durationMs = Date.now() - start;
    logger.info(
      { operation: 'getAccountBalance', publicKey, outcome: 'success', durationMs },
      'Fetched account balance and recent transactions'
    );
    return {
      balance: xlmBalance ? xlmBalance.balance : '0',
      usdcBalance: usdcBalance ? usdcBalance.balance : null,
      transactions,
      durationMs,
    };
  } catch (error: any) {
    logger.error(
      {
        operation: 'getAccountBalance',
        publicKey,
        outcome: 'failure',
        error: toErrorContext(error),
      },
      'Failed to get account balance'
    );
    throw error;
  }
}

/**
 * Create a USDC trustline for an account
 */
export async function createUsdcTrustline(publicKey: string, usdcIssuer: string) {
  const start = Date.now();
  logger.info(
    { operation: 'createUsdcTrustline', publicKey, asset: 'USDC', usdcIssuer },
    'Creating USDC trustline'
  );

  try {
    const server = getHorizonServer();
    const sourceAccount = await withHorizonCall('loadAccount', { publicKey }, () =>
      server.loadAccount(publicKey)
    );

    // Check if trustline already exists
    const existing = sourceAccount.balances.find(
      (b: any) => b.asset_code === 'USDC' && b.asset_issuer === usdcIssuer
    );
    if (existing) {
      logger.info(
        {
          operation: 'createUsdcTrustline',
          publicKey,
          asset: 'USDC',
          outcome: 'success',
          alreadyExists: true,
        },
        'USDC trustline already exists'
      );
      return { alreadyExists: true, trustline: 'USDC' };
    }

    const fee = await withHorizonCall('fetchBaseFee', { publicKey }, () => server.fetchBaseFee());
    recordNetworkFee(fee);
    const transaction = new TransactionBuilder(sourceAccount, {
      fee: String(fee),
      networkPassphrase: getNetworkPassphrase(),
    })
      .addOperation(
        Operation.changeTrust({
          asset: new Asset('USDC', usdcIssuer),
        })
      )
      .setTimeout(30)
      .build();

    if (stellarConfig.stellarSecretKey) {
      const keypair = Keypair.fromSecret(stellarConfig.stellarSecretKey);
      transaction.sign(keypair);
      if (!stellarConfig.dryRun) {
        const result = await withHorizonCall(
          'submitTransaction',
          { publicKey, asset: 'USDC' },
          () => server.submitTransaction(transaction)
        );
        const durationMs = Date.now() - start;
        recordTransactionSuccess('createUsdcTrustline', durationMs, result.hash);
        logger.info(
          {
            operation: 'createUsdcTrustline',
            publicKey,
            asset: 'USDC',
            usdcIssuer,
            hash: result.hash,
            outcome: 'success',
            durationMs,
          },
          'USDC trustline created'
        );
        return { created: true, hash: result.hash, durationMs };
      }
    }

    logger.info(
      {
        operation: 'createUsdcTrustline',
        publicKey,
        asset: 'USDC',
        outcome: 'success',
        dryRun: true,
        durationMs: Date.now() - start,
      },
      'USDC trustline transaction built (dry run)'
    );
    return { envelope: transaction.toEnvelope().toXDR('base64'), dryRun: true };
  } catch (error) {
    const durationMs = Date.now() - start;
    recordTransactionFailure('createUsdcTrustline', durationMs);
    logger.error(
      {
        operation: 'createUsdcTrustline',
        publicKey,
        asset: 'USDC',
        usdcIssuer,
        outcome: 'failure',
        durationMs,
        error: toErrorContext(error),
      },
      'Failed to create USDC trustline'
    );
    throw error;
  }
}

/**
 * Create a payment intent (transaction envelope)
 */
export async function createIntent(fromPublicKey: string, toPublicKey: string, amount: string) {
  const amountNum = parseFloat(amount);
  assertTransactionLimit(amountNum);
  const start = Date.now();
  logger.info(
    { operation: 'createIntent', from: fromPublicKey, to: toPublicKey, amount },
    'Creating payment intent'
  );

  const server = getHorizonServer();
  const sourceKeypair = Keypair.fromSecret(stellarConfig.stellarSecretKey);

  try {
    const account = await withHorizonCall('loadAccount', { publicKey: fromPublicKey }, () =>
      server.loadAccount(fromPublicKey)
    );

    const transaction = new TransactionBuilder(account, {
      fee: BASE_FEE,
      networkPassphrase: getNetworkPassphrase(),
    })
      .addOperation(
        Operation.payment({
          destination: toPublicKey,
          asset: Asset.native(),
          amount: amount,
        })
      )
      .setTimeout(300)
      .build();

    transaction.sign(sourceKeypair);

    const xdr = transaction.toXDR();
    const hash = transaction.hash().toString('hex');
    const durationMs = Date.now() - start;

    logger.info(
      {
        operation: 'createIntent',
        from: fromPublicKey,
        to: toPublicKey,
        amount,
        asset: 'XLM',
        hash,
        outcome: 'success',
        durationMs,
      },
      'Payment intent created'
    );

    return {
      xdr,
      hash,
      networkPassphrase: getNetworkPassphrase(),
      envelope: transaction.toEnvelope().toXDR('base64'),
      durationMs,
    };
  } catch (error) {
    logger.error(
      {
        operation: 'createIntent',
        from: fromPublicKey,
        to: toPublicKey,
        amount,
        asset: 'XLM',
        outcome: 'failure',
        durationMs: Date.now() - start,
        error: toErrorContext(error),
      },
      'Failed to create intent'
    );
    throw error;
  }
}

/**
 * Verify a transaction by hash
 */
export async function verifyIntent(hash: string) {
  const start = Date.now();
  logger.info({ operation: 'verifyIntent', hash }, 'Verifying transaction');

  const server = getHorizonServer();

  try {
    const transaction = await withHorizonCall('transactions', { hash }, () =>
      server.transactions().transaction(hash).call()
    );
    const durationMs = Date.now() - start;
    logger.info(
      {
        operation: 'verifyIntent',
        hash,
        successful: transaction.successful,
        outcome: 'success',
        durationMs,
      },
      'Transaction verified'
    );

    return {
      found: true,
      hash: transaction.hash,
      successful: transaction.successful,
      ledger: transaction.ledger_attr,
      createdAt: transaction.created_at,
      durationMs,
    };
  } catch (error: any) {
    if (error.response?.status === 404) {
      logger.info(
        { operation: 'verifyIntent', hash, outcome: 'not_found' },
        'Transaction not found on Horizon'
      );
      return { found: false, error: 'Transaction not found' };
    }
    logger.error(
      { operation: 'verifyIntent', hash, outcome: 'failure', error: toErrorContext(error) },
      'Failed to verify transaction'
    );
    throw error;
  }
}

/**
 * Discover payment paths using strict-receive
 */
export async function findPaths(
  sourceAssetCode: string,
  sourceAssetIssuer: string | undefined,
  destinationAssetCode: string,
  destinationAssetIssuer: string | undefined,
  destinationAmount: string
) {
  const server = getHorizonServer();

  const destAsset =
    destinationAssetCode === 'XLM'
      ? Asset.native()
      : new Asset(destinationAssetCode, destinationAssetIssuer!);

  const sourceAssets =
    sourceAssetCode === 'XLM' ? [Asset.native()] : [new Asset(sourceAssetCode, sourceAssetIssuer!)];

  try {
    const start = Date.now();
    const paths = await withHorizonCall(
      'strictReceivePaths',
      { sourceAssetCode, destinationAssetCode, destinationAmount },
      () => server.strictReceivePaths(sourceAssets, destAsset, destinationAmount).call()
    );

    const durationMs = Date.now() - start;
    logger.info(
      {
        operation: 'findPaths',
        sourceAssetCode,
        destinationAssetCode,
        destinationAmount,
        outcome: 'success',
        durationMs,
        count: paths.records.length,
      },
      'Found payment paths'
    );

    return paths.records.map((p: Horizon.ServerApi.PaymentPathRecord) => ({
      sourceAssetCode: p.source_asset_type === 'native' ? 'XLM' : p.source_asset_code,
      sourceAssetIssuer: p.source_asset_issuer,
      sourceAmount: p.source_amount,
      destinationAssetCode:
        p.destination_asset_type === 'native' ? 'XLM' : p.destination_asset_code,
      destinationAssetIssuer: p.destination_asset_issuer,
      destinationAmount: p.destination_amount,
      path: p.path.map((a: any) => (a.asset_type === 'native' ? 'XLM' : a.asset_code)),
    }));
  } catch (error: any) {
    logger.error(
      {
        operation: 'findPaths',
        sourceAssetCode,
        destinationAssetCode,
        outcome: 'failure',
        error: toErrorContext(error),
      },
      'Failed to find paths'
    );
    throw error;
  }
}

/**
 * Get order book for an asset pair
 */
export async function getOrderbook(
  baseAssetCode: string,
  baseAssetIssuer: string | undefined,
  counterAssetCode: string,
  counterAssetIssuer: string | undefined
) {
  const server = getHorizonServer();

  const base =
    baseAssetCode === 'XLM' ? Asset.native() : new Asset(baseAssetCode, baseAssetIssuer!);
  const counter =
    counterAssetCode === 'XLM' ? Asset.native() : new Asset(counterAssetCode, counterAssetIssuer!);

  try {
    const start = Date.now();
    const orderbook = await withHorizonCall('orderbook', { baseAssetCode, counterAssetCode }, () =>
      server.orderbook(base, counter).call()
    );
    const durationMs = Date.now() - start;
    logger.info(
      {
        operation: 'getOrderbook',
        baseAssetCode,
        counterAssetCode,
        outcome: 'success',
        durationMs,
      },
      'Fetched orderbook'
    );
    return {
      base: baseAssetCode,
      counter: counterAssetCode,
      bids: orderbook.bids.slice(0, 10),
      asks: orderbook.asks.slice(0, 10),
      durationMs,
    };
  } catch (error: any) {
    logger.error(
      {
        operation: 'getOrderbook',
        baseAssetCode,
        counterAssetCode,
        outcome: 'failure',
        error: toErrorContext(error),
      },
      'Failed to get orderbook'
    );
    throw error;
  }
}

const STROOPS_PER_XLM = 10_000_000;

/**
 * Issue a refund by sending XLM from the platform account to a destination
 */
export async function issueRefund(toPublicKey: string, amount: string, memo: string) {
  assertTransactionLimit(parseFloat(amount));

  const start = Date.now();
  logger.info(
    { operation: 'issueRefund', to: toPublicKey, amount, asset: 'XLM' },
    'Issuing refund'
  );

  try {
    const server = getHorizonServer();
    const sourceKeypair = Keypair.fromSecret(stellarConfig.stellarSecretKey);
    const account = await withHorizonCall(
      'loadAccount',
      { publicKey: sourceKeypair.publicKey() },
      () => server.loadAccount(sourceKeypair.publicKey())
    );
    const fee = await withHorizonCall('fetchBaseFee', {}, () => server.fetchBaseFee());
    recordNetworkFee(fee);

    const transaction = new TransactionBuilder(account, {
      fee: String(fee),
      networkPassphrase: getNetworkPassphrase(),
    })
      .addOperation(
        Operation.payment({
          destination: toPublicKey,
          asset: Asset.native(),
          amount,
        })
      )
      .addMemo({ type: 'text', value: memo.slice(0, 28) } as any)
      .setTimeout(300)
      .build();

    transaction.sign(sourceKeypair);

    if (stellarConfig.dryRun) {
      const hash = 'dry-run-' + transaction.hash().toString('hex');
      logger.info(
        {
          operation: 'issueRefund',
          to: toPublicKey,
          amount,
          asset: 'XLM',
          hash,
          outcome: 'success',
          dryRun: true,
          durationMs: Date.now() - start,
        },
        'Refund transaction built (dry run)'
      );
      return { transactionHash: hash, dryRun: true };
    }

    const result = await withHorizonCall(
      'submitTransaction',
      { to: toPublicKey, amount, asset: 'XLM' },
      () => server.submitTransaction(transaction)
    );
    const durationMs = Date.now() - start;
    recordTransactionSuccess('issueRefund', durationMs, result.hash);
    logger.info(
      {
        operation: 'issueRefund',
        hash: result.hash,
        to: toPublicKey,
        amount,
        asset: 'XLM',
        outcome: 'success',
        durationMs,
      },
      'Refund issued'
    );
    return { transactionHash: result.hash, durationMs };
  } catch (error) {
    const durationMs = Date.now() - start;
    recordTransactionFailure('issueRefund', durationMs);
    logger.error(
      {
        operation: 'issueRefund',
        to: toPublicKey,
        amount,
        asset: 'XLM',
        outcome: 'failure',
        durationMs,
        error: toErrorContext(error),
      },
      'Failed to issue refund'
    );
    throw error;
  }
}

/**
 * Anchor a 32-byte digest on-chain for external tamper evidence (#1494).
 *
 * Writes the digest into a single, reused manage-data entry on the platform
 * account (so the base reserve does not grow) and repeats it as a hash memo,
 * leaving every anchored value in the account's transaction history.
 */
export async function anchorDigest(name: string, digestHex: string) {
  if (!/^[0-9a-f]{64}$/i.test(digestHex)) {
    throw new Error('digest must be a 32-byte hex string');
  }
  if (!name || Buffer.byteLength(name) > 64) {
    throw new Error('name must be 1-64 bytes');
  }

  const start = Date.now();
  try {
    const server = getHorizonServer();
    const sourceKeypair = Keypair.fromSecret(stellarConfig.stellarSecretKey);
    const account = await withHorizonCall(
      'loadAccount',
      { publicKey: sourceKeypair.publicKey() },
      () => server.loadAccount(sourceKeypair.publicKey())
    );
    const fee = await withHorizonCall('fetchBaseFee', {}, () => server.fetchBaseFee());

    const transaction = new TransactionBuilder(account, {
      fee: String(fee),
      networkPassphrase: getNetworkPassphrase(),
    })
      .addOperation(Operation.manageData({ name, value: digestHex.toLowerCase() }))
      .addMemo(Memo.hash(digestHex.toLowerCase()))
      .setTimeout(300)
      .build();

    transaction.sign(sourceKeypair);

    if (stellarConfig.dryRun) {
      const hash = 'dry-run-' + transaction.hash().toString('hex');
      logger.info(
        { operation: 'anchorDigest', name, hash, dryRun: true, durationMs: Date.now() - start },
        'Anchor transaction built (dry run)'
      );
      return { transactionHash: hash, dryRun: true };
    }

    const result = await withHorizonCall('submitTransaction', { name }, () =>
      server.submitTransaction(transaction)
    );
    logger.info(
      { operation: 'anchorDigest', name, hash: result.hash, durationMs: Date.now() - start },
      'Digest anchored'
    );
    return { transactionHash: result.hash, ledger: result.ledger };
  } catch (error) {
    logger.error(
      {
        operation: 'anchorDigest',
        name,
        outcome: 'failure',
        durationMs: Date.now() - start,
        error: toErrorContext(error),
      },
      'Failed to anchor digest'
    );
    throw error;
  }
}

function stroopsToXlm(stroops: string): string {
  return (parseInt(stroops, 10) / STROOPS_PER_XLM).toFixed(7);
}

/** Fetch fee statistics from Horizon */
export async function getFeeStats() {
  const start = Date.now();
  const server = getHorizonServer();
  const stats = await withHorizonCall('feeStats', { operation: 'getFeeStats' }, () =>
    server.feeStats()
  );
  const { fee_charged } = stats;
  recordNetworkFee(fee_charged.p50);
  logger.info(
    { operation: 'getFeeStats', outcome: 'success', durationMs: Date.now() - start },
    'Fetched fee statistics'
  );
  return {
    slow: {
      stroops: fee_charged.p10,
      xlm: stroopsToXlm(fee_charged.p10),
      confirmationTime: '~60s',
    },
    standard: {
      stroops: fee_charged.p50,
      xlm: stroopsToXlm(fee_charged.p50),
      confirmationTime: '~30s',
    },
    fast: {
      stroops: fee_charged.p90,
      xlm: stroopsToXlm(fee_charged.p90),
      confirmationTime: '~10s',
    },
    raw: {
      min: fee_charged.min,
      mode: fee_charged.mode,
      max: fee_charged.max,
      p10: fee_charged.p10,
      p50: fee_charged.p50,
      p90: fee_charged.p90,
      p99: fee_charged.p99,
    },
  };
}

/**
 * Wrap an inner transaction XDR in a fee bump transaction signed by the platform keypair.
 * The platform pays the fee; the inner transaction signer pays nothing.
 */
export async function buildFeeBumpTransaction(innerXdr: string): Promise<{
  xdr: string;
  hash: string;
  feeStroops: number;
}> {
  if (!stellarConfig.stellarSecretKey) {
    throw new Error('Platform secret key not configured for fee sponsorship');
  }

  const start = Date.now();
  logger.info({ operation: 'buildFeeBumpTransaction' }, 'Building fee bump transaction');

  try {
    const platformKeypair = Keypair.fromSecret(stellarConfig.stellarSecretKey);
    const { Transaction } = await import('@stellar/stellar-sdk');

    // Deserialise the inner transaction
    const innerTx = new Transaction(innerXdr, getNetworkPassphrase());

    const feeStroops = parseInt(BASE_FEE, 10) * 10; // 10× base fee for priority

    const feeBumpTx = TransactionBuilder.buildFeeBumpTransaction(
      platformKeypair,
      String(feeStroops),
      innerTx,
      getNetworkPassphrase()
    );

    feeBumpTx.sign(platformKeypair);

    const xdr = feeBumpTx.toXDR();
    const hash = feeBumpTx.hash().toString('hex');

    if (!stellarConfig.dryRun) {
      const server = getHorizonServer();
      await withHorizonCall(
        'submitTransaction',
        { operation: 'buildFeeBumpTransaction', hash, feeStroops },
        () => server.submitTransaction(feeBumpTx)
      );
      recordTransactionSuccess('buildFeeBumpTransaction', Date.now() - start, hash);
    }

    logger.info(
      {
        operation: 'buildFeeBumpTransaction',
        hash,
        feeStroops,
        outcome: 'success',
        durationMs: Date.now() - start,
      },
      'Fee bump transaction built'
    );

    return { xdr, hash, feeStroops };
  } catch (error) {
    const durationMs = Date.now() - start;
    recordTransactionFailure('buildFeeBumpTransaction', durationMs);
    logger.error(
      {
        operation: 'buildFeeBumpTransaction',
        outcome: 'failure',
        durationMs,
        error: toErrorContext(error),
      },
      'Failed to build fee bump transaction'
    );
    throw error;
  }
}

/** Check Horizon connectivity and latency */
export async function checkHorizon(): Promise<{
  status: 'healthy' | 'unhealthy';
  latency?: number;
}> {
  const server = getHorizonServer();
  const start = Date.now();
  try {
    await server.feeStats();
    const latency = Date.now() - start;
    logger.debug({ operation: 'checkHorizon', outcome: 'success', latency }, 'Horizon healthy');
    return { status: 'healthy', latency };
  } catch (error) {
    const latency = Date.now() - start;
    logger.warn(
      { operation: 'checkHorizon', outcome: 'failure', latency, error: toErrorContext(error) },
      'Horizon health check failed'
    );
    return { status: 'unhealthy', latency };
  }
}

export interface StreamedTransaction {
  hash: string;
  amount: string;
  asset: string;
  from: string;
  to: string;
  type: string;
  createdAt: string;
}

/**
 * Stream real-time transactions for an account via Horizon SSE.
 * Calls onTransaction for each new payment/create_account record.
 * Returns a close() function to stop the stream.
 */
export function streamAccountTransactions(
  publicKey: string,
  onTransaction: (tx: StreamedTransaction) => void,
  onError?: (err: unknown) => void
): () => void {
  const server = getHorizonServer();

  logger.info(
    { operation: 'streamAccountTransactions', publicKey },
    'Starting account transaction stream'
  );

  const close = server
    .payments()
    .forAccount(publicKey)
    .cursor('now')
    .stream({
      onmessage: (record: any) => {
        if (record.type !== 'payment' && record.type !== 'create_account') return;
        onTransaction({
          hash: record.transaction_hash,
          amount: record.amount ?? record.starting_balance ?? '0',
          asset:
            record.asset_type === 'native' ? 'XLM' : `${record.asset_code}:${record.asset_issuer}`,
          from: record.from ?? record.funder ?? '',
          to: record.to ?? record.account ?? '',
          type: record.type,
          createdAt: record.created_at,
        });
      },
      onerror: (err: unknown) => {
        logger.error(
          {
            operation: 'streamAccountTransactions',
            publicKey,
            outcome: 'failure',
            error: toErrorContext(err),
          },
          'Account transaction stream error'
        );
        onError?.(err);
      },
    });

  return close as () => void;
}

// ── Multi-Signature Payments (Issue #868, #1594) ───────────────────────────────

/**
 * A single signer in a multi-sig configuration.
 * `weight` is the signing weight the signer contributes toward the account
 * thresholds (0–255). A weight of 0 effectively disables the signer.
 */
export interface MultiSigSigner {
  publicKey: string;
  weight: number;
}

/**
 * Account threshold configuration. A transaction is authorised when the sum of
 * the weights of all valid signatures meets or exceeds the threshold for the
 * operation's category (low / medium / high).
 */
export interface MultiSigThresholds {
  low: number;
  medium: number;
  high: number;
}

/**
 * A multi-sig policy describes who may sign and how many weighted signatures
 * are required. For an N-of-M scheme, M signers each carry weight 1 and the
 * threshold equals N.
 */
export interface MultiSigPolicy {
  signers: MultiSigSigner[];
  thresholds: MultiSigThresholds;
}

export interface MultiSigPaymentParams {
  fromPublicKey: string;
  toPublicKey: string;
  amount: string;
  signerPublicKeys: string[];
  /** Optional asset; defaults to native XLM. */
  assetCode?: string;
  assetIssuer?: string;
  /** Optional memo (text, truncated to 28 bytes). */
  memo?: string;
  /** Transaction timeout in seconds (defaults to 300). */
  timeoutSeconds?: number;
}

export interface MultiSigBuildResult {
  xdr: string;
  hash: string;
  signerPublicKeys: string[];
  networkPassphrase: string;
  /** Weighted threshold that must be met for the payment operation. */
  requiredThreshold: number;
  /** Total weight available across all configured signers. */
  totalWeight: number;
}

/**
 * Build a multi-signature payment transaction XDR.
 * Returns an unsigned envelope that must be signed by the required co-signers
 * before submission. The source account must have its thresholds configured
 * to require the signers listed (see {@link buildSetOptionsTransaction}).
 */
export async function buildMultiSigTransaction(
  params: MultiSigPaymentParams
): Promise<MultiSigBuildResult> {
  const {
    fromPublicKey,
    toPublicKey,
    amount,
    signerPublicKeys,
    assetCode,
    assetIssuer,
    memo,
    timeoutSeconds = 300,
  } = params;
  assertTransactionLimit(parseFloat(amount));

  if (!signerPublicKeys.length) {
    throw new Error('At least one co-signer public key is required');
  }

  const start = Date.now();
  logger.info(
    {
      operation: 'buildMultiSigTransaction',
      from: fromPublicKey,
      to: toPublicKey,
      amount,
      signerCount: signerPublicKeys.length,
    },
    'Building multi-sig payment transaction'
  );

  try {
    const server = getHorizonServer();
    const account = await withHorizonCall('loadAccount', { publicKey: fromPublicKey }, () =>
      server.loadAccount(fromPublicKey)
    );
    const fee = await withHorizonCall('fetchBaseFee', {}, () => server.fetchBaseFee());

    const asset =
      assetCode && assetCode !== 'XLM' ? new Asset(assetCode, assetIssuer!) : Asset.native();

    const builder = new TransactionBuilder(account, {
      fee: String(fee),
      networkPassphrase: getNetworkPassphrase(),
    }).addOperation(
      Operation.payment({
        destination: toPublicKey,
        asset,
        amount,
      })
    );

    if (memo) {
      builder.addMemo({ type: 'text', value: memo.slice(0, 28) } as any);
    }

    const transaction = builder.setTimeout(timeoutSeconds).build();

    const xdr = transaction.toXDR();
    const hash = transaction.hash().toString('hex');

    // Derive the required threshold from the on-chain account configuration so
    // callers know how much signing weight still needs to be gathered.
    const { requiredThreshold, totalWeight } = resolveAccountThresholds(account, signerPublicKeys);

    logger.info(
      {
        operation: 'buildMultiSigTransaction',
        hash,
        signerCount: signerPublicKeys.length,
        requiredThreshold,
        totalWeight,
        outcome: 'success',
        durationMs: Date.now() - start,
      },
      'Multi-sig transaction built'
    );

    return {
      xdr,
      hash,
      signerPublicKeys,
      networkPassphrase: getNetworkPassphrase(),
      requiredThreshold,
      totalWeight,
    };
  } catch (error) {
    logger.error(
      {
        operation: 'buildMultiSigTransaction',
        outcome: 'failure',
        durationMs: Date.now() - start,
        error: toErrorContext(error),
      },
      'Failed to build multi-sig transaction'
    );
    throw error;
  }
}

/**
 * Determine the medium threshold (payments are medium-threshold operations) and
 * the total signing weight available for the given signer set. Falls back to a
 * simple N-of-N interpretation when the account has no explicit thresholds.
 */
function resolveAccountThresholds(
  account: Horizon.ServerApi.AccountRecord,
  signerPublicKeys: string[]
): { requiredThreshold: number; totalWeight: number } {
  const thresholds = (account as any).thresholds;
  const medium = thresholds?.med_threshold ?? signerPublicKeys.length;

  const signerWeights = new Map<string, number>();
  for (const s of (account as any).signers ?? []) {
    signerWeights.set(s.key, s.weight ?? 0);
  }

  let totalWeight = 0;
  for (const pk of signerPublicKeys) {
    totalWeight += signerWeights.get(pk) ?? 1;
  }

  return { requiredThreshold: medium, totalWeight };
}

/**
 * Add a signature from a co-signer to an existing transaction XDR.
 * Returns the updated XDR with the new signature appended. Signing the same
 * XDR twice with the same key is idempotent (the SDK replaces the signature).
 */
export function addCoSignerSignature(
  xdr: string,
  signerSecret: string
): { xdr: string; signerPublicKey: string } {
  const keypair = Keypair.fromSecret(signerSecret);
  const transaction = new Transaction(xdr, getNetworkPassphrase());
  transaction.sign(keypair);
  return { xdr: transaction.toXDR(), signerPublicKey: keypair.publicKey() };
}

/**
 * Merge signatures from multiple signed envelopes into a single XDR.
 * Useful when co-signers sign independently and their signatures must be
 * combined before submission. Duplicate signatures are de-duplicated by the SDK.
 */
export function mergeMultiSigSignatures(signedXdrs: string[]): { xdr: string; hash: string } {
  if (!signedXdrs.length) {
    throw new Error('At least one signed XDR is required to merge signatures');
  }

  const networkPassphrase = getNetworkPassphrase();
  const base = new Transaction(signedXdrs[0], networkPassphrase);

  for (const signedXdr of signedXdrs.slice(1)) {
    const other = new Transaction(signedXdr, networkPassphrase);
    for (const signature of other.signatures) {
      base.addSignature(signature.publicKey(), signature.signature());
    }
  }

  return { xdr: base.toXDR(), hash: base.hash().toString('hex') };
}

/**
 * Count the number of distinct signatures currently attached to an XDR.
 */
export function countSignatures(xdr: string): number {
  const transaction = new Transaction(xdr, getNetworkPassphrase());
  return transaction.signatures.length;
}

/**
 * Check whether an XDR has gathered enough signatures to meet the required
 * threshold. This is a best-effort check based on signature count; the
 * authoritative check is performed by Horizon on submission.
 */
export function hasMetThreshold(xdr: string, requiredThreshold: number): boolean {
  return countSignatures(xdr) >= requiredThreshold;
}

/**
 * Submit a fully-signed multi-sig transaction XDR to Horizon.
 * Throws if the envelope does not carry enough signatures to meet the
 * required threshold (when provided).
 */
export async function submitMultiSigTransaction(
  xdr: string,
  requiredThreshold?: number
): Promise<{ hash: string }> {
  const start = Date.now();
  logger.info({ operation: 'submitMultiSigTransaction' }, 'Submitting multi-sig transaction');

  try {
    const server = getHorizonServer();
    const transaction = new Transaction(xdr, getNetworkPassphrase());

    if (requiredThreshold !== undefined && !hasMetThreshold(xdr, requiredThreshold)) {
      throw new Error(
        `Insufficient signatures: have ${countSignatures(xdr)}, need ${requiredThreshold}`
      );
    }

    if (stellarConfig.dryRun) {
      const hash = transaction.hash().toString('hex');
      logger.info(
        {
          operation: 'submitMultiSigTransaction',
          hash,
          outcome: 'success',
          dryRun: true,
          durationMs: Date.now() - start,
        },
        'Multi-sig transaction submitted (dry run)'
      );
      return { hash };
    }

    const result = await withHorizonCall('submitTransaction', {}, () =>
      server.submitTransaction(transaction)
    );

    const durationMs = Date.now() - start;
    recordTransactionSuccess('submitMultiSigTransaction', durationMs, result.hash);
    logger.info(
      {
        operation: 'submitMultiSigTransaction',
        hash: result.hash,
        outcome: 'success',
        durationMs,
      },
      'Multi-sig transaction submitted'
    );
    return { hash: result.hash };
  } catch (error) {
    const durationMs = Date.now() - start;
    recordTransactionFailure('submitMultiSigTransaction', durationMs);
    logger.error(
      {
        operation: 'submitMultiSigTransaction',
        outcome: 'failure',
        durationMs,
        error: toErrorContext(error),
      },
      'Failed to submit multi-sig transaction'
    );
    throw error;
  }
}

/**
 * Build a `setOptions` transaction that configures an account for multi-sig:
 * adds each signer with its weight and sets the low/medium/high thresholds.
 * The transaction is signed by the platform keypair (which must be a signer on
 * the account) and submitted unless running in dry-run mode.
 */
export async function buildSetOptionsTransaction(
  accountPublicKey: string,
  policy: MultiSigPolicy
): Promise<{ xdr: string; hash: string; dryRun: boolean }> {
  const start = Date.now();
  logger.info(
    {
      operation: 'buildSetOptionsTransaction',
      accountPublicKey,
      signerCount: policy.signers.length,
      thresholds: policy.thresholds,
    },
    'Building multi-sig setOptions transaction'
  );

  try {
    const server = getHorizonServer();
    const account = await withHorizonCall('loadAccount', { publicKey: accountPublicKey }, () =>
      server.loadAccount(accountPublicKey)
    );
    const fee = await withHorizonCall('fetchBaseFee', {}, () => server.fetchBaseFee());

    const transaction = new TransactionBuilder(account, {
      fee: String(fee),
      networkPassphrase: getNetworkPassphrase(),
    })
      .addOperation(
        Operation.setOptions({
          signer: policy.signers.map((s) => ({
            ed25519PublicKey: s.publicKey,
            weight: s.weight,
          })),
          lowThreshold: policy.thresholds.low,
          medThreshold: policy.thresholds.medium,
          highThreshold: policy.thresholds.high,
        })
      )
      .setTimeout(300)
      .build();

    const platformKeypair = Keypair.fromSecret(stellarConfig.stellarSecretKey);
    transaction.sign(platformKeypair);

    const xdr = transaction.toXDR();
    const hash = transaction.hash().toString('hex');

    if (stellarConfig.dryRun) {
      logger.info(
        {
          operation: 'buildSetOptionsTransaction',
          accountPublicKey,
          hash,
          outcome: 'success',
          dryRun: true,
          durationMs: Date.now() - start,
        },
        'Multi-sig setOptions transaction built (dry run)'
      );
      return { xdr, hash, dryRun: true };
    }

    const result = await withHorizonCall(
      'submitTransaction',
      { operation: 'buildSetOptionsTransaction', accountPublicKey },
      () => server.submitTransaction(transaction)
    );

    logger.info(
      {
        operation: 'buildSetOptionsTransaction',
        accountPublicKey,
        hash: result.hash,
        outcome: 'success',
        durationMs: Date.now() - start,
      },
      'Multi-sig setOptions transaction submitted'
    );
    return { xdr, hash: result.hash, dryRun: false };
  } catch (error) {
    logger.error(
      {
        operation: 'buildSetOptionsTransaction',
        accountPublicKey,
        outcome: 'failure',
        durationMs: Date.now() - start,
        error: toErrorContext(error),
      },
      'Failed to build multi-sig setOptions transaction'
    );
    throw error;
  }
}

/**
 * Convenience helper to configure an N-of-M multi-sig policy where each of the
 * M signers carries weight 1 and the medium/high thresholds require N signatures.
 */
export function buildNOfMPolicy(signerPublicKeys: string[], requiredSignatures: number): MultiSigPolicy {
  if (requiredSignatures < 1 || requiredSignatures > signerPublicKeys.length) {
    throw new Error(
      `Invalid threshold ${requiredSignatures} for ${signerPublicKeys.length} signers`
    );
  }
  return {
    signers: signerPublicKeys.map((publicKey) => ({ publicKey, weight: 1 })),
    thresholds: {
      low: 1,
      medium: requiredSignatures,
      high: requiredSignatures,
    },
  };
}

// ── Batch Payment Processing (Issue #869) ─────────────────────────────────────

export interface BatchPaymentItem {
  toPublicKey: string;
  amount: string;
  memo?: string;
}

export interface BatchPaymentResult {
  hash: string;
  count: number;
  totalAmount: string;
  durationMs: number;
}

/**
 * Build and submit a batch payment transaction.
 * Bundles up to 100 payments into a single Stellar transaction for efficiency.
 */
export async function processBatchPayments(
  fromPublicKey: string,
  payments: BatchPaymentItem[]
): Promise<BatchPaymentResult> {
  if (!payments.length || payments.length > 100) {
    throw new Error('Batch must contain between 1 and 100 payments');
  }

  const totalAmount = payments.reduce((sum, p) => sum + parseFloat(p.amount), 0).toFixed(7);

  assertTransactionLimit(parseFloat(totalAmount));

  const start = Date.now();
  logger.info(
    { operation: 'processBatchPayments', from: fromPublicKey, count: payments.length, totalAmount },
    'Processing batch payments'
  );

  try {
    const server = getHorizonServer();
    const sourceKeypair = Keypair.fromSecret(stellarConfig.stellarSecretKey);
    const account = await withHorizonCall('loadAccount', { publicKey: fromPublicKey }, () =>
      server.loadAccount(fromPublicKey)
    );
    const fee = await withHorizonCall('fetchBaseFee', {}, () => server.fetchBaseFee());
    recordNetworkFee(fee);

    // Each operation costs one base fee unit
    const totalFee = String(parseInt(String(fee), 10) * payments.length);

    const builder = new TransactionBuilder(account, {
      fee: totalFee,
      networkPassphrase: getNetworkPassphrase(),
    });

    for (const payment of payments) {
      builder.addOperation(
        Operation.payment({
          destination: payment.toPublicKey,
          asset: Asset.native(),
          amount: payment.amount,
        })
      );
    }

    const transaction = builder.setTimeout(300).build();
    transaction.sign(sourceKeypair);

    if (stellarConfig.dryRun) {
      const hash = transaction.hash().toString('hex');
      const durationMs = Date.now() - start;
      logger.info(
        {
          operation: 'processBatchPayments',
          hash,
          count: payments.length,
          totalAmount,
          outcome: 'success',
          dryRun: true,
          durationMs,
        },
        'Batch payment built (dry run)'
      );
      return { hash, count: payments.length, totalAmount, durationMs };
    }

    const result = await withHorizonCall(
      'submitTransaction',
      { count: payments.length, totalAmount },
      () => server.submitTransaction(transaction)
    );

    const durationMs = Date.now() - start;
    recordTransactionSuccess('processBatchPayments', durationMs, result.hash);
    logger.info(
      {
        operation: 'processBatchPayments',
        hash: result.hash,
        count: payments.length,
        totalAmount,
        outcome: 'success',
        durationMs,
      },
      'Batch payments submitted'
    );

    return { hash: result.hash, count: payments.length, totalAmount, durationMs };
  } catch (error) {
    const durationMs = Date.now() - start;
    recordTransactionFailure('processBatchPayments', durationMs);
    logger.error(
      {
        operation: 'processBatchPayments',
        count: payments.length,
        totalAmount,
        outcome: 'failure',
        durationMs,
        error: toErrorContext(error),
      },
      'Failed to process batch payments'
    );
    throw error;
  }
}

// ── DEX Path Payments (Issue #1685) ──────────────────────────────────────────

export interface DexConversionParams {
  /** Account that sends the source asset and pays the network fee. */
  fromPublicKey: string;
  /** Recipient of the destination asset. */
  toPublicKey: string;
  /** Asset the sender pays with (e.g. local-currency stablecoin or XLM). */
  sourceAsset: DexAsset;
  /** Asset the recipient receives (e.g. XLM). */
  destinationAsset: DexAsset;
  /** Amount of the source asset to send (strict-send semantics). */
  sourceAmount: string;
  /** Maximum acceptable rate movement, as a fraction (0.01 = 1%). */
  slippageTolerance?: number;
  /** Optional memo (text, truncated to 28 bytes). */
  memo?: string;
  /** Transaction timeout in seconds (defaults to 300). */
  timeoutSeconds?: number;
}

export interface DexConversionResult {
  hash: string;
  sourceAmount: string;
  destinationAmount: string;
  /** Minimum destination amount enforced on-chain (slippage protection). */
  minDestinationAmount: string;
  exchangeRate: string;
  dexFee: string;
  dryRun: boolean;
  durationMs: number;
}

/**
 * Lifecycle states of a submitted DEX trade. A trade starts as PENDING once the
 * transaction has been submitted to Horizon and is reconciled to a terminal
 * state (CONFIRMED, FAILED or EXPIRED) by {@link reconcileDexTrade}.
 */
export type DexTradeStatus = 'PENDING' | 'CONFIRMED' | 'FAILED' | 'EXPIRED';

export interface DexTradeState {
  hash: string;
  status: DexTradeStatus;
  /** Populated for terminal failure states; never contains secrets or PHI. */
  error?: string;
  ledger?: number;
  updatedAt: number;
}

export interface DexReconciliationOptions {
  /** Maximum time to wait for a matching Horizon response (default 30s). */
  timeoutMs?: number;
  /** Initial backoff between polls (default 500ms). */
  initialBackoffMs?: number;
  /** Upper bound for the backoff interval (default 5s). */
  maxBackoffMs?: number;
  /** Injectable lookup used for tests; defaults to {@link lookupTransactionByHash}. */
  lookup?: (hash: string) => Promise<HorizonTransactionLookup>;
}

export interface HorizonTransactionLookup {
  found: boolean;
  successful?: boolean;
  ledger?: number;
  /** True when Horizon returned a payload that could not be interpreted. */
  malformed?: boolean;
}

const DEFAULT_RECONCILE_TIMEOUT_MS = 30_000;
const DEFAULT_RECONCILE_INITIAL_BACKOFF_MS = 500;
const DEFAULT_RECONCILE_MAX_BACKOFF_MS = 5_000;

const TERMINAL_TRADE_STATUSES: ReadonlySet<DexTradeStatus> = new Set([
  'CONFIRMED',
  'FAILED',
  'EXPIRED',
]);

/** In-memory trade state registry keyed by transaction hash. */
const dexTradeStates = new Map<string, DexTradeState>();
/** Per-trade in-flight reconciliation promises, used as an idempotency lock. */
const dexTradeLocks = new Map<string, Promise<DexTradeState>>();

/**
 * Look up a transaction on Horizon by hash, normalising the response into a
 * small, well-typed shape. A 404 is reported as `found: false`; any other
 * error is rethrown so callers can decide how to handle transport failures.
 */
export async function lookupTransactionByHash(hash: string): Promise<HorizonTransactionLookup> {
  const server = getHorizonServer();
  try {
    const tx = await withHorizonCall('transactions', { hash }, () =>
      server.transactions().transaction(hash).call()
    );
    if (!tx || typeof tx !== 'object' || typeof (tx as any).successful !== 'boolean') {
      return { found: true, malformed: true };
    }
    return {
      found: true,
      successful: (tx as any).successful,
      ledger: (tx as any).ledger_attr ?? (tx as any).ledger,
    };
  } catch (error: any) {
    if (error?.response?.status === 404) {
      return { found: false };
    }
    throw error;
  }
}

/** Read the current state of a tracked DEX trade, if any. */
export function getDexTradeState(hash: string): DexTradeState | undefined {
  const state = dexTradeStates.get(hash);
  return state ? { ...state } : undefined;
}

/**
 * Apply a state transition for a trade. Terminal states are immutable: once a
 * trade is CONFIRMED, FAILED or EXPIRED, later (possibly out-of-order) updates
 * are ignored so concurrent responses cannot regress it.
 */
export function transitionDexTradeState(
  hash: string,
  next: DexTradeStatus,
  details: { error?: string; ledger?: number } = {}
): DexTradeState {
  const current = dexTradeStates.get(hash);
  if (current && TERMINAL_TRADE_STATUSES.has(current.status)) {
    return { ...current };
  }
  const updated: DexTradeState = {
    hash,
    status: next,
    error: details.error,
    ledger: details.ledger,
    updatedAt: Date.now(),
  };
  dexTradeStates.set(hash, updated);
  return { ...updated };
}

/**
 * Mark a submitted trade as PENDING. If the trade already reached a terminal
 * state (e.g. a duplicate submission callback) the existing state is kept.
 */
export function markDexTradePending(hash: string): DexTradeState {
  const current = dexTradeStates.get(hash);
  if (current && TERMINAL_TRADE_STATUSES.has(current.status)) {
    return { ...current };
  }
  return transitionDexTradeState(hash, 'PENDING');
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Reconcile a submitted DEX trade against Horizon with a bounded timeout and
 * exponential backoff. The trade is transitioned to CONFIRMED on a matching
 * successful response, or to FAILED/EXPIRED on a failed transaction, timeout
 * with no response, or malformed Horizon payload.
 *
 * Concurrent calls for the same hash share a single in-flight reconciliation
 * (idempotency lock) so duplicate polls cannot race or regress the state.
 */
export function reconcileDexTrade(
  hash: string,
  options: DexReconciliationOptions = {}
): Promise<DexTradeState> {
  const existing = dexTradeLocks.get(hash);
  if (existing) {
    return existing;
  }

  const run = (async (): Promise<DexTradeState> => {
    const timeoutMs = options.timeoutMs ?? DEFAULT_RECONCILE_TIMEOUT_MS;
    const maxBackoffMs = options.maxBackoffMs ?? DEFAULT_RECONCILE_MAX_BACKOFF_MS;
    let backoffMs = options.initialBackoffMs ?? DEFAULT_RECONCILE_INITIAL_BACKOFF_MS;
    const lookup = options.lookup ?? lookupTransactionByHash;
    const deadline = Date.now() + timeoutMs;

    markDexTradePending(hash);

    while (Date.now() < deadline) {
      try {
        const result = await lookup(hash);

        if (result.malformed) {
          logger.warn(
            { operation: 'reconcileDexTrade', hash, outcome: 'malformed' },
            'Malformed Horizon payload while reconciling DEX trade'
          );
          return transitionDexTradeState(hash, 'FAILED', {
            error: 'Malformed Horizon response for transaction',
          });
        }

        if (result.found) {
          if (result.successful) {
            logger.info(
              { operation: 'reconcileDexTrade', hash, ledger: result.ledger, outcome: 'confirmed' },
              'DEX trade confirmed'
            );
            return transitionDexTradeState(hash, 'CONFIRMED', { ledger: result.ledger });
          }
          logger.warn(
            { operation: 'reconcileDexTrade', hash, outcome: 'failed' },
            'DEX trade transaction failed on-chain'
          );
          return transitionDexTradeState(hash, 'FAILED', {
            error: 'Transaction failed on-chain',
          });
        }
      } catch (error) {
        // Transport errors are retried until the deadline; log without secrets.
        logger.warn(
          {
            operation: 'reconcileDexTrade',
            hash,
            outcome: 'lookup_error',
            error: toErrorContext(error),
          },
          'Horizon lookup failed while reconciling DEX trade'
        );
      }

      const remaining = deadline - Date.now();
      if (remaining <= 0) break;
      await sleep(Math.min(backoffMs, remaining));
      backoffMs = Math.min(backoffMs * 2, maxBackoffMs);
    }

    logger.warn(
      { operation: 'reconcileDexTrade', hash, outcome: 'expired', timeoutMs },
      'DEX trade reconciliation timed out with no matching Horizon response'
    );
    return transitionDexTradeState(hash, 'EXPIRED', {
      error: 'No matching Horizon response before reconciliation timeout',
    });
  })();

  dexTradeLocks.set(hash, run);
  run.finally(() => {
    if (dexTradeLocks.get(hash) === run) {
      dexTradeLocks.delete(hash);
    }
  });
  return run;
}

/**
 * Discover available DEX conversion paths between two assets.
 * Thin wrapper over the DEX module so callers can preview rates before paying.
 */
export async function findConversionPaths(
  sourceAsset: DexAsset,
  destinationAsset: DexAsset,
  amount: string,
  mode: 'strict-send' | 'strict-receive' = 'strict-send'
): Promise<DexPathQuote[]> {
  return discoverPaths(sourceAsset, destinationAsset, amount, mode);
}

/**
 * Execute a DEX path payment that converts `sourceAsset` into `destinationAsset`.
 *
 * The quote is refreshed immediately before submission; if the exchange rate
 * has moved beyond `slippageTolerance` the payment is rejected rather than
 * submitted. The on-chain operation also carries a `destMin`/`sendMax` bound
 * derived from the same tolerance so the ledger itself enforces the limit.
 */
export async function executeDexConversion(
  params: DexConversionParams
): Promise<DexConversionResult> {
  const {
    fromPublicKey,
    toPublicKey,
    sourceAsset,
    destinationAsset,
    sourceAmount,
    slippageTolerance = DEFAULT_SLIPPAGE_TOLERANCE,
    memo,
    timeoutSeconds = 300,
  } = params;

  assertTransactionLimit(parseFloat(sourceAmount));

  const start = Date.now();
  logger.info(
    {
      operation: 'executeDexConversion',
      from: fromPublicKey,
      to: toPublicKey,
      sourceAmount,
      sourceAsset: sourceAsset.code,
      destinationAsset: destinationAsset.code,
      slippageTolerance,
    },
    'Executing DEX conversion'
  );

  try {
    // Re-quote immediately before submission and enforce slippage protection.
    const quote = await quoteConversion(
      sourceAsset,
      destinationAsset,
      sourceAmount,
      'strict-send',
      slippageTolerance
    );

    const server = getHorizonServer();
    const sourceKeypair = Keypair.fromSecret(stellarConfig.stellarSecretKey);
    const account = await withHorizonCall('loadAccount', { publicKey: fromPublicKey }, () =>
      server.loadAccount(fromPublicKey)
    );
    const fee = await withHorizonCall('fetchBaseFee', {}, () => server.fetchBaseFee());
    recordNetworkFee(fee);

    const pathPaymentOp = buildPathPaymentOperation({
      mode: 'strict-send',
      destination: toPublicKey,
      sourceAsset,
      destinationAsset,
      sourceAmount,
      quote,
      slippageTolerance,
    });

    const builder = new TransactionBuilder(account, {
      fee: String(fee),
      networkPassphrase: getNetworkPassphrase(),
    }).addOperation(pathPaymentOp);

    if (memo) {
      builder.addMemo({ type: 'text', value: memo.slice(0, 28) } as any);
    }

    const transaction = builder.setTimeout(timeoutSeconds).build();
    transaction.sign(sourceKeypair);

    if (stellarConfig.dryRun) {
      const hash = 'dry-run-' + transaction.hash().toString('hex');
      const durationMs = Date.now() - start;
      logger.info(
        {
          operation: 'executeDexConversion',
          hash,
          sourceAmount,
          destinationAmount: quote.destinationAmount,
          outcome: 'success',
          dryRun: true,
          durationMs,
        },
        'DEX conversion built (dry run)'
      );
      return {
        hash,
        sourceAmount,
        destinationAmount: quote.destinationAmount,
        minDestinationAmount: quote.minDestinationAmount,
        exchangeRate: quote.exchangeRate,
        dexFee: quote.dexFee,
        dryRun: true,
        durationMs,
      };
    }

    const result = await withHorizonCall(
      'submitTransaction',
      { operation: 'executeDexConversion', sourceAmount },
      () => server.submitTransaction(transaction)
    );

    const durationMs = Date.now() - start;
    recordTransactionSuccess('executeDexConversion', durationMs, result.hash);

    // Track the submitted trade and reconcile it against Horizon so it cannot
    // remain permanently PENDING when no matching response is observed.
    markDexTradePending(result.hash);
    const tradeState = await reconcileDexTrade(result.hash);

    if (tradeState.status !== 'CONFIRMED') {
      const reason = tradeState.error ?? `Trade ended in ${tradeState.status} state`;
      logger.error(
        {
          operation: 'executeDexConversion',
          hash: result.hash,
          status: tradeState.status,
          outcome: 'failure',
          durationMs: Date.now() - start,
        },
        'DEX conversion did not confirm'
      );
      throw new Error(`DEX conversion failed: ${reason}`);
    }

    logger.info(
      {
        operation: 'executeDexConversion',
        hash: result.hash,
        sourceAmount,
        destinationAmount: quote.destinationAmount,
        exchangeRate: quote.exchangeRate,
        dexFee: quote.dexFee,
        outcome: 'success',
        durationMs,
      },
      'DEX conversion submitted'
    );

    return {
      hash: result.hash,
      sourceAmount,
      destinationAmount: quote.destinationAmount,
      minDestinationAmount: quote.minDestinationAmount,
      exchangeRate: quote.exchangeRate,
      dexFee: quote.dexFee,
      dryRun: false,
      durationMs,
    };
  } catch (error) {
    const durationMs = Date.now() - start;
    recordTransactionFailure('executeDexConversion', durationMs);
    logger.error(
      {
        operation: 'executeDexConversion',
        sourceAsset: sourceAsset.code,
        destinationAsset: destinationAsset.code,
        sourceAmount,
        outcome: 'failure',
        durationMs,
        error: toErrorContext(error),
      },
      'Failed to execute DEX conversion'
    );
    throw error;
  }
}

// Wire the batch processor singleton to use processBatchPayments as its executor.
// This is done after the function definition so the reference is valid.
batchProcessor.setExecutor(processBatchPayments);
