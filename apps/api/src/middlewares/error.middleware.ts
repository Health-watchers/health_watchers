import { Request, Response, NextFunction } from 'express';
import { Error as MongooseError } from 'mongoose';
import { JsonWebTokenError, TokenExpiredError } from 'jsonwebtoken';
import { ZodError } from 'zod';
import * as Sentry from '@sentry/node';
import logger from '../utils/logger';
import { AppError, ErrorSeverity } from '../utils/app-error';
import { ApiErrorCode } from '@health-watchers/types';
import { sendApiError } from '../utils/api-response';
import { errorAnalytics, ErrorCategory } from '../utils/error-analytics';
import { GENERIC_CORS_DENIED_MESSAGE, isCorsError } from './cors.middleware';

const GENERIC_INTERNAL_MESSAGE =
  'An unexpected error occurred. Our team has been notified. Please try again or contact support if the problem persists.';

const REDACTED = '[REDACTED]';

// Keys whose values may contain PHI, credentials or other sensitive data.
const SENSITIVE_KEY_PATTERN =
  /(password|passwd|secret|token|authorization|cookie|api[-_]?key|ssn|social[-_]?security|dob|date[-_]?of[-_]?birth|phone|email|address|name|diagnosis|medication|prescription|notes?|patient|phi|mrn|insurance)/i;

/**
 * Recursively redact sensitive values from an object before it is logged.
 * Guards against circular references and caps recursion depth.
 */
function redact(value: unknown, depth = 0, seen = new WeakSet<object>()): unknown {
  if (value === null || value === undefined) return value;
  if (depth > 6) return '[Truncated]';
  if (typeof value === 'string') return value;
  if (typeof value !== 'object') return value;

  const obj = value as object;
  if (seen.has(obj)) return '[Circular]';
  seen.add(obj);

  if (Array.isArray(value)) {
    return value.map((item) => redact(item, depth + 1, seen));
  }

  const result: Record<string, unknown> = {};
  for (const [key, val] of Object.entries(value as Record<string, unknown>)) {
    result[key] = SENSITIVE_KEY_PATTERN.test(key) ? REDACTED : redact(val, depth + 1, seen);
  }
  return result;
}

/**
 * Build a safe, loggable representation of an unknown error.
 */
function serializeError(err: unknown): Record<string, unknown> {
  if (err instanceof Error) {
    return redact({
      name: err.name,
      message: err.message,
      stack: err.stack,
      ...(Object.keys(err).length ? { props: { ...err } } : {}),
    }) as Record<string, unknown>;
  }
  return redact({ value: err }) as Record<string, unknown>;
}

interface MongoServerError extends Error {
  code?: number;
  codeName?: string;
  keyValue?: Record<string, unknown>;
}

// MongoDB replica-set failover / transient topology error codes and names.
const TRANSIENT_MONGO_CODES = new Set<number>([
  6, // HostUnreachable
  7, // HostNotFound
  89, // NetworkTimeout
  91, // ShutdownInProgress
  189, // PrimarySteppedDown
  262, // ExceededTimeLimit
  9001, // SocketException
  10107, // NotWritablePrimary
  11600, // InterruptedAtShutdown
  11602, // InterruptedDueToReplStateChange
  13435, // NotPrimaryNoSecondaryOk
  13436, // NotPrimaryOrSecondary
]);

const TRANSIENT_MONGO_NAMES = new Set<string>([
  'MongoNetworkError',
  'MongoNetworkTimeoutError',
  'MongoServerSelectionError',
  'MongoNotConnectedError',
  'MongoTopologyClosedError',
  'MongoPoolClearedError',
  'NotWritablePrimary',
  'NotPrimaryNoSecondaryOk',
  'NotPrimaryOrSecondary',
  'PrimarySteppedDown',
  'InterruptedDueToReplStateChange',
  'InterruptedAtShutdown',
  'ShutdownInProgress',
  'HostUnreachable',
  'HostNotFound',
  'NetworkTimeout',
  'SocketException',
]);

const TRANSIENT_MONGO_MESSAGE_PATTERN =
  /(not\s*writable\s*primary|not\s*master|primary\s*stepped\s*down|interrupted\s*due\s*to\s*repl\s*state\s*change|server\s*selection\s*timed\s*out|topology\s*was\s*destroyed|connection\s*pool\s*cleared|socket\s*exception|network\s*timeout)/i;

const RETRY_AFTER_SECONDS = 5;

const TRANSIENT_DB_MESSAGE =
  'The database is temporarily unavailable. Please retry your request shortly.';

/**
 * Detect transient MongoDB replica-set failover / topology errors that should be
 * surfaced as a retryable 503 rather than a 500.
 */
