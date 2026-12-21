/**
 * Error types for the Health Watchers JS SDK.
 *
 * Without this, a validation failure from the API surfaces to callers as a
 * generic axios `AxiosError`, discarding the field-level `details` array the
 * server actually sends (see apps/api/src/middlewares/validate.middleware.ts
 * for the real response shape this is modelled on).
 */

export interface ValidationErrorDetail {
  /** Dot-joined path into the request body/query/params, e.g. "email" or "items.0.quantity". */
  path: string;
  message: string;
  /** Zod issue code, e.g. "invalid_type", "too_small". */
  code: string;
}

interface ValidationErrorBody {
  error: string;
  code: string;
  message: string;
  details: ValidationErrorDetail[];
  requestId?: string;
}

/**
 * Thrown in place of a generic HTTP exception when the API rejects a request
 * with `code: 'VALIDATION_ERROR'`. Preserves the field-level `details` the
 * generic exception would otherwise discard, so callers can map failures
 * back to individual form fields.
 */
export class HealthWatchersValidationError extends Error {
  /** HTTP status the API responded with (currently always 400). */
  readonly status: number;
  /** Field-level validation failures. */
  readonly details: ValidationErrorDetail[];
  /** Request ID echoed by the API, useful for support/log correlation. */
  readonly requestId?: string;

  constructor(message: string, details: ValidationErrorDetail[], status: number, requestId?: string) {
    super(message);
    this.name = 'HealthWatchersValidationError';
    this.status = status;
    this.details = details;
    this.requestId = requestId;
    // Restore the prototype chain — extending built-ins is lossy when
    // transpiled down to ES5 targets.
    Object.setPrototypeOf(this, HealthWatchersValidationError.prototype);
  }
}

/** Narrows an API error response body to the real validation-error shape. */
export function isValidationErrorBody(body: unknown): body is ValidationErrorBody {
  if (body === null || typeof body !== 'object') return false;
  const record = body as Record<string, unknown>;
  return record.code === 'VALIDATION_ERROR' && Array.isArray(record.details);
}
