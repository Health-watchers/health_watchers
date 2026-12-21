import * as StellarSdk from '@stellar/stellar-sdk';
import logger from '../logger.js';
import { withHorizonCall } from '../stellar.js';
import {
  invokeContract,
  SorobanInvokeResult,
  SorobanSimulationError,
} from '../soroban/client.js';

export {
  startEscrowEventPoller,
  stopEscrowEventPoller,
  type EscrowEventPollerOptions,
  type EscrowEventPollerHandle,
  type EscrowPaymentStateUpdate,
} from './escrow-events.js';

export {
  compareEscrowEventOrder,
  isStaleEscrowEvent,
  isDuplicateEscrowEvent,
  validateEscrowEventPayload,
  type EscrowEventOrderKey,
  type EscrowEventPayload,
} from './escrow-event-ordering.js';

export interface EscrowParams {
  sourceAccount: StellarSdk.Account;
  amount: string;
  asset: StellarSdk.Asset;
  claimantPublicKey: string;
  refundPublicKey: string;
  claimableAfter: Date;
  claimableUntil: Date;
  networkPassphrase: string;
  baseFee: string;
}

export interface EscrowClaimParams {
  claimerAccount: StellarSdk.Account;
  balanceId: string;
  networkPassphrase: string;
  baseFee: string;
}

export interface EscrowRefundParams {
  refunderAccount: StellarSdk.Account;
  balanceId: string;
  networkPassphrase: string;
  baseFee: string;
}

export interface ClaimableBalanceRecord {
  id: string;
  amount: string;
  asset: string;
  claimants: any[];
  lastModifiedLedger: number;
  lastModifiedTime: string;
}

export interface SorobanEscrowParams {
  /** Soroban RPC server used for simulation and submission */
  server: StellarSdk.rpc.Server;
  /** Horizon server used to load the source account sequence number */
  horizonServer: StellarSdk.Horizon.Server;
  /** Public key of the account invoking the contract */
  sourcePublicKey: string;
  /** Secret key used to sign the assembled transaction */
  signerSecret: string;
  /** Deployed escrow contract id (C...) */
  contractId: string;
  /** Amount in stroops (i128) */
  amount: string;
  /** Asset contract address (C...) or 'native' for the native asset SAC */
  asset: string;
  /** Public key of the beneficiary that can release funds */
  claimantPublicKey: string;
  /** Public key of the account that can refund funds */
  refundPublicKey: string;
  /** Unix timestamp (seconds) after which the claimant can release */
  claimableAfter: number;
  /** Unix timestamp (seconds) after which the refunder can refund */
  claimableUntil: number;
  networkPassphrase: string;
  baseFee: string;
}

export interface SorobanEscrowActionResult {
  transactionHash: string;
  status: string;
  ledger?: number;
  returnValue?: unknown;
}

/**
 * Error raised when a Soroban submission ends in an ambiguous state (for
 * example a timeout response) and reconciliation could not determine whether
 * the mutating operation was applied on-chain.
 */
export class SorobanInvocationTimeoutError extends Error {
  readonly transactionHash?: string;
  readonly operation: string;
  readonly contractId: string;

  constructor(
    message: string,
    context: { operation: string; contractId: string; transactionHash?: string }
  ) {
    super(message);
    this.name = 'SorobanInvocationTimeoutError';
    this.operation = context.operation;
    this.contractId = context.contractId;
    this.transactionHash = context.transactionHash;
  }
}

interface InFlightInvocation {
  key: string;
  promise: Promise<SorobanEscrowActionResult>;
}

/**
 * In-flight deduplication registry. Concurrent callers that submit the exact
 * same mutating operation (same contract, method and normalized arguments)
 * share a single submission instead of racing each other on-chain.
 */
const inFlightInvocations = new Map<string, InFlightInvocation>();

/**
 * Normalize a ScVal argument into a deterministic string so that logically
 * identical invocations produce the same idempotency key.
 */
function normalizeScVal(value: StellarSdk.xdr.ScVal): string {
  try {
    return value.toXDR('base64');
  } catch {
    return String(value);
  }
}

/**
 * Build a deterministic idempotency key for a mutating Soroban invocation.
 * The key covers the contract, method and every normalized argument (source,
 * claimant/refunder, amount, asset, timestamps, escrowId, ...).
 */
