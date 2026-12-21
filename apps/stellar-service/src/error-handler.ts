import logger from './logger.js';
import { getRequestId } from './request-context.js';

export interface HorizonError {
  errorCode: string;
  errorMessage: string;
  retryable: boolean;
  suggestedAction: string;
  statusCode: number;
  /**
   * True when the outcome of the request is unknown (e.g. a timeout after the
   * request may have reached the network). Callers must reconcile state
   * before retrying, especially for mutating operations.
   */
  ambiguous?: boolean;
  /** True when the caller must reconcile on-chain state before any retry. */
  reconciliationRequired?: boolean;
}

/**
 * Stable error response shape returned to callers.
 * Every error response includes the requestId for end-to-end tracing.
 */
export interface ErrorResponse {
  error: string;
  code: string;
  message: string;
  requestId: string;
  retryable?: boolean;
}

/**
 * Build a stable error response object, attaching the current request ID.
 */
export function buildErrorResponse(
  code: string,
  message: string,
  options: { error?: string; retryable?: boolean } = {}
): ErrorResponse {
  const response: ErrorResponse = {
    error: options.error ?? code,
    code,
    message,
    requestId: getRequestId(),
  };

  if (options.retryable !== undefined) {
    response.retryable = options.retryable;
  }

  return response;
}

/**
 * Convert a parsed Horizon error into the stable error response shape.
 */
export function toErrorResponse(horizonError: HorizonError): ErrorResponse {
  return buildErrorResponse(horizonError.errorCode, horizonError.errorMessage, {
    retryable: horizonError.retryable,
  });
}

/**
 * Error thrown when a batch is cancelled before submission.
 */
export class BatchCancelledError extends Error {
  readonly code = 'batch_cancelled';
  readonly retryable = false;

  constructor(message: string = 'Batch was cancelled before submission') {
    super(message);
    this.name = 'BatchCancelledError';
  }

  toResponse(): ErrorResponse {
    return buildErrorResponse(this.code, this.message, { retryable: this.retryable });
  }
}

/**
 * Error thrown when retries for a batch transaction are exhausted.
 */
export class BatchRetryExhaustedError extends Error {
  readonly code = 'batch_retry_exhausted';
  readonly retryable = false;
  readonly attempts: number;

  constructor(message: string, attempts: number) {
    super(message);
    this.name = 'BatchRetryExhaustedError';
    this.attempts = attempts;
  }

  toResponse(): ErrorResponse {
    return buildErrorResponse(this.code, this.message, { retryable: this.retryable });
  }
}

/**
 * Error thrown when a batch completes with partial success.
 */
export class BatchPartialFailureError extends Error {
  readonly code = 'batch_partial_failure';
  readonly retryable = false;
  readonly succeeded: string[];
  readonly failed: Array<{ id: string; code: string; message: string }>;

  constructor(
    message: string,
    succeeded: string[],
    failed: Array<{ id: string; code: string; message: string }>
  ) {
    super(message);
    this.name = 'BatchPartialFailureError';
    this.succeeded = succeeded;
    this.failed = failed;
  }

  toResponse(): ErrorResponse & {
    succeeded: string[];
    failed: Array<{ id: string; code: string; message: string }>;
  } {
    return {
      ...buildErrorResponse(this.code, this.message, { retryable: this.retryable }),
      succeeded: this.succeeded,
      failed: this.failed,
    };
  }
}

export interface CircuitBreakerState {
  status: 'closed' | 'open' | 'half-open';
  failureCount: number;
  lastFailureTime: number;
  successCount: number;
}

const CIRCUIT_BREAKER_THRESHOLD = 5;
const CIRCUIT_BREAKER_TIMEOUT = 30000; // 30 seconds
const CIRCUIT_BREAKER_WINDOW = 60000; // 60 seconds

let circuitBreakerState: CircuitBreakerState = {
  status: 'closed',
  failureCount: 0,
  lastFailureTime: 0,
  successCount: 0,
};

/**
 * Parse Horizon error response and return structured error info
 */
export function parseHorizonError(error: any): HorizonError {
  const status = error.response?.status;
  const data = error.response?.data;

  // Handle specific Horizon error codes
  if (data?.extras?.result_codes) {
    const resultCodes = data.extras.result_codes;

    // Transaction failed
    if (resultCodes.transaction === 'tx_failed') {
      return {
        errorCode: 'transaction_failed',
        errorMessage: 'Transaction failed on Horizon',
        retryable: false,
        suggestedAction: 'Check transaction details and try again',
        statusCode: 400,
      };
    }

    // Insufficient balance
    if (resultCodes.operations?.includes('op_underfunded')) {
      return {
        errorCode: 'insufficient_balance',
        errorMessage: 'Account has insufficient balance',
        retryable: false,
        suggestedAction: 'Add funds to account',
        statusCode: 402,
      };
    }

    // Bad sequence number
    if (resultCodes.transaction === 'tx_bad_seq') {
      return {
        errorCode: 'bad_sequence',
        errorMessage: 'Account sequence number is invalid',
        retryable: true,
        suggestedAction: 'Retry with fresh account sequence',
        statusCode: 400,
      };
    }
  }

  // Handle HTTP status codes
  if (status === 429) {
    return {
      errorCode: 'rate_limit',
      errorMessage: 'Horizon rate limit exceeded',
      retryable: true,
      suggestedAction: 'Retry after delay',
      statusCode: 429,
    };
  }

  if (status === 503 || status === 504) {
    return {
      errorCode: 'horizon_unavailable',
      errorMessage: 'Horizon service temporarily unavailable',
      retryable: true,
      suggestedAction: 'Retry after delay',
      statusCode: 503,
    };
  }

  if (status === 400 && data?.title === 'Bad Request') {
    return {
      errorCode: 'bad_request',
      errorMessage: data?.detail || 'Bad request to Horizon',
      retryable: false,
      suggestedAction: 'Check request parameters',
      statusCode: 400,
    };
  }

  // Network timeout
  if (error.code === 'ECONNABORTED' || error.code === 'ETIMEDOUT') {
    return {
      errorCode: 'timeout',
      errorMessage: 'Request timeout',
      retryable: true,
      suggestedAction: 'Retry with higher fee',
      statusCode: 504,
      ambiguous: true,
    };
  }

  // Default error
  return {
    errorCode: 'unknown_error',
    errorMessage: error.message || 'Unknown error',
    retryable: false,
    suggestedAction: 'Check logs for details',
    statusCode: 500,
  };
}

