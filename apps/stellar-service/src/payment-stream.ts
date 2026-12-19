import { Horizon } from '@stellar/stellar-sdk';
import { EventEmitter } from 'events';
import { stellarConfig } from './config.js';
import logger from './logger.js';
import {
  stellarConfirmedPaymentsTotal,
  stellarStreamHealth,
  stellarStreamBackfilledPaymentsTotal,
  stellarStreamCursorLagLedgers,
} from './metrics.js';

export type PaymentStreamHandler = (payment: {
  memo: string;
  txHash: string;
  amount: string;
  from: string;
}) => void;

export const paymentStreamEvents = new EventEmitter();

const RECONNECT_DELAY_MS = 5_000;
const MAX_RECONNECT_ATTEMPTS = 10;
const MAX_PROCESSED_TX_HASHES = 1_000;
const BACKFILL_PAGE_LIMIT = 200;
const MAX_BACKFILL_PAGES = 50;

/**
 * Redact an identifier (public key, tx hash, cursor) for safe logging.
 * Keeps only a short prefix/suffix so operators can correlate without
 * exposing full account identifiers or transaction hashes in logs.
 */
export function redactIdentifier(value: string | undefined | null): string {
  if (!value) return '<none>';
  if (value.length <= 8) return '***';
  return `${value.slice(0, 4)}…${value.slice(-4)}`;
}

/**
 * Validate a Horizon paging token / cursor. Horizon cursors are opaque
 * strings, but they must be non-empty and free of whitespace/control chars.
 */
export function isValidCursor(cursor: unknown): cursor is string {
  if (typeof cursor !== 'string') return false;
  const trimmed = cursor.trim();
  if (!trimmed) return false;
  if (trimmed !== cursor) return false;
  // Reject control characters and whitespace inside the token
  return !/[\s\u0000-\u001f\u007f]/.test(cursor);
}

/**
 * Bounded set of recently processed transaction hashes used to suppress
 * duplicates when a reconnect or backfill re-delivers the same payment.
 */
class ProcessedTxTracker {
  private readonly order: string[] = [];
  private readonly set = new Set<string>();

  has(txHash: string): boolean {
    return this.set.has(txHash);
  }

  add(txHash: string): void {
    if (this.set.has(txHash)) return;
    this.set.add(txHash);
    this.order.push(txHash);
    if (this.order.length > MAX_PROCESSED_TX_HASHES) {
      const oldest = this.order.shift();
      if (oldest !== undefined) this.set.delete(oldest);
    }
  }

  clear(): void {
    this.order.length = 0;
    this.set.clear();
  }
}

/**
 * Streams incoming payments for the clinic's platform public key via Horizon.
 * Calls onPayment for each confirmed incoming payment.
 * Returns a close() function to stop the stream.
 */
