/**
 * Config Service — centralized, type-safe configuration access.
 *
 * All application configuration is sourced from environment variables validated
 * in `./env.ts` (via Zod). This service provides a single import path for any
 * module that needs configuration values and avoids scattered `process.env`
 * lookups throughout the codebase.
 *
 * Usage:
 *   import { appConfig } from '@api/config/config.service';
 *   const port = appConfig.api.port;
 *
 *   import { configService } from '@api/config/config.service';
 *   const isProduction = configService.isProduction();
 *
 * Note: The shared `@health-watchers/config` package performs its own env
 * loading and is intended for cross-app consumption. This service is the
 * canonical config entrypoint for the API app specifically.
 */

import { env } from './env';

/**
 * Fully typed application configuration, composed from validated env vars.
 */
export const appConfig = {
  /** HTTP server */
  api: {
    port: parseInt(env.PORT ?? env.API_PORT, 10),
    nodeEnv: env.NODE_ENV,
    trustProxy: env.TRUST_PROXY,
    maxRequestBodySize: env.MAX_REQUEST_BODY_SIZE,
    aiRequestBodySize: env.AI_REQUEST_BODY_SIZE,
    allowedOrigins: env.ALLOWED_ORIGINS.split(',')
      .map((o) => o.trim())
      .filter(Boolean),
  },

  /** Database */
  db: {
    mongoUri: env.MONGO_URI,
    maxPoolSize: parseInt(env.MONGO_MAX_POOL_SIZE, 10),
  },

  /** JWT authentication */
  jwt: {
    accessTokenSecret: env.JWT_ACCESS_TOKEN_SECRET,
    refreshTokenSecret: env.JWT_REFRESH_TOKEN_SECRET,
    tempTokenSecret: env.JWT_TEMP_TOKEN_SECRET ?? '',
    issuer: env.JWT_ISSUER,
    audience: env.JWT_AUDIENCE,
    accessTokenExpiry: env.JWT_ACCESS_TOKEN_EXPIRY,
    refreshTokenExpiry: env.JWT_REFRESH_TOKEN_EXPIRY,
  },

  /** Stellar blockchain */
  stellar: {
    network: env.STELLAR_NETWORK,
    horizonUrl:
      env.STELLAR_NETWORK === 'mainnet'
        ? 'https://horizon.stellar.org'
        : 'https://horizon-testnet.stellar.org',
    secretKey: env.STELLAR_SECRET_KEY ?? '',
    platformPublicKey: env.STELLAR_PLATFORM_PUBLIC_KEY ?? '',
    usdcIssuer:
      env.STELLAR_NETWORK === 'mainnet'
        ? 'GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN'
        : 'GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5',
    serviceUrl: env.STELLAR_SERVICE_URL,
    supportedAssets: env.SUPPORTED_ASSETS.split(',')
      .map((a) => a.trim().toUpperCase())
      .filter(Boolean),
  },

  /** AI / LLM */
  ai: {
    geminiApiKey: env.GEMINI_API_KEY ?? '',
  },

  /** Encryption */
  encryption: {
    fieldEncryptionKey: env.FIELD_ENCRYPTION_KEY ?? '',
    keypairEncryptionKey: env.KEYPAIR_ENCRYPTION_KEY ?? '',
  },

  /** Email */
  email: {
    provider: env.EMAIL_PROVIDER,
    from: env.SMTP_FROM,
    smtp: {
      host: env.SMTP_HOST ?? 'localhost',
      port: Number(env.SMTP_PORT),
      secure: env.SMTP_SECURE === 'true',
      user: env.SMTP_USER ?? '',
      pass: env.SMTP_PASS ?? '',
    },
    sendgridApiKey: env.SENDGRID_API_KEY ?? '',
  },

  /** File storage */
  storage: {
    driver: env.STORAGE_DRIVER,
    s3Bucket: env.S3_BUCKET ?? '',
    s3Region: env.S3_REGION,
    s3AccessKeyId: env.S3_ACCESS_KEY_ID ?? '',
    s3SecretAccessKey: env.S3_SECRET_ACCESS_KEY ?? '',
    localUploadDir: env.LOCAL_UPLOAD_DIR,
  },

  /** Redis (rate limiting, caching, BullMQ) */
  redis: {
    url: env.REDIS_URL ?? 'redis://localhost:6379',
  },

  /** Logging */
  logging: {
    level: env.LOG_LEVEL,
    sentryDsn: env.SENTRY_DSN,
  },

  /** Web frontend (for CORS, emails, etc.) */
  web: {
    url: env.WEB_URL,
  },

  /** Operational timeouts (milliseconds) */
  timeouts: {
    /** Default HTTP request timeout */
    requestMs: Number(env.HTTP_REQUEST_TIMEOUT_MS),
    /** Timeout for outbound HTTP calls (including Stellar service) */
    outboundHttpMs: Number(env.OUTBOUND_HTTP_TIMEOUT_MS),
    /** Timeout for database queries */
    dbQueryMs: Number(env.DB_QUERY_TIMEOUT_MS),
  },

  /** Retry policies */
  retries: {
    /** Max attempts for transient failures */
    maxAttempts: Number(env.RETRY_MAX_ATTEMPTS),
    /** Base delay between retries (milliseconds) */
    baseDelayMs: Number(env.RETRY_BASE_DELAY_MS),
    /** Max delay between retries (milliseconds) */
    maxDelayMs: Number(env.RETRY_MAX_DELAY_MS),
  },

  /** Batch size limits */
  batch: {
    /** Default batch size */
    defaultSize: Number(env.BATCH_SIZE),
    /** Maximum allowed batch size */
    maxSize: Number(env.MAX_BATCH_SIZE),
  },

  /** Rate limiting thresholds */
  rateLimit: {
    /** Window length in milliseconds */
    windowMs: Number(env.RATE_LIMIT_WINDOW_MS),
    /** Max requests per window for general API routes */
    maxRequests: Number(env.RATE_LIMIT_MAX_REQUESTS),
    /** Max requests per window for auth routes */
    authMaxRequests: Number(env.AUTH_RATE_LIMIT_MAX_REQUESTS),
  },
} as const;

export type AppConfig = typeof appConfig;

/**
 * Type-safe config accessor.
 * Provides helper methods and section-level access.
 *
 * @example
 *   configService.isProduction()
 *   configService.get('stellar')
 */
export const configService = {
  /**
   * Retrieve a top-level configuration section.
   * @param key - One of the top-level config keys: 'api', 'db', 'jwt', etc.
   */
  get<K extends keyof AppConfig>(key: K): AppConfig[K] {
    return appConfig[key];
  },

  /** Returns true when NODE_ENV is 'production'. */
  isProduction(): boolean {
    return appConfig.api.nodeEnv === 'production';
  },

  /** Returns true when NODE_ENV is 'test'. */
  isTest(): boolean {
    return appConfig.api.nodeEnv === 'test';
  },

  /** Returns true when NODE_ENV is 'development'. */
  isDevelopment(): boolean {
    return appConfig.api.nodeEnv === 'development';
  },
};