export function buildSorobanIdempotencyKey(
  contractId: string,
  method: string,
  args: StellarSdk.xdr.ScVal[]
): string {
  const normalizedArgs = args.map(normalizeScVal).join('|');
  return `${contractId}::${method}::${normalizedArgs}`;
}

function isTimeoutLikeError(error: unknown): boolean {
  if (!error || typeof error !== 'object') {
    return false;
  }
  const err = error as { name?: string; message?: string; code?: string | number; status?: number };
  const message = (err.message ?? '').toLowerCase();
  const code = String(err.code ?? '').toLowerCase();
  const name = (err.name ?? '').toLowerCase();
  return (
    name.includes('timeout') ||
    code.includes('timeout') ||
    code === 'etimedout' ||
    code === 'econnaborted' ||
    err.status === 408 ||
    err.status === 504 ||
    message.includes('timeout') ||
    message.includes('timed out') ||
    message.includes('deadline exceeded')
  );
}

/**
 * Reconcile an ambiguous submission outcome by querying the transaction status
 * on the Soroban RPC server. Returns the confirmed result when the transaction
 * was applied, or `null` when it is definitively absent / not applied.
 */
async function reconcileSorobanTransaction(
  server: StellarSdk.SorobanRpc.Server,
  transactionHash: string | undefined,
  operation: string,
  contractId: string
): Promise<SorobanEscrowActionResult | null> {
  if (!transactionHash) {
    return null;
  }

  try {
    const response = await server.getTransaction(transactionHash);
    const status = String((response as { status?: unknown }).status ?? '').toUpperCase();

    if (status === 'SUCCESS') {
      const ledger = (response as { ledger?: number }).ledger;
      logger.info(
        { operation, contractId, transactionHash, status: 'SUCCESS', ledger },
        'Reconciled Soroban invocation after ambiguous response'
      );
      return {
        transactionHash,
        status: 'SUCCESS',
        ledger,
        returnValue: (response as { returnValue?: unknown }).returnValue,
      };
    }

    if (status === 'FAILED') {
      logger.warn(
        { operation, contractId, transactionHash, status: 'FAILED' },
        'Soroban invocation was applied but failed on-chain; not retrying'
      );
      return {
        transactionHash,
        status: 'FAILED',
        ledger: (response as { ledger?: number }).ledger,
      };
    }

    // NOT_FOUND or still pending: outcome is not yet known.
    return null;
  } catch (error) {
    logger.warn(
      { operation, contractId, transactionHash, error },
      'Failed to reconcile Soroban invocation status'
    );
    return null;
  }
}

/**
 * Build, simulate, assemble, sign and submit a Soroban contract invocation.
 * Simulation failures are surfaced (thrown) without submitting the transaction.
 *
 * Mutating invocations are deduplicated by contract, method and normalized
 * arguments. When a submission ends in an ambiguous timeout response the
 * transaction status is reconciled before surfacing an error, so the same
 * mutating operation is never blindly resubmitted.
 */