export function isTransientMongoError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;

  const candidate = err as MongoServerError & { errorLabels?: unknown };

  if (typeof candidate.code === 'number' && TRANSIENT_MONGO_CODES.has(candidate.code)) {
    return true;
  }

  if (typeof candidate.codeName === 'string' && TRANSIENT_MONGO_NAMES.has(candidate.codeName)) {
    return true;
  }

  if (typeof candidate.name === 'string' && TRANSIENT_MONGO_NAMES.has(candidate.name)) {
    return true;
  }

  if (
    Array.isArray(candidate.errorLabels) &&
    candidate.errorLabels.some(
      (label) => label === 'RetryableWriteError' || label === 'TransientTransactionError'
    )
  ) {
    return true;
  }

  if (typeof candidate.message === 'string' && TRANSIENT_MONGO_MESSAGE_PATTERN.test(candidate.message)) {
    return true;
  }

  return false;
}

export interface ErrorMetrics {
  total: number;
  bySeverity: Record<ErrorSeverity, number>;
  byCategory: Record<string, number>;
}

const errorMetrics: ErrorMetrics = {
  total: 0,
  bySeverity: { low: 0, medium: 0, high: 0, critical: 0 },
  byCategory: {},
};

function requestContext(req: Request) {
  return {
    requestId: req.requestId,
    method: req.method,
    path: req.path,
    userId: req.user?.userId,
    clinicId: req.user?.clinicId,
  };
}

function logBySeverity(severity: ErrorSeverity, meta: object, err: unknown, message: string): void {
  switch (severity) {
    case 'critical':
    case 'high':
      logger.error({ ...meta, err }, message);
      break;
    case 'medium':
      logger.warn({ ...meta, err }, message);
      break;
    default:
      logger.info({ ...meta }, message);
  }
}

function trackError(severity: ErrorSeverity, category: string): void {
  errorMetrics.total += 1;
  errorMetrics.bySeverity[severity] += 1;
  errorMetrics.byCategory[category] = (errorMetrics.byCategory[category] ?? 0) + 1;
}

export function getErrorMetrics(): ErrorMetrics {
  return {
    total: errorMetrics.total,
    bySeverity: { ...errorMetrics.bySeverity },
    byCategory: { ...errorMetrics.byCategory },
  };
}