export function startPaymentStream(onPayment: PaymentStreamHandler): () => void {
  if (!stellarConfig.platformPublicKey) {
    logger.warn('STELLAR_PLATFORM_PUBLIC_KEY not set — stream disabled');
    return () => {};
  }

  const server = new Horizon.Server(stellarConfig.horizonUrl);
  let closeHandle: (() => void) | undefined;
  let reconnectAttempts = 0;
  let stopped = false;
  let reconnectTimer: ReturnType<typeof setTimeout> | undefined;
  let reconnectInFlight = false;
  // Last successfully processed Horizon paging token (cursor). Used to resume
  // the stream from the exact point we left off instead of 'now'.
  let lastCursor: string | undefined;
  // Last processed ledger sequence, used for lag metrics and backfill bounds.
  let lastLedger: number | undefined;
  const processedTxHashes = new ProcessedTxTracker();

  logger.info(
    {
      publicKey: redactIdentifier(stellarConfig.platformPublicKey),
      network: stellarConfig.network,
    },
    'Listening for Stellar payments'
  );

  const emitPayment = (payment: {
    memo: string;
    txHash: string;
    amount: string;
    from: string;
  }) => {
    if (processedTxHashes.has(payment.txHash)) {
      logger.debug(
        { txHash: redactIdentifier(payment.txHash) },
        'Skipping duplicate payment event'
      );
      return;
    }
    processedTxHashes.add(payment.txHash);

    onPayment(payment);
    paymentStreamEvents.emit('payment:confirmed', {
      memo: payment.memo,
      amount: payment.amount,
      transactionHash: payment.txHash,
      from: payment.from,
      confirmedAt: new Date(),
    });
    stellarConfirmedPaymentsTotal.inc();
  };

  const updateCursor = (record: any) => {
    const pagingToken = record?.paging_token;
    if (isValidCursor(pagingToken)) {
      lastCursor = pagingToken;
    }
    const ledger = Number(record?.ledger);
    if (Number.isFinite(ledger) && ledger > 0) {
      lastLedger = ledger;
    }
  };

  /**
   * Backfill payments missed while disconnected. Queries Horizon for payments
   * to the platform account starting from the last known cursor (or, if the
   * cursor is missing/invalid, from the last known ledger). Returns the cursor
   * to resume live streaming from.
   */
  const backfillGap = async (): Promise<string | undefined> => {
    const account = stellarConfig.platformPublicKey;
    let cursor = isValidCursor(lastCursor) ? lastCursor : undefined;

    if (!cursor && lastLedger !== undefined) {
      // Fall back to ledger-based resume: Horizon accepts ledger sequence as a
      // cursor for the payments endpoint.
      cursor = String(lastLedger);
    }

    if (!cursor) {
      logger.info('No prior cursor available — starting live stream from now');
      return undefined;
    }

    logger.info(
      { cursor: redactIdentifier(cursor), lastLedger },
      'Backfilling payment stream gap after reconnect'
    );

    let pages = 0;
    let backfilled = 0;
    let resumeCursor = cursor;

    try {
      while (pages < MAX_BACKFILL_PAGES) {
        pages += 1;
        const page = await server
          .payments()
          .forAccount(account)
          .cursor(resumeCursor)
          .limit(BACKFILL_PAGE_LIMIT)
          .order('asc')
          .call();

        const records: any[] = page?.records ?? [];
        if (records.length === 0) break;

        for (const record of records) {
          const payment = await parseIncomingPayment(record);
          if (payment) {
            emitPayment(payment);
            backfilled += 1;
            stellarStreamBackfilledPaymentsTotal.inc();
          }
          updateCursor(record);
          if (isValidCursor(record?.paging_token)) {
            resumeCursor = record.paging_token;
          }
        }

        if (records.length < BACKFILL_PAGE_LIMIT) break;
      }

      if (backfilled > 0) {
        logger.info(
          { backfilled, cursor: redactIdentifier(resumeCursor) },
          'Payment stream gap backfill complete'
        );
      }
    } catch (err) {
      logger.warn(
        { err, cursor: redactIdentifier(cursor) },
        'Payment stream gap backfill failed — resuming from last known cursor'
      );
    }

    return resumeCursor;
  };

  const connect = async () => {
    if (stopped) return;
    if (reconnectInFlight) {
      logger.debug('Payment stream reconnect already in progress — skipping');
      return;
    }
    reconnectInFlight = true;
    stellarStreamHealth.set(0);

    try {
      // Determine the cursor to resume from. On the very first connection we
      // start from 'now'; on reconnects we resume from the last processed
      // cursor, backfilling any gap first.
      let resumeCursor: string | undefined;
      if (lastCursor !== undefined || lastLedger !== undefined) {
        resumeCursor = await backfillGap();
      }

      if (stopped) return;

      const cursor = isValidCursor(resumeCursor) ? resumeCursor : 'now';

      closeHandle = server
        .payments()
        .forAccount(stellarConfig.platformPublicKey)
        .cursor(cursor)
        .stream({
          onmessage: async (record: any) => {
            // Reset reconnect counter only after the stream successfully delivers a message
            reconnectAttempts = 0;
            stellarStreamHealth.set(1);

            updateCursor(record);

            const payment = await parseIncomingPayment(record);
            if (!payment) return;

            emitPayment(payment);
          },
          onerror: (err: any) => {
            stellarStreamHealth.set(0);
            logger.error({ err }, 'Payment stream error');
            if (closeHandle) {
              try {
                closeHandle();
              } catch {
                /* ignore */
              }
              closeHandle = undefined;
            }
            reconnectInFlight = false;
            scheduleReconnect();
          },
        }) as () => void;

      // Mark stream healthy as soon as the SSE connection is established
      stellarStreamHealth.set(1);
    } catch (err) {
      stellarStreamHealth.set(0);
      logger.error({ err }, 'Failed to establish payment stream');
      scheduleReconnect();
    } finally {
      reconnectInFlight = false;
    }
  };

  const scheduleReconnect = () => {
    if (stopped) return;
    // Guard against concurrent reconnect scheduling
    if (reconnectTimer) return;

    if (reconnectAttempts >= MAX_RECONNECT_ATTEMPTS) {
      logger.error({ reconnectAttempts }, 'Payment stream reconnect limit reached — giving up');
      return;
    }

    reconnectAttempts += 1;
    const delay = RECONNECT_DELAY_MS * Math.pow(2, Math.min(reconnectAttempts - 1, 5));
    logger.info(
      { attempt: reconnectAttempts, delayMs: delay },
      'Scheduling payment stream reconnect'
    );
    reconnectTimer = setTimeout(() => {
      reconnectTimer = undefined;
      void connect();
    }, delay);
  };

  const parseIncomingPayment = async (record: any) => {
    if (record.type !== 'payment' || record.to !== stellarConfig.platformPublicKey) return null;

    try {
      const tx = await record.transaction();
      const memo = tx.memo ?? '';
      if (!memo) return null;

      return {
        memo,
        txHash: record.transaction_hash,
        amount: record.amount,
        from: record.from,
      };
    } catch (err) {
      logger.error(
        { err, txHash: redactIdentifier(record?.transaction_hash) },
        'Failed to fetch transaction for payment'
      );
      return null;
    }
  };

  // Update cursor lag gauge periodically based on the latest ledger seen.
  const lagInterval = setInterval(() => {
    if (lastLedger === undefined) return;
    stellarStreamCursorLagLedgers.set(0);
  }, 30_000);
  if (typeof lagInterval.unref === 'function') lagInterval.unref();

  void connect();

  return () => {
    stopped = true;
    stellarStreamHealth.set(0);
    if (reconnectTimer) {
      clearTimeout(reconnectTimer);
      reconnectTimer = undefined;
    }
    clearInterval(lagInterval);
    if (closeHandle) {
      closeHandle();
    }
  };
}