async function submitSorobanInvocation(
  server: StellarSdk.rpc.Server,
  horizonServer: StellarSdk.Horizon.Server,
  sourcePublicKey: string,
  signerSecret: string,
  contractId: string,
  method: string,
  args: StellarSdk.xdr.ScVal[],
  networkPassphrase: string,
  baseFee: string
): Promise<SorobanEscrowActionResult> {
  const operation = `soroban:${method}`;
  const idempotencyKey = buildSorobanIdempotencyKey(contractId, method, args);

  const existing = inFlightInvocations.get(idempotencyKey);
  if (existing) {
    logger.debug(
      { operation, contractId },
      'Coalescing duplicate in-flight Soroban invocation'
    );
    return existing.promise;
  }

  const run = (async (): Promise<SorobanEscrowActionResult> => {
    const sourceAccount = await withHorizonCall(
      'loadAccount',
      { sourcePublicKey, operation },
      () => horizonServer.loadAccount(sourcePublicKey)
    );

    let result: SorobanInvokeResult;
    try {
      result = await invokeContract({
        server,
        sourceAccount,
        contractId,
        method,
        args,
        networkPassphrase,
        baseFee,
        signerSecret,
      });
    } catch (error) {
      if (error instanceof SorobanSimulationError) {
        logger.error(
          {
            operation,
            contractId,
            error: error.message,
            details: error.details,
          },
          'Soroban simulation failed; transaction not submitted'
        );
        throw error;
      }

      if (isTimeoutLikeError(error)) {
        const timeoutError = error as { transactionHash?: string };
        const reconciled = await reconcileSorobanTransaction(
          server,
          timeoutError.transactionHash,
          operation,
          contractId
        );
        if (reconciled) {
          return reconciled;
        }
        logger.error(
          { operation, contractId, transactionHash: timeoutError.transactionHash },
          'Soroban invocation timed out and could not be reconciled; not retrying'
        );
        throw new SorobanInvocationTimeoutError(
          'Soroban invocation timed out and its outcome could not be reconciled',
          { operation, contractId, transactionHash: timeoutError.transactionHash }
        );
      }

      logger.error({ operation, contractId, error }, 'Soroban invocation failed');
      throw error;
    }

    logger.info(
      {
        operation,
        contractId,
        transactionHash: result.transactionHash,
        status: result.status,
        ledger: result.ledger,
      },
      'Soroban invocation submitted'
    );

    return {
      transactionHash: result.transactionHash,
      status: result.status,
      ledger: result.ledger,
      returnValue: result.returnValue,
    };
  })();

  inFlightInvocations.set(idempotencyKey, { key: idempotencyKey, promise: run });
  try {
    return await run;
  } finally {
    inFlightInvocations.delete(idempotencyKey);
  }
}

/**
 * Deposit funds into the Soroban escrow contract.
 * Returns the submitted transaction hash.
 */
export async function depositSorobanEscrow(
  params: SorobanEscrowParams
): Promise<SorobanEscrowActionResult> {
  const {
    server,
    horizonServer,
    sourcePublicKey,
    signerSecret,
    contractId,
    amount,
    asset,
    claimantPublicKey,
    refundPublicKey,
    claimableAfter,
    claimableUntil,
    networkPassphrase,
    baseFee,
  } = params;

  logger.debug(
    { operation: 'depositSorobanEscrow', contractId, amount, claimantPublicKey, refundPublicKey },
    'Invoking Soroban escrow deposit'
  );

  // Validate inputs before any network call so malformed values never reach
  // simulation or submission.
  if (!/^-?\d+$/.test(amount)) {
    throw new Error('Invalid escrow amount: expected an integer string');
  }
  if (!Number.isInteger(claimableAfter) || !Number.isInteger(claimableUntil)) {
    throw new Error('Invalid escrow timestamps: expected integer seconds');
  }
  if (claimableUntil <= claimableAfter) {
    throw new Error('Invalid escrow timestamps: claimableUntil must be after claimableAfter');
  }

  const args = [
    StellarSdk.Address.fromString(sourcePublicKey).toScVal(),
    StellarSdk.Address.fromString(claimantPublicKey).toScVal(),
    StellarSdk.Address.fromString(refundPublicKey).toScVal(),
    StellarSdk.nativeToScVal(BigInt(amount), { type: 'i128' }),
    StellarSdk.Address.fromString(asset).toScVal(),
    StellarSdk.nativeToScVal(BigInt(claimableAfter), { type: 'u64' }),
    StellarSdk.nativeToScVal(BigInt(claimableUntil), { type: 'u64' }),
  ];

  return submitSorobanInvocation(
    server,
    horizonServer,
    sourcePublicKey,
    signerSecret,
    contractId,
    'deposit',
    args,
    networkPassphrase,
    baseFee
  );
}

/**
 * Release escrowed funds to the claimant via the Soroban escrow contract.
 */
export async function releaseSorobanEscrow(params: {
  server: StellarSdk.rpc.Server;
  horizonServer: StellarSdk.Horizon.Server;
  sourcePublicKey: string;
  signerSecret: string;
  contractId: string;
  escrowId: string;
  networkPassphrase: string;
  baseFee: string;
}): Promise<SorobanEscrowActionResult> {
  const {
    server,
    horizonServer,
    sourcePublicKey,
    signerSecret,
    contractId,
    escrowId,
    networkPassphrase,
    baseFee,
  } = params;

  logger.debug(
    { operation: 'releaseSorobanEscrow', contractId, escrowId },
    'Invoking Soroban escrow release'
  );

  if (!/^\d+$/.test(escrowId)) {
    throw new Error('Invalid escrowId: expected an unsigned integer string');
  }

  const args = [
    StellarSdk.Address.fromString(sourcePublicKey).toScVal(),
    StellarSdk.nativeToScVal(BigInt(escrowId), { type: 'u64' }),
  ];

  return submitSorobanInvocation(
    server,
    horizonServer,
    sourcePublicKey,
    signerSecret,
    contractId,
    'release',
    args,
    networkPassphrase,
    baseFee
  );
}

