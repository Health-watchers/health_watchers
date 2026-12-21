import express from 'express';
import cors from 'cors';
import request from 'supertest';
import * as Sentry from '@sentry/node';
import logger from '../utils/logger';
import {
  CorsError,
  GENERIC_CORS_DENIED_MESSAGE,
  createCorsOriginValidator,
  isCorsError,
  parseAllowedOrigins,
} from './cors.middleware';
import { errorHandler } from './error.middleware';
import { ApiErrorCode } from '@health-watchers/types';

jest.mock('@sentry/node', () => ({
  captureException: jest.fn(),
}));

describe('cors.middleware', () => {
  afterEach(() => {
    jest.restoreAllMocks();
    jest.clearAllMocks();
  });

  describe('parseAllowedOrigins', () => {
    it('falls back to http://localhost:3000 when env value is empty or undefined', () => {
      expect(parseAllowedOrigins(undefined)).toEqual(['http://localhost:3000']);
      expect(parseAllowedOrigins('')).toEqual(['http://localhost:3000']);
      expect(parseAllowedOrigins(' ,  , ')).toEqual(['http://localhost:3000']);
    });

    it('parses and trims comma-separated origins', () => {
      expect(parseAllowedOrigins('https://app.example.com, https://admin.example.com ,')).toEqual([
        'https://app.example.com',
        'https://admin.example.com',
      ]);
    });
  });

  describe('createCorsOriginValidator', () => {
    it('allows requests without an Origin header without logging a warning', () => {
      const warnSpy = jest.spyOn(logger, 'warn').mockImplementation(() => logger);
      const validator = createCorsOriginValidator({
        allowedOrigins: ['https://app.example.com'],
      });
      const callback = jest.fn();

      validator(undefined, callback);

      expect(callback).toHaveBeenCalledWith(null, true);
      expect(warnSpy).not.toHaveBeenCalled();
    });

    it('allows listed origins without logging a warning', () => {
      const warnSpy = jest.spyOn(logger, 'warn').mockImplementation(() => logger);
      const validator = createCorsOriginValidator({
        allowedOrigins: ['https://app.example.com', 'https://admin.example.com'],
      });
      const callback = jest.fn();

      validator('https://admin.example.com', callback);

      expect(callback).toHaveBeenCalledWith(null, true);
      expect(warnSpy).not.toHaveBeenCalled();
    });

    it('rejects disallowed origins with callback(null, false) and logs at warn', () => {
      const warnSpy = jest.spyOn(logger, 'warn').mockImplementation(() => logger);
      const validator = createCorsOriginValidator({
        allowedOrigins: ['https://app.example.com'],
      });
      const callback = jest.fn();

      validator('https://evil.example.com', callback);

      expect(callback).toHaveBeenCalledWith(null, false);
      expect(warnSpy).toHaveBeenCalledTimes(1);
      expect(warnSpy).toHaveBeenCalledWith(
        { origin: 'https://evil.example.com', source: 'http', suppressedCount: 0 },
        'CORS request blocked for disallowed origin'
      );
    });

    it('sanitizes control characters from disallowed origins before logging', () => {
      const warnSpy = jest.spyOn(logger, 'warn').mockImplementation(() => logger);
      const validator = createCorsOriginValidator({
        allowedOrigins: ['https://app.example.com'],
        source: 'socket',
      });
      const callback = jest.fn();

      validator('https://evil.example.com\r\nforged-log', callback);

      expect(callback).toHaveBeenCalledWith(null, false);
      expect(warnSpy).toHaveBeenCalledWith(
        { origin: 'https://evil.example.comforged-log', source: 'socket', suppressedCount: 0 },
        'CORS request blocked for disallowed origin'
      );
    });

    it('rate-limits warn logs per origin and reports suppressed counts after window', () => {
      const warnSpy = jest.spyOn(logger, 'warn').mockImplementation(() => logger);
      let currentTime = 1_000;
      const validator = createCorsOriginValidator({
        allowedOrigins: ['https://app.example.com'],
        logSampleWindowMs: 60_000,
        now: () => currentTime,
      });
      const callback = jest.fn();

      validator('https://scanner.example.com', callback);
      currentTime += 10_000;
      validator('https://scanner.example.com', callback);
      currentTime += 10_000;
      validator('https://scanner.example.com', callback);

      expect(warnSpy).toHaveBeenCalledTimes(1);
      expect(callback).toHaveBeenNthCalledWith(1, null, false);
      expect(callback).toHaveBeenNthCalledWith(2, null, false);
      expect(callback).toHaveBeenNthCalledWith(3, null, false);

      currentTime += 40_000; // 60s elapsed since first warn
      validator('https://scanner.example.com', callback);

      expect(warnSpy).toHaveBeenCalledTimes(2);
      expect(warnSpy).toHaveBeenLastCalledWith(
        { origin: 'https://scanner.example.com', source: 'http', suppressedCount: 2 },
        'CORS request blocked for disallowed origin'
      );
    });

    it('bounds tracked origins to maxTrackedOrigins by evicting the oldest entry', () => {
      const warnSpy = jest.spyOn(logger, 'warn').mockImplementation(() => logger);
      const currentTime = 1_000;
      const validator = createCorsOriginValidator({
        allowedOrigins: ['https://app.example.com'],
        logSampleWindowMs: 60_000,
        maxTrackedOrigins: 2,
        now: () => currentTime,
      });
      const callback = jest.fn();

      validator('https://one.example.com', callback);
      validator('https://two.example.com', callback);
      validator('https://three.example.com', callback);
      // 'one' was evicted when 'three' was inserted, so logging 'one' again emits a fresh warn
      validator('https://one.example.com', callback);

      expect(warnSpy).toHaveBeenCalledTimes(4);
    });
  });

  describe('Express CORS middleware integration', () => {
    const buildTestApp = () => {
      const app = express();
      const corsOptions: cors.CorsOptions = {
        origin: createCorsOriginValidator({
          allowedOrigins: ['https://app.healthwatchers.test'],
        }),
        credentials: true,
        methods: ['GET', 'POST', 'OPTIONS'],
        optionsSuccessStatus: 204,
      };
      app.use(cors(corsOptions));
      app.options('*', cors(corsOptions));
      app.get('/health', (_req, res) => {
        res.status(200).json({ ok: true });
      });
      app.use(errorHandler);
      return app;
    };

    it('sets CORS headers for allowed origins on GET and OPTIONS preflight', async () => {
      const app = buildTestApp();

      const getRes = await request(app)
        .get('/health')
        .set('Origin', 'https://app.healthwatchers.test');
      expect(getRes.status).toBe(200);
      expect(getRes.headers['access-control-allow-origin']).toBe(
        'https://app.healthwatchers.test'
      );
      expect(getRes.headers['access-control-allow-credentials']).toBe('true');

      const optionsRes = await request(app)
        .options('/health')
        .set('Origin', 'https://app.healthwatchers.test')
        .set('Access-Control-Request-Method', 'POST');
      expect(optionsRes.status).toBe(204);
      expect(optionsRes.headers['access-control-allow-origin']).toBe(
        'https://app.healthwatchers.test'
      );
    });

    it('allows requests with no Origin header', async () => {
      const app = buildTestApp();

      const res = await request(app).get('/health');
      expect(res.status).toBe(200);
      expect(res.headers['access-control-allow-origin']).toBeUndefined();
    });

    it('never returns 5xx and omits CORS headers for disallowed origins', async () => {
      jest.spyOn(logger, 'warn').mockImplementation(() => logger);
      const app = buildTestApp();

      const getRes = await request(app).get('/health').set('Origin', 'https://evil.example.com');
      expect(getRes.status).toBeLessThan(500);
      expect(getRes.status).toBe(200);
      expect(getRes.headers['access-control-allow-origin']).toBeUndefined();

      const optionsRes = await request(app)
        .options('/health')
        .set('Origin', 'https://evil.example.com')
        .set('Access-Control-Request-Method', 'POST');
      expect(optionsRes.status).toBeLessThan(500);
      expect(optionsRes.status).toBe(204);
      expect(optionsRes.headers['access-control-allow-origin']).toBeUndefined();
    });
  });

  describe('errorHandler CORS fallback', () => {
    it('identifies CorsError and CORS-prefixed Errors', () => {
      expect(isCorsError(new CorsError())).toBe(true);
      expect(isCorsError(new Error("CORS: origin 'https://evil.com' not allowed"))).toBe(true);
      expect(isCorsError(new Error("Socket.IO CORS: origin 'https://evil.com' not allowed"))).toBe(
        true
      );
      expect(isCorsError(new Error('Database connection lost'))).toBe(false);
      expect(isCorsError('not an error')).toBe(false);
    });

    it('maps CORS errors to 403 without leaking allow-list details or Sentry events', async () => {
      const warnSpy = jest.spyOn(logger, 'warn').mockImplementation(() => logger);
      const errorSpy = jest.spyOn(logger, 'error').mockImplementation(() => logger);

      const app = express();
      app.get('/legacy-cors', (_req, _res, next) => {
        next(new Error("CORS: origin 'https://evil.example.com' not allowed"));
      });
      app.get('/typed-cors', (_req, _res, next) => {
        next(new CorsError());
      });
      app.use(errorHandler);

      const legacyRes = await request(app).get('/legacy-cors');
      expect(legacyRes.status).toBe(403);
      expect(legacyRes.body).toEqual({
        error: 'authorization',
        code: ApiErrorCode.FORBIDDEN,
        message: GENERIC_CORS_DENIED_MESSAGE,
      });
      expect(JSON.stringify(legacyRes.body)).not.toContain('evil.example.com');

      const typedRes = await request(app).get('/typed-cors');
      expect(typedRes.status).toBe(403);
      expect(typedRes.body.code).toBe(ApiErrorCode.FORBIDDEN);
      expect(typedRes.body.message).toBe(GENERIC_CORS_DENIED_MESSAGE);

      expect(warnSpy).toHaveBeenCalledTimes(2);
      expect(errorSpy).not.toHaveBeenCalled();
      expect(Sentry.captureException).not.toHaveBeenCalled();
    });
  });
});