export function errorHandler(err: unknown, req: Request, res: Response, _next: NextFunction): void {
  const ctx = requestContext(req);

  // CORS rejections → 403 without exposing allow-list logic or inflating 5xx metrics
  if (isCorsError(err)) {
    trackError('medium', 'authorization');
    errorAnalytics.recordError(
      'CORS_NOT_ALLOWED',
      ErrorCategory.AUTHORIZATION,
      'medium',
      req.user?.userId
    );
    logger.warn({ ...ctx, category: 'authorization' }, GENERIC_CORS_DENIED_MESSAGE);
    sendApiError(
      res,
      403,
      'authorization',
      ApiErrorCode.FORBIDDEN,
      GENERIC_CORS_DENIED_MESSAGE,
      { requestId: req.requestId }
    );
    return;
  }

  // AppError — structured application errors with severity and category
  if (err instanceof AppError) {
    trackError(err.severity, err.category);
    errorAnalytics.recordError(
      err.code ?? 'UNKNOWN_ERROR',
      err.category as unknown as ErrorCategory,
      err.severity,
      req.user?.userId,
      0
    );
    logBySeverity(
      err.severity,
      { ...ctx, category: err.category, ...(err.context ?? {}) },
      err,
      err.message
    );
    sendApiError(
      res,
      err.statusCode,
      err.category,
      err.code ?? ApiErrorCode.INTERNAL_SERVER_ERROR,
      err.message,
      {
        requestId: req.requestId,
        ...(err.context ? { details: err.context } : {}),
      }
    );
    return;
  }

  // Zod validation errors → 400
  if (err instanceof ZodError) {
    trackError('low', 'validation');
    errorAnalytics.recordError(
      'VALIDATION_ERROR',
      ErrorCategory.VALIDATION,
      'low',
      req.user?.userId
    );
    logger.info({ ...ctx, details: err.errors }, 'Request validation failed');
    const details = err.errors.map((e) => ({ path: e.path.join('.'), message: e.message }));
    const fieldList = details.map((d) => `"${d.path}"`).join(', ');
    sendApiError(
      res,
      400,
      'validation',
      ApiErrorCode.VALIDATION_ERROR,
      `Request validation failed. Please check the following field(s): ${fieldList}.`,
      { requestId: req.requestId, details }
    );
    return;
  }

  // Mongoose validation error → 400
  if (err instanceof MongooseError.ValidationError) {
    trackError('low', 'validation');
    errorAnalytics.recordError(
      'VALIDATION_ERROR',
      ErrorCategory.VALIDATION,
      'low',
      req.user?.userId
    );
    const details = Object.values(err.errors).map((e) => ({ path: e.path, message: e.message }));
    const fieldList = details.map((d) => `"${d.path}"`).join(', ');
    logger.info({ ...ctx, details }, 'Mongoose validation error');
    sendApiError(
      res,
      400,
      'validation',
      ApiErrorCode.VALIDATION_ERROR,
      `One or more fields are invalid. Please check: ${fieldList}.`,
      { requestId: req.requestId, details }
    );
    return;
  }

  // Mongoose bad ObjectId → 400
  if (err instanceof MongooseError.CastError) {
    trackError('low', 'validation');
    errorAnalytics.recordError(
      'INVALID_REQUEST',
      ErrorCategory.VALIDATION,
      'low',
      req.user?.userId
    );
    logger.info({ ...ctx, path: err.path }, 'Invalid ObjectId cast');
    sendApiError(
      res,
      400,
      'validation',
      ApiErrorCode.BAD_REQUEST,
      `"${err.path}" is not a valid ID. IDs must be 24-character hexadecimal strings.`,
      { requestId: req.requestId }
    );
    return;
  }

  // MongoDB duplicate key → 409
  const mongoErr = err as MongoServerError;
  if (mongoErr?.code === 11000) {
    trackError('low', 'conflict');
    errorAnalytics.recordError('DUPLICATE_ENTRY', ErrorCategory.CONFLICT, 'low', req.user?.userId);
    const field = mongoErr.keyValue ? Object.keys(mongoErr.keyValue)[0] : 'field';
    logger.warn({ ...ctx, field }, 'Duplicate key conflict');
    sendApiError(
      res,
      409,
      'conflict',
      ApiErrorCode.CONFLICT,
      `A record with this ${field} already exists. Please use a unique value.`,
      { requestId: req.requestId, details: { field } }
    );
    return;
  }

  // Transient MongoDB replica-set failover / topology errors → 503
  if (isTransientMongoError(err)) {
    trackError('medium', 'database_unavailable');
    errorAnalytics.recordError(
      'SERVICE_UNAVAILABLE',
      ErrorCategory.INTERNAL,
      'medium',
      req.user?.userId
    );
    // Log only non-sensitive identifiers — never connection strings or PHI.
    logger.warn(
      {
        ...ctx,
        mongoCode: mongoErr?.code,
        mongoCodeName: mongoErr?.codeName,
        errorName: err instanceof Error ? err.name : undefined,
      },
      'Transient MongoDB failover error'
    );
    res.setHeader('Retry-After', String(RETRY_AFTER_SECONDS));
    sendApiError(
      res,
      503,
      'service_unavailable',
      ApiErrorCode.SERVICE_UNAVAILABLE,
      TRANSIENT_DB_MESSAGE,
      { requestId: req.requestId }
    );
    return;
  }

  // JWT expired → 401
  if (err instanceof TokenExpiredError) {
    trackError('low', 'authentication');
    errorAnalytics.recordError(
      'TOKEN_EXPIRED',
      ErrorCategory.AUTHENTICATION,
      'low',
      req.user?.userId
    );
    logger.info({ ...ctx }, 'JWT token expired');
    sendApiError(
      res,
      401,
      'authentication',
      ApiErrorCode.TOKEN_EXPIRED,
      'Your session has expired. Please log in again to continue.',
      { requestId: req.requestId }
    );
    return;
  }

  // JWT invalid → 401
  if (err instanceof JsonWebTokenError) {
    trackError('low', 'authentication');
    errorAnalytics.recordError(
      'INVALID_TOKEN',
      ErrorCategory.AUTHENTICATION,
      'low',
      req.user?.userId
    );
    logger.info({ ...ctx }, 'Invalid JWT token');
    sendApiError(
      res,
      401,
      'authentication',
      ApiErrorCode.INVALID_TOKEN,
      'The authentication token is invalid. Please log in again.',
      { requestId: req.requestId }
    );
    return;
  }

  trackError('high', 'internal');
  errorAnalytics.recordError(
    'INTERNAL_SERVER_ERROR',
    ErrorCategory.INTERNAL,
    'high',
    req.user?.userId
  );

  // Log the full error server-side, with sensitive values redacted.
  logger.error({ ...ctx, err: serializeError(err) }, 'Unhandled error');

  // Report unexpected errors to Sentry (skips 4xx — those are expected)
  Sentry.captureException(err);

  // Never leak internal error details or stack traces to clients.
  // The response envelope is limited to { error, code, message, requestId }.
  sendApiError(
    res,
    500,
    'internal',
    ApiErrorCode.INTERNAL_SERVER_ERROR,
    GENERIC_INTERNAL_MESSAGE,
    { requestId: req.requestId }
  );
}

// Alias for backward compatibility
export const errorMiddleware = errorHandler;

/**
 * 404 fallback — emits the standard error envelope
 * `{ error: { code, message, details?, requestId } }`.
 */
export function notFoundHandler(req: Request, res: Response): void {
  sendApiError(
    res,
    404,
    'not_found',
    ApiErrorCode.NOT_FOUND,
    `Route ${req.method} ${req.path} not found.`,
    { requestId: req.requestId }
  );
}
