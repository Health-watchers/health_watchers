/**
 * Environment variable validation — must be imported before any other module.
 * Uses zod to parse and validate all required env vars.
 * Reports missing/invalid vars via structured logging and exits with code 1 on failure.
 *
 * HIPAA Security Rule § 164.312 — Technical Safeguards:
 * All encryption keys, JWT secrets, and SMTP credentials are validated here.
 * Missing critical HIPAA vars cause a hard exit in production.
 *
 * This module is the ONLY place in apps/api that reads `process.env` directly
 * (enforced by ESLint `no-process-env`).
 */
import { randomBytes } from 'crypto';
import pino from 'pino';
import { redactConnectionString } from '../utils/redact';
import { apiEnvSchema } from './env.schema';

export { apiEnvSchema, apiEnvSchema as envSchema } from './env.schema';
export type { ApiEnv } from './env.schema';

// Lightweight bootstrap logger so `utils/logger.ts` can import `env` without a circular dependency.
const bootstrapLogger = pino({
  level: process.env.LOG_LEVEL ?? 'info',
  timestamp: pino.stdTimeFunctions.isoTime,
  base: { service: process.env.SERVICE_NAME ?? 'api' },
  formatters: { level: (label) => ({ level: label }) },
  messageKey: 'message',
});

const result = apiEnvSchema.safeParse(process.env);

if (!result.success) {
  const rows = result.error.errors.map((e) => ({
    Variable: String(e.path[0] ?? 'unknown'),
    Issue: e.message,
  }));

  bootstrapLogger.error(
    { validationErrors: rows },
    '❌ Environment validation failed — see validationErrors for details'
  );

  process.exit(1);
}

export const env = result.data;

/**
 * Package version injected by npm/Node when started via npm scripts.
 * Exposed here so health/tracing modules never read `process.env` directly.
 */
export const APP_PACKAGE_VERSION = process.env.npm_package_version ?? '1.0.0';

/**
 * Read a dynamic/pattern-based environment variable (e.g. `FIELD_ENCRYPTION_KEY_V2`,
 * `JOB_<NAME>_CRON`) without scattering raw `process.env` access across the codebase.
 */
export function getDynamicEnvVar(key: string): string | undefined {
  return process.env[key];
}

/**
 * Snapshot of the raw process environment for subsystems that require dynamic
 * pattern matching (e.g. BullMQ per-job `JOB_<NAME>_*` overrides or Secrets Manager
 * key hydration).
 */
export function getRawEnvRecord(): NodeJS.ProcessEnv {
  return process.env;
}

// ── HIPAA production checks ───────────────────────────────────────────────────
const isProd = env.NODE_ENV === 'production';

// ── HMAC secrets — mandatory in production, random per-process in dev ────────
// A hardcoded fallback would let anyone who reads the source forge QR check-in
// codes or telehealth join links, so production refuses to start without them.
if (isProd) {
  const missingHmacSecrets: string[] = [];
  if (!env.QR_CHECKIN_SECRET) missingHmacSecrets.push('QR_CHECKIN_SECRET');
  if (!env.TELEHEALTH_LINK_SECRET) missingHmacSecrets.push('TELEHEALTH_LINK_SECRET');

  if (missingHmacSecrets.length > 0) {
    bootstrapLogger.error(
      { missingHmacSecrets },
      '🚨 SECURITY VIOLATION: HMAC secrets must be set in production ' +
        '(at least 32 characters). Refusing to start with forgeable HMAC secrets.'
    );
    process.exit(1);
  }
} else {
  if (!env.QR_CHECKIN_SECRET) {
    env.QR_CHECKIN_SECRET = randomBytes(32).toString('hex');
    bootstrapLogger.warn(
      '⚠️  WARNING: QR_CHECKIN_SECRET is not set. Using a random per-process secret; ' +
        'QR check-in codes will not survive a restart or work across replicas.'
    );
  }
  if (!env.TELEHEALTH_LINK_SECRET) {
    env.TELEHEALTH_LINK_SECRET = randomBytes(32).toString('hex');
    bootstrapLogger.warn(
      '⚠️  WARNING: TELEHEALTH_LINK_SECRET is not set. Using a random per-process secret; ' +
        'telehealth join links will not survive a restart or work across replicas.'
    );
  }
}