/**
 * Refund escrowed funds to the depositor via the Soroban escrow contract.
 */
export async function refundSorobanEscrow(params: {
  server: StellarSdk.rpc.Server;
  horizonServer: StellarSdk.Horizon.Server;
  sourcePublicKey: string;
  signerSecret: string;
  contractId: string;
  escrowId: string;
  networkPassphrase: string;
  baseFee: string;
}): Promise<SorobanEscrowActionResult> {
  const {
    server,
    horizonServer,
    sourcePublicKey,
    signerSecret,
    contractId,
    escrowId,
    networkPassphrase,
    baseFee,
  } = params;

  logger.debug(
    { operation: 'refundSorobanEscrow', contractId, escrowId },
    'Invoking Soroban escrow refund'
  );

  if (!/^\d+$/.test(escrowId)) {
    throw new Error('Invalid escrowId: expected an unsigned integer string');
  }

  const args = [
    StellarSdk.Address.fromString(sourcePublicKey).toScVal(),
    StellarSdk.nativeToScVal(BigInt(escrowId), { type: 'u64' }),
  ];

  return submitSorobanInvocation(
    server,
    horizonServer,
    sourcePublicKey,
    signerSecret,
    contractId,
    'refund',
    args,
    networkPassphrase,
    baseFee
  );
}

/**
 * Create an escrow with time-based claimable balance
 * Allows refunding if the balance is not claimed by claimableUntil
 */
export function createEscrow(params: EscrowParams): StellarSdk.Transaction {
  const {
    sourceAccount,
    amount,
    asset,
    claimantPublicKey,
    refundPublicKey,
    claimableAfter,
    claimableUntil,
    networkPassphrase,
    baseFee,
  } = params;

  logger.debug(
    {
      operation: 'createEscrow',
      amount,
      claimant: claimantPublicKey,
      refund: refundPublicKey,
      claimableAfter: claimableAfter.toISOString(),
      claimableUntil: claimableUntil.toISOString(),
    },
    'Creating escrow'
  );

  // Create predicate: claimable after claimableAfter AND before claimableUntil
  // After that time, the refunder can reclaim
  const claimantPredicate = StellarSdk.Claimant.predicateAnd(
    StellarSdk.Claimant.predicateNot(
      StellarSdk.Claimant.predicateBeforeAbsoluteTime(
        Math.floor(claimableAfter.getTime() / 1000).toString()
      )
    ),
    StellarSdk.Claimant.predicateBeforeAbsoluteTime(
      Math.floor(claimableUntil.getTime() / 1000).toString()
    )
  );

  // Refunder can claim anytime after claimableUntil
  const refunderPredicate = StellarSdk.Claimant.predicateBeforeAbsoluteTime(
    Math.floor(new Date(Date.now() + 1000 * 60 * 60 * 24 * 365 * 100).getTime() / 1000).toString() // Far future
  );

  const claimants = [
    new StellarSdk.Claimant(claimantPublicKey, claimantPredicate),
    new StellarSdk.Claimant(refundPublicKey, refunderPredicate),
  ];

  const transaction = new StellarSdk.TransactionBuilder(sourceAccount, {
    fee: baseFee,
    networkPassphrase,
  })
    .addOperation(
      StellarSdk.Operation.createClaimableBalance({
        asset,
        amount,
        claimants,
      })
    )
    .setTimeout(30)
    .build();

  logger.debug({ operation: 'createEscrow', balanceId: 'pending' }, 'Escrow transaction built');

  return transaction;
}

/**
 * Claim a claimable balance (escrow)
 */
