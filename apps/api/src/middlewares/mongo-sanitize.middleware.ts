/**
 * Express 5-compatible MongoDB operator sanitization middleware.
 *
 * In Express 5, `req.query` is exposed as a read-only getter on the request
 * prototype that re-parses the URL query string on each access. Calling
 * `express-mongo-sanitize` directly as middleware fails with:
 *   TypeError: Cannot set property query of #<IncomingMessage> which has only a getter
 *
 * This module provides:
 *  - `setRequestQuery`: safely defines `req.query` as a configurable own data
 *    property so downstream middleware and handlers observe sanitized/validated
 *    query values on Express 5.
 *  - `createMongoSanitizeMiddleware`: uses `express-mongo-sanitize`'s pure
 *    `sanitize()` function on `req.body`, `req.params`, and a shallow clone of
 *    `req.query`, writing the sanitized query back via `setRequestQuery`.
 */

import type { NextFunction, Request, RequestHandler, Response } from 'express';
import mongoSanitize from 'express-mongo-sanitize';

export interface MongoSanitizeOptions {
  replaceWith?: string;
  allowDots?: boolean;
}

/**
 * Replaces `req.query` on an Express request in a way that works on both
 * Express 4 (writable property) and Express 5 (read-only prototype getter).
 */
export function setRequestQuery(req: Request, query: Record<string, unknown>): void {
  Object.defineProperty(req, 'query', {
    value: query,
    writable: true,
    enumerable: true,
    configurable: true,
  });
}

function cloneForSanitization(value: unknown, depth = 0): unknown {
  if (depth > 20 || value === null || typeof value !== 'object') {
    return value;
  }

  if (Array.isArray(value)) {
    return value.map((item) => cloneForSanitization(item, depth + 1));
  }

  const clone: Record<string, unknown> = {};
  for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
    if (key === '__proto__' || key === 'constructor' || key === 'prototype') {
      continue;
    }
    clone[key] = cloneForSanitization(entry, depth + 1);
  }
  return clone;
}

/**
 * Express 5-safe replacement for `mongoSanitize(options)`.
 */
export function createMongoSanitizeMiddleware(options: MongoSanitizeOptions = {}): RequestHandler {
  return (req: Request, _res: Response, next: NextFunction): void => {
    if (req.body && typeof req.body === 'object') {
      mongoSanitize.sanitize(req.body as Record<string, unknown>, options);
    }

    if (req.params && typeof req.params === 'object') {
      mongoSanitize.sanitize(req.params as Record<string, unknown>, options);
    }

    if (req.query && typeof req.query === 'object') {
      const sanitizedQuery = cloneForSanitization(req.query) as Record<string, unknown>;
      mongoSanitize.sanitize(sanitizedQuery, options);
      setRequestQuery(req, sanitizedQuery);
    }

    next();
  };
}
