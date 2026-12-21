import { describe, it, expect } from 'vitest';
import { HealthWatchersValidationError, isValidationErrorBody } from './errors';

// Fixture mirrors the real response shape built by
// apps/api/src/middlewares/validate.middleware.ts.
const REAL_VALIDATION_ERROR_BODY = {
  error: 'ValidationError',
  code: 'VALIDATION_ERROR',
  message: 'Invalid request body',
  details: [
    { path: 'email', message: 'Invalid email', code: 'invalid_string' },
    { path: 'password', message: 'String must contain at least 8 character(s)', code: 'too_small' },
  ],
  requestId: 'req-abc123',
};

describe('isValidationErrorBody', () => {
  it('recognizes the real validation-error envelope', () => {
    expect(isValidationErrorBody(REAL_VALIDATION_ERROR_BODY)).toBe(true);
  });

  it('rejects a generic error body with no details array', () => {
    expect(isValidationErrorBody({ error: 'Unauthorized', message: 'No token provided' })).toBe(false);
  });

  it('rejects a body whose code is not VALIDATION_ERROR', () => {
    expect(
      isValidationErrorBody({ error: 'NotFound', code: 'NOT_FOUND', message: 'Missing', details: [] })
    ).toBe(false);
  });

  it('rejects non-object bodies', () => {
    expect(isValidationErrorBody(null)).toBe(false);
    expect(isValidationErrorBody(undefined)).toBe(false);
    expect(isValidationErrorBody('oops')).toBe(false);
  });
});

describe('HealthWatchersValidationError', () => {
  it('preserves field-level details, status, and requestId', () => {
    const err = new HealthWatchersValidationError(
      REAL_VALIDATION_ERROR_BODY.message,
      REAL_VALIDATION_ERROR_BODY.details,
      400,
      REAL_VALIDATION_ERROR_BODY.requestId
    );

    expect(err).toBeInstanceOf(Error);
    expect(err).toBeInstanceOf(HealthWatchersValidationError);
    expect(err.name).toBe('HealthWatchersValidationError');
    expect(err.message).toBe('Invalid request body');
    expect(err.status).toBe(400);
    expect(err.details).toEqual(REAL_VALIDATION_ERROR_BODY.details);
    expect(err.requestId).toBe('req-abc123');
  });
});