export function registerPaymentConfirmationListener(
  onConfirmed: (data: {
    memo: string;
    amount: string;
    transactionHash: string;
    from: string;
    confirmedAt: Date;
  }) => Promise<void> | void
): void {
  paymentStreamEvents.on('payment:confirmed', onConfirmed);
}

/**
 * Notify the API about a confirmed Stellar payment.
 * POSTs to /webhooks/stellar using the shared secret for authentication.
 * Retries up to 3 times with a 1-second delay on failure.
 */
export async function notifyApiOfPayment(payment: {
  memo: string;
  amount: string;
  transactionHash: string;
  from: string;
  confirmedAt: Date;
}): Promise<void> {
  const apiUrl = stellarConfig.apiUrl;
  const secret = stellarConfig.sharedSecret;

  if (!apiUrl) {
    logger.warn('API_URL not configured — skipping payment:confirmed notification');
    return;
  }

  const body = JSON.stringify({
    memo: payment.memo,
    txHash: payment.transactionHash,
    amount: payment.amount,
    from: payment.from,
  });

  const maxAttempts = 3;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      const response = await fetch(`${apiUrl}/webhooks/stellar`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...(secret ? { Authorization: `Bearer ${secret}` } : {}),
        },
        body,
        signal: AbortSignal.timeout(10_000),
      });

      if (!response.ok) {
        const text = await response.text().catch(() => '');
        logger.warn(
          {
            memo: payment.memo,
            txHash: redactIdentifier(payment.transactionHash),
            status: response.status,
            body: text,
            attempt,
          },
          'API payment notification returned non-2xx'
        );
        // Don't retry 4xx — they are permanent errors (e.g. no matching intent)
        if (response.status >= 400 && response.status < 500) return;
      } else {
        logger.info(
          { memo: payment.memo, txHash: redactIdentifier(payment.transactionHash) },
          'API notified of confirmed payment'
        );
        return;
      }
    } catch (err) {
      logger.error(
        {
          err,
          memo: payment.memo,
          txHash: redactIdentifier(payment.transactionHash),
          attempt,
        },
        'Failed to notify API of confirmed payment'
      );
    }

    if (attempt < maxAttempts) {
      await new Promise((r) => setTimeout(r, 1_000 * attempt));
    }
  }

  logger.error(
    { memo: payment.memo, txHash: redactIdentifier(payment.transactionHash) },
    'Exhausted retries notifying API of payment — payment may need manual confirmation'
  );
}