export interface RetryOptions {
  /**
   * Marks the wrapped operation as mutating (e.g. a Soroban contract call
   * that changes state). Mutating operations are never retried automatically
   * after an ambiguous timeout response unless `allowIdempotentRetry` is set.
   */
  mutating?: boolean;
  /**
   * Explicit opt-in allowing retries of a mutating operation after an
   * ambiguous timeout. Only set this when the caller has reconciled state or
   * the operation is guaranteed idempotent.
   */
  allowIdempotentRetry?: boolean;
}

/**
 * Error thrown when a mutating operation times out and automatic retry is
 * suppressed because the outcome is ambiguous.
 */
export class AmbiguousTimeoutError extends Error {
  readonly code = 'ambiguous_timeout';
  readonly retryable = false;
  readonly reconciliationRequired = true;
  readonly ambiguous = true;
  readonly cause: unknown;

  constructor(message: string, cause?: unknown) {
    super(message);
    this.name = 'AmbiguousTimeoutError';
    this.cause = cause;
  }

  toResponse(): ErrorResponse {
    return buildErrorResponse(this.code, this.message, { retryable: this.retryable });
  }
}

/**
 * Retry logic with exponential backoff.
 *
 * Timeout responses are ambiguous: the request may have been applied even
 * though no response was received. For mutating operations, automatic retries
 * are suppressed unless the caller explicitly opts in via
 * `options.allowIdempotentRetry`.
 */
export async function retryWithBackoff<T>(
  fn: () => Promise<T>,
  maxRetries: number = 3,
  baseDelayMs: number = 1000,
  options: RetryOptions = {}
): Promise<T> {
  let lastError: any;

  for (let attempt = 0; attempt < maxRetries; attempt++) {
    try {
      return await fn();
    } catch (error: any) {
      lastError = error;
      const horizonError = parseHorizonError(error);

      if (!horizonError.retryable || attempt === maxRetries - 1) {
        throw error;
      }

      if (
        horizonError.ambiguous &&
        options.mutating &&
        !options.allowIdempotentRetry
      ) {
        logger.warn(
          {
            requestId: getRequestId(),
            attempt: attempt + 1,
            maxRetries,
            errorCode: horizonError.errorCode,
            ambiguous: true,
            reconciliationRequired: true,
          },
          'Suppressing automatic retry of mutating operation after ambiguous timeout'
        );
        throw new AmbiguousTimeoutError(
          'Mutating operation timed out with an ambiguous outcome; reconcile state before retrying',
          error
        );
      }

      const delayMs = baseDelayMs * Math.pow(2, attempt);
      logger.warn(
        {
          requestId: getRequestId(),
          attempt: attempt + 1,
          maxRetries,
          delayMs,
          errorCode: horizonError.errorCode,
        },
        'Retrying after backoff'
      );

      await new Promise((resolve) => setTimeout(resolve, delayMs));
    }
  }

  throw lastError;
}

/**
 * Check and update circuit breaker state
 */
export function checkCircuitBreaker(): boolean {
  const now = Date.now();
  const timeSinceLastFailure = now - circuitBreakerState.lastFailureTime;

  // Reset if outside window
  if (timeSinceLastFailure > CIRCUIT_BREAKER_WINDOW) {
    circuitBreakerState = {
      status: 'closed',
      failureCount: 0,
      lastFailureTime: 0,
      successCount: 0,
    };
  }

  // Check if circuit should open
  if (circuitBreakerState.failureCount >= CIRCUIT_BREAKER_THRESHOLD) {
    if (circuitBreakerState.status === 'closed') {
      circuitBreakerState.status = 'open';
      logger.error(
        { requestId: getRequestId() },
        'Circuit breaker opened after 5 consecutive failures'
      );
    }

    // Try half-open after timeout
    if (circuitBreakerState.status === 'open' && timeSinceLastFailure > CIRCUIT_BREAKER_TIMEOUT) {
      circuitBreakerState.status = 'half-open';
      logger.info({ requestId: getRequestId() }, 'Circuit breaker half-open, testing recovery');
    }
  }

  return circuitBreakerState.status !== 'open';
}

/**
 * Record success in circuit breaker
 */
export function recordSuccess(): void {
  if (circuitBreakerState.status === 'half-open') {
    circuitBreakerState.status = 'closed';
    circuitBreakerState.failureCount = 0;
    circuitBreakerState.successCount = 0;
    logger.info({ requestId: getRequestId() }, 'Circuit breaker closed, service recovered');
  }
}

/**
 * Record failure in circuit breaker
 */
export function recordFailure(): void {
  circuitBreakerState.failureCount++;
  circuitBreakerState.lastFailureTime = Date.now();
}

/**
 * Get circuit breaker state
 */
export function getCircuitBreakerState(): CircuitBreakerState {
  return { ...circuitBreakerState };
}