export function claimEscrow(params: EscrowClaimParams): StellarSdk.Transaction {
  const { claimerAccount, balanceId, networkPassphrase, baseFee } = params;

  logger.debug(
    { operation: 'claimEscrow', balanceId, claimerAccount: claimerAccount.accountId() },
    'Building claim escrow transaction'
  );

  const transaction = new StellarSdk.TransactionBuilder(claimerAccount, {
    fee: baseFee,
    networkPassphrase,
  })
    .addOperation(
      StellarSdk.Operation.claimClaimableBalance({
        balanceId,
      })
    )
    .setTimeout(30)
    .build();

  return transaction;
}

/**
 * Refund an escrow (by refunder)
 */
export function refundEscrow(params: EscrowRefundParams): StellarSdk.Transaction {
  const { refunderAccount, balanceId, networkPassphrase, baseFee } = params;

  logger.debug(
    { operation: 'refundEscrow', balanceId, refundAccount: refunderAccount.accountId() },
    'Building refund escrow transaction'
  );

  const transaction = new StellarSdk.TransactionBuilder(refunderAccount, {
    fee: baseFee,
    networkPassphrase,
  })
    .addOperation(
      StellarSdk.Operation.claimClaimableBalance({
        balanceId,
      })
    )
    .setTimeout(30)
    .build();

  return transaction;
}

/**
 * Get all claimable balances for a public key
 */
export async function getClaimableBalances(
  server: StellarSdk.Horizon.Server,
  publicKey: string
): Promise<ClaimableBalanceRecord[]> {
  try {
    const response = await withHorizonCall(
      'claimableBalances',
      { publicKey, operation: 'getClaimableBalances' },
      () => server.claimableBalances().claimant(publicKey).limit(200).call()
    );

    return response.records.map((record: any) => ({
      id: record.id,
      amount: record.amount,
      asset: record.asset,
      claimants: record.claimants,
      lastModifiedLedger: record.last_modified_ledger,
      lastModifiedTime: record.last_modified_time || record.created_at || new Date().toISOString(),
    }));
  } catch (error) {
    logger.error(
      { operation: 'getClaimableBalances', publicKey, error },
      'Failed to get claimable balances'
    );
    throw error;
  }
}

/**
 * Get claimable balance by ID
 */
export async function getClaimableBalanceById(
  server: StellarSdk.Horizon.Server,
  balanceId: string
): Promise<ClaimableBalanceRecord | null> {
  try {
    const response = await withHorizonCall(
      'claimableBalance',
      { balanceId, operation: 'getClaimableBalanceById' },
      () => server.claimableBalances().claimableBalance(balanceId).call()
    );

    return {
      id: response.id,
      amount: response.amount,
      asset: response.asset,
      claimants: response.claimants,
      lastModifiedLedger: response.last_modified_ledger,
      lastModifiedTime:
        (response as any).last_modified_time ||
        (response as any).created_at ||
        new Date().toISOString(),
    };
  } catch (error: any) {
    if (error.response?.status === 404) {
      logger.debug({ balanceId }, 'Claimable balance not found');
      return null;
    }
    logger.error(
      { operation: 'getClaimableBalanceById', balanceId, error },
      'Failed to get claimable balance'
    );
    throw error;
  }
}

/**
 * Check if a claimable balance is still claimable by a given account
 */
export function isBalanceClaimable(
  balance: ClaimableBalanceRecord,
  claimantPublicKey: string
): boolean {
  const claimant = balance.claimants.find((c: any) => c.destination === claimantPublicKey);
  return !!claimant;
}

/**
 * Get claimable balance by refunder (refund perspective)
 */
export async function getRefundableBalances(
  server: StellarSdk.Horizon.Server,
  refunderPublicKey: string
): Promise<ClaimableBalanceRecord[]> {
  try {
    const response = await withHorizonCall(
      'claimableBalances',
      { refunderPublicKey, operation: 'getRefundableBalances' },
      () => server.claimableBalances().claimant(refunderPublicKey).limit(200).call()
    );

    return response.records.map((record: any) => ({
      id: record.id,
      amount: record.amount,
      asset: record.asset,
      claimants: record.claimants,
      lastModifiedLedger: record.last_modified_ledger,
      lastModifiedTime: record.last_modified_time || record.created_at || new Date().toISOString(),
    }));
  } catch (error) {
    logger.error(
      { operation: 'getRefundableBalances', refunderPublicKey, error },
      'Failed to get refundable balances'
    );
    throw error;
  }
}