// Warn when REDIS_URL is absent in production — in-memory rate limiting is
// per-pod and allows brute-force bypass in multi-replica deployments.
if (isProd && !env.REDIS_URL) {
  bootstrapLogger.warn(
    '⚠️  WARNING: REDIS_URL is not set in production. ' +
      'Rate limiting will be in-memory and NOT shared across instances. ' +
      'This allows attackers to bypass brute-force protection by distributing requests across pods.'
  );
}

// HIPAA § 164.410 — SMTP required for breach notification in production
if (isProd && !env.SMTP_HOST) {
  bootstrapLogger.warn(
    '⚠️  HIPAA WARNING: SMTP_HOST is not set in production. ' +
      'Automated breach notification emails (§ 164.410) will not be sent.'
  );
}

// AI voice transcription — warn when the selected provider has no credentials.
// Audio contains PHI, so a misconfigured provider must be visible at startup.
if (env.TRANSCRIPTION_PROVIDER === 'google' && !env.GOOGLE_SPEECH_API_KEY) {
  bootstrapLogger.warn(
    '⚠️  WARNING: TRANSCRIPTION_PROVIDER=google but GOOGLE_SPEECH_API_KEY is not set. ' +
      'Voice transcription requests will fail.'
  );
}
if (env.TRANSCRIPTION_PROVIDER === 'whisper' && !env.OPENAI_API_KEY) {
  bootstrapLogger.warn(
    '⚠️  WARNING: TRANSCRIPTION_PROVIDER=whisper but OPENAI_API_KEY is not set. ' +
      'Voice transcription requests will fail.'
  );
}

// Log non-secret config values at startup as a single structured entry.
bootstrapLogger.info(
  {
    config: {
      apiPort: env.API_PORT,
      portOverride: env.PORT ?? 'not set (using API_PORT)',
      mongoUri: redactConnectionString(env.MONGO_URI),
      stellarNetwork: env.STELLAR_NETWORK,
      logLevel: env.LOG_LEVEL,
      hipaaFieldEncryptionKey: env.FIELD_ENCRYPTION_KEY ? 'set' : 'NOT SET',
      hipaaAuditEncryptionKey: env.AUDIT_ENCRYPTION_KEY ? 'set' : 'NOT SET',
      hipaaBackupEncryptionKey: env.BACKUP_ENCRYPTION_KEY ? 'set' : 'NOT SET',
      hipaaSmtpHost: env.SMTP_HOST ? 'set' : 'NOT SET',
      transcriptionProvider: env.TRANSCRIPTION_PROVIDER ?? 'NOT SET',
      transcriptionMaxAudioBytes: env.TRANSCRIPTION_MAX_AUDIO_BYTES ?? 'default (25 MiB)',
      qrCheckinSecret: env.QR_CHECKIN_SECRET ? 'set' : 'NOT SET',
      telehealthLinkSecret: env.TELEHEALTH_LINK_SECRET ? 'set' : 'NOT SET',
      httpRequestTimeoutMs: env.HTTP_REQUEST_TIMEOUT_MS,
      outboundHttpTimeoutMs: env.OUTBOUND_HTTP_TIMEOUT_MS,
      dbQueryTimeoutMs: env.DB_QUERY_TIMEOUT_MS,
      retryMaxAttempts: env.RETRY_MAX_ATTEMPTS,
      retryBaseDelayMs: env.RETRY_BASE_DELAY_MS,
      retryMaxDelayMs: env.RETRY_MAX_DELAY_MS,
      batchSize: env.BATCH_SIZE,
      maxBatchSize: env.MAX_BATCH_SIZE,
      rateLimitWindowMs: env.RATE_LIMIT_WINDOW_MS,
      rateLimitMaxRequests: env.RATE_LIMIT_MAX_REQUESTS,
      authRateLimitMaxRequests: env.AUTH_RATE_LIMIT_MAX_REQUESTS,
    },
  },
  '✅ Config validated'
);
