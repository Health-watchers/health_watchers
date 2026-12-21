/**
 * Canonical Zod schema for API environment variables.
 *
 * Kept side-effect-free so both `env.ts` (runtime validation) and
 * `scripts/generate-env-docs.mjs` (`.env.example` & `docs/ENV_REFERENCE.md`
 * generation) can consume a single source of truth.
 */
import { z } from 'zod';

// Positive-integer env var with a default. Rejects zero and non-numeric input.
export function positiveIntString(defaultValue: string) {
  return z
    .string()
    .regex(/^\d+$/, 'must be a positive integer')
    .refine((v) => Number(v) > 0, 'must be greater than 0')
    .default(defaultValue);
}

export const apiEnvSchema = z.object({
  // === Server Configuration ===
  API_PORT: z
    .string()
    .default('3001')
    .describe('Port the Express API server listens on (single source of truth; default 3001).'),

  PORT: z
    .string()
    .regex(/^\d+$/, 'PORT must be a positive integer')
    .optional()
    .describe('Optional PaaS port override (e.g. Heroku, Render); when unset, API_PORT is used.'),

  NODE_ENV: z
    .enum(['development', 'production', 'test'])
    .default('development')
    .describe('Node.js runtime environment.'),

  SERVICE_NAME: z
    .string()
    .default('api')
    .describe('Service identifier attached to structured logs and traces.'),

  WEB_URL: z
    .string()
    .min(1, 'WEB_URL must not be empty')
    .default('http://localhost:3000')
    .describe('Base URL of the web frontend; used for CORS, Socket.IO, and redirects.'),

  APP_BASE_URL: z
    .string()
    .default('http://localhost:3000')
    .describe('Public application base URL used in email templates and deep links.'),

  API_URL: z
    .string()
    .default('http://localhost:3001')
    .describe('Base URL of the API server used for callbacks, QR check-in links, and federation.'),

  ALLOWED_ORIGINS: z
    .string()
    .default('http://localhost:3000,http://localhost:3001')
    .describe('Comma-separated list of allowed CORS origins for the REST API.'),

  TRUST_PROXY: z
    .string()
    .optional()
    .describe('Express trust proxy setting (true or hop count) when deployed behind a reverse proxy.'),

  MAX_REQUEST_BODY_SIZE: z
    .string()
    .default('50kb')
    .describe('Maximum JSON request body size for standard API endpoints.'),

  AI_REQUEST_BODY_SIZE: z
    .string()
    .default('500kb')
    .describe('Maximum JSON request body size for AI/clinical-note endpoints.'),

  SWAGGER_ENABLED: z
    .string()
    .optional()
    .describe('Set to true to expose Swagger/OpenAPI docs in production.'),

  COMPRESSION_LEVEL: z
    .string()
    .optional()
    .describe('HTTP response compression level (0-9).'),

  COMPRESSION_THRESHOLD: z
    .string()
    .optional()
    .describe('Minimum response size in bytes before HTTP compression is applied.'),

  COMPRESSION_MONITORING: z
    .string()
    .optional()
    .describe('Set to true to emit response compression ratio metrics.'),

  // === Database ===
  MONGO_URI: z
    .string({ required_error: 'Missing required env var: MONGO_URI' })
    .min(1, 'Missing required env var: MONGO_URI')
    .describe('MongoDB connection string (mongodb:// or mongodb+srv://). Rotate credentials quarterly.'),

  MONGO_MAX_POOL_SIZE: z
    .string()
    .default('10')
    .describe('Maximum MongoDB connection pool size for the config service.'),

  MONGODB_POOL_SIZE: z
    .string()
    .default('10')
    .describe('Maximum MongoDB connection pool size used by the Mongoose connection manager.'),

  MONGODB_MIN_POOL_SIZE: z
    .string()
    .default('2')
    .describe('Minimum MongoDB connection pool size kept warm.'),

  MONGODB_MAX_CONNECTING: z
    .string()
    .default('2')
    .describe('Maximum concurrent in-flight MongoDB connections.'),

  MONGODB_SERVER_SELECTION_TIMEOUT_MS: z
    .string()
    .default('5000')
    .describe('MongoDB server selection timeout in milliseconds.'),

  MONGODB_SOCKET_TIMEOUT_MS: z
    .string()
    .default('45000')
    .describe('MongoDB socket idle timeout in milliseconds.'),

  MONGODB_CONNECT_TIMEOUT_MS: z
    .string()
    .default('10000')
    .describe('MongoDB initial TCP connection timeout in milliseconds.'),

  MONGODB_HEARTBEAT_FREQUENCY_MS: z
    .string()
    .default('10000')
    .describe('MongoDB replica set heartbeat interval in milliseconds.'),

  MONGODB_WAIT_QUEUE_TIMEOUT_MS: z
    .string()
    .default('5000')
    .describe('Maximum wait time in milliseconds for a connection from the MongoDB pool.'),

  MONGODB_POOL_WARN_THRESHOLD: z
    .string()
    .default('0.8')
    .describe('Pool utilisation fraction (0-1) that triggers a warning log.'),

  MONGODB_POOL_CRITICAL_THRESHOLD: z
    .string()
    .default('0.95')
    .describe('Pool utilisation fraction (0-1) that triggers a critical alert.'),

  MONGODB_MONITOR_INTERVAL_MS: z
    .string()
    .default('30000')
    .describe('Interval in milliseconds for sampling MongoDB pool metrics.'),

  MONGO_SHARD_1_URI: z.string().optional().describe('Optional MongoDB shard 1 connection URI.'),
  MONGO_SHARD_2_URI: z.string().optional().describe('Optional MongoDB shard 2 connection URI.'),
  MONGO_SHARD_3_URI: z.string().optional().describe('Optional MongoDB shard 3 connection URI.'),
  MONGO_SHARD_4_URI: z.string().optional().describe('Optional MongoDB shard 4 connection URI.'),

  // === Redis & Caching ===
  REDIS_URL: z
    .string()
    .optional()
    .describe('Redis connection URL for distributed rate limiting, caching, Socket.IO adapter, and BullMQ.'),

  // === Authentication & Secrets ===
  JWT_ACCESS_TOKEN_SECRET: z
    .string({ required_error: 'Missing required env var: JWT_ACCESS_TOKEN_SECRET' })
    .min(32, 'JWT_ACCESS_TOKEN_SECRET must be at least 32 characters (too weak)')
    .describe('Secret key for signing short-lived JWT access tokens (min 32 chars; rotate monthly).'),

  JWT_REFRESH_TOKEN_SECRET: z
    .string({ required_error: 'Missing required env var: JWT_REFRESH_TOKEN_SECRET' })
    .min(32, 'JWT_REFRESH_TOKEN_SECRET must be at least 32 characters (too weak)')
    .describe('Secret key for signing JWT refresh tokens (min 32 chars; rotate monthly).'),

  JWT_TEMP_TOKEN_SECRET: z
    .string()
    .optional()
    .describe('Secret key for temporary MFA/password-reset JWT tokens (min 32 chars).'),

  JWT_ISSUER: z
    .string()
    .default('health-watchers-api')
    .describe('JWT iss (issuer) claim.'),

  JWT_AUDIENCE: z
    .string()
    .default('health-watchers-client')
    .describe('JWT aud (audience) claim.'),

  JWT_ACCESS_TOKEN_EXPIRY: z
    .string()
    .default('15m')
    .describe('Lifetime of JWT access tokens (e.g. 15m).'),

  JWT_REFRESH_TOKEN_EXPIRY: z
    .string()
    .default('7d')
    .describe('Lifetime of JWT refresh tokens (e.g. 7d).'),

  WEBAUTHN_RP_ID: z
    .string()
    .default('localhost')
    .describe('WebAuthn relying-party ID (registrable domain, no scheme or port).'),

  RP_ID: z
    .string()
    .optional()
    .describe('Legacy fallback alias for WEBAUTHN_RP_ID used by hardware security keys.'),

  WEBAUTHN_RP_NAME: z
    .string()
    .default('Health Watchers')
    .describe('Human-readable WebAuthn relying-party name.'),

  WEBAUTHN_ORIGIN: z
    .string()
    .default('http://localhost:3000')
    .describe('Comma-separated allowed origins for WebAuthn / passkey ceremonies.'),

  QR_CHECKIN_SECRET: z
    .string()
    .min(32, 'QR_CHECKIN_SECRET must be at least 32 characters (too weak)')
    .optional()
    .describe('HMAC secret for signing appointment QR check-in codes (min 32 chars; required in production).'),

  TELEHEALTH_LINK_SECRET: z
    .string()
    .min(32, 'TELEHEALTH_LINK_SECRET must be at least 32 characters (too weak)')
    .optional()
    .describe('HMAC secret for signing telehealth meeting join links (min 32 chars; required in production).'),

  WEBHOOK_SIGNING_SECRET: z
    .string()
    .min(32, 'WEBHOOK_SIGNING_SECRET must be at least 32 characters (too weak)')
    .optional()
    .describe('Current HMAC-SHA256 signing secret for verifying X-Webhook-Signature headers.'),

  WEBHOOK_SIGNING_SECRET_PREVIOUS: z
    .string()
    .min(32, 'WEBHOOK_SIGNING_SECRET_PREVIOUS must be at least 32 characters (too weak)')
    .optional()
    .describe('Previous webhook signing secret accepted during zero-downtime key rotation.'),

  INSURANCE_WEBHOOK_SECRET: z
    .string()
    .optional()
    .describe('HMAC secret for verifying insurance reimbursement webhook signatures.'),

  EXTERNAL_REFERRAL_WEBHOOK_SECRET: z
    .string()
    .optional()
    .describe('HMAC secret for verifying external referral webhook signatures.'),

  CAPTCHA_PROVIDER: z
    .string()
    .optional()
    .describe('CAPTCHA verification provider for patient portal login (e.g. turnstile, recaptcha).'),

  CAPTCHA_SECRET: z
    .string()
    .optional()
    .describe('Server-side secret key for verifying portal CAPTCHA tokens.'),

  GEOIP_COUNTRY_DB_PATH: z
    .string()
    .optional()
    .describe('Filesystem path to MaxMind GeoIP country database for anomalous login alerts.'),

  // === HIPAA Encryption & Compliance ===
  FIELD_ENCRYPTION_KEY: z
    .string()
    .length(64, 'FIELD_ENCRYPTION_KEY must be a 64-char hex string (32 bytes / AES-256)')
    .optional()
    .describe('64-char hex AES-256 key for PHI field-level encryption (HIPAA §164.312(a)(2)(iv)).'),

  FIELD_ENCRYPTION_KEY_VERSION: z
    .string()
    .default('1')
    .describe('Active key version number for dual-read PHI field-level encryption rotation.'),

  FIELD_ENCRYPTION_BLIND_INDEX_KEY: z
    .string()
    .length(64, 'FIELD_ENCRYPTION_BLIND_INDEX_KEY must be a 64-char hex string (32 bytes)')
    .optional()
    .describe('64-char hex HMAC-SHA256 pepper for searchable blind indexes over encrypted PHI.'),

  KEYPAIR_ENCRYPTION_KEY: z
    .string()
    .optional()
    .describe('AES-256 key for encrypting stored clinic Stellar keypairs.'),

  DOCUMENT_ENCRYPTION_KEY: z
    .string()
    .optional()
    .describe('AES-256 key (64-char hex or base64 32 bytes) for envelope encryption of uploaded documents.'),

  EXPORT_SIGNING_KEY: z
    .string()
    .optional()
    .describe('HMAC signing key for tamper-evident patient data export bundles.'),

  AUDIT_ENCRYPTION_KEY: z
    .string()
    .length(64, 'AUDIT_ENCRYPTION_KEY must be a 64-char hex string (32 bytes / AES-256)')
    .optional()
    .describe('64-char hex AES-256 key for encrypting audit log payloads at rest (HIPAA §164.312(b)).'),

  AUDIT_LOG_DIR: z
    .string()
    .optional()
    .describe('Optional local directory for file-backed request audit logs.'),

  AUDIT_CHAIN_STELLAR_ANCHOR: z
    .string()
    .optional()
    .describe('Set to true to anchor audit log hash-chain checkpoints on Stellar.'),

  BACKUP_ENCRYPTION_KEY: z
    .string()
    .min(32, 'BACKUP_ENCRYPTION_KEY must be at least 32 characters')
    .optional()
    .describe('Passphrase (min 32 chars) for AES-256 encryption of MongoDB backups (HIPAA §164.312(c)(1)).'),

  BACKUP_METRICS_FILE: z
    .string()
    .optional()
    .describe('Path to Prometheus textfile metrics written by backup jobs.'),

  CLINICAL_RETENTION_YEARS: z
    .string()
    .optional()
    .describe('Clinical record retention period in years (HIPAA minimum 6; default 7).'),

  AUDIT_LOG_RETENTION_YEARS: z
    .string()
    .optional()
    .describe('Audit log retention period in years (HIPAA minimum 6; default 6).'),

  SECURITY_TRAINING_EXPIRY_DAYS: z
    .string()
    .optional()
    .describe('Annual workforce security training expiry window in days (default 365).'),

  // === AWS & File Storage ===
  AWS_REGION: z
    .string()
    .default('us-east-1')
    .describe('AWS region for Secrets Manager, S3, and SNS.'),

  AWS_ACCESS_KEY_ID: z
    .string()
    .optional()
    .describe('AWS access key ID when not using IAM instance roles / IRSA.'),

  AWS_SECRETS_MANAGER_SECRET_ID: z
    .string()
    .optional()
    .describe('AWS Secrets Manager secret ID for hydrating encryption keys at bootstrap.'),

  STORAGE_DRIVER: z
    .enum(['local', 's3'])
    .default('local')
    .describe('File upload storage backend (local for dev, s3 for production).'),

  LOCAL_UPLOAD_DIR: z
    .string()
    .default('./uploads')
    .describe('Local directory for uploaded files when STORAGE_DRIVER=local.'),

  S3_BUCKET: z
    .string()
    .optional()
    .describe('S3 bucket name for patient documents and photos when STORAGE_DRIVER=s3.'),

  S3_REGION: z
    .string()
    .default('us-east-1')
    .describe('AWS region of the S3 upload bucket.'),

  S3_ACCESS_KEY_ID: z
    .string()
    .optional()
    .describe('S3 access key ID (prefer IAM roles in production).'),

  S3_SECRET_ACCESS_KEY: z
    .string()
    .optional()
    .describe('S3 secret access key (prefer IAM roles in production).'),

  // === Stellar Blockchain ===
  STELLAR_NETWORK: z
    .enum(['testnet', 'mainnet'])
    .default('testnet')
    .describe('Target Stellar network (testnet or mainnet).'),

  STELLAR_SERVICE_URL: z
    .string()
    .default('http://localhost:3002')
    .describe('Base URL used by the API to call the Stellar microservice.'),

  STELLAR_SERVICE_SECRET: z
    .string()
    .optional()
    .describe('Shared HMAC secret authenticating API-to-stellar-service calls and webhooks.'),

  STELLAR_SECRET_KEY: z
    .string()
    .optional()
    .describe('Server-side Stellar signing secret key (never expose to clients).'),

  STELLAR_PLATFORM_PUBLIC_KEY: z
    .string()
    .optional()
    .describe('Stellar public key of the platform settlement account.'),

  SUPPORTED_ASSETS: z
    .string()
    .default('XLM')
    .describe('Comma-separated list of supported Stellar asset codes (e.g. XLM,USDC).'),

  FEDERATION_DOMAIN: z
    .string()
    .optional()
    .describe('Domain name for Stellar federation addresses (user*domain).'),

  DEX_TRADING_ENABLED: z
    .string()
    .optional()
    .describe('Set to true to enable Stellar DEX asset conversion endpoints.'),

  BALANCE_LOW_THRESHOLD: z
    .string()
    .optional()
    .describe('XLM balance warning threshold for the balance monitoring job.'),

  BALANCE_CRITICAL_THRESHOLD: z
    .string()
    .optional()
    .describe('XLM balance critical alert threshold for the balance monitoring job.'),

  // === AI / LLM & Voice Transcription ===
  GEMINI_API_KEY: z
    .string()
    .optional()
    .describe('Google Gemini API key for AI clinical assistance (requires BAA before sending PHI).'),

  GOOGLE_API_KEY: z
    .string()
    .optional()
    .describe('Fallback Google API key alias for Gemini LLM requests.'),

  LLM_MODEL: z
    .string()
    .optional()
    .describe('Override model identifier for the LLM client.'),

  LLM_TIMEOUT_MS: z
    .string()
    .optional()
    .describe('Timeout in milliseconds for outbound LLM requests.'),

  LLM_MAX_ATTEMPTS: z
    .string()
    .optional()
    .describe('Maximum retry attempts for transient LLM request failures.'),

  LLM_BASE_BACKOFF_MS: z
    .string()
    .optional()
    .describe('Base exponential backoff delay in milliseconds between LLM retries.'),

  LLM_MAX_OUTPUT_TOKENS: z
    .string()
    .optional()
    .describe('Maximum token budget for LLM responses.'),

  LLM_TEMPERATURE: z
    .string()
    .optional()
    .describe('Sampling temperature for LLM generation (0.0-1.0).'),

  TRANSCRIPTION_PROVIDER: z
    .enum(['google', 'whisper'])
    .optional()
    .describe('Voice transcription provider for encounter audio to SOAP notes (google or whisper).'),

  GOOGLE_SPEECH_API_KEY: z
    .string()
    .optional()
    .describe('Google Speech-to-Text API key (required when TRANSCRIPTION_PROVIDER=google).'),

  OPENAI_API_KEY: z
    .string()
    .optional()
    .describe('OpenAI API key for Whisper transcription (required when TRANSCRIPTION_PROVIDER=whisper).'),

  TRANSCRIPTION_MAX_AUDIO_BYTES: z
    .string()
    .regex(/^\d+$/, 'TRANSCRIPTION_MAX_AUDIO_BYTES must be a positive integer')
    .optional()
    .describe('Maximum accepted audio upload size in bytes (default 25 MiB).'),

  // === Email, SMS & Notifications ===
  EMAIL_PROVIDER: z
    .enum(['smtp', 'sendgrid'])
    .default('smtp')
    .describe('Email transport provider (smtp or sendgrid).'),

  SMTP_HOST: z
    .string()
    .optional()
    .describe('SMTP server hostname for transactional, notification, and breach emails.'),

  SMTP_PORT: z
    .string()
    .default('587')
    .describe('SMTP server port (e.g. 587 for STARTTLS, 465 for SMTPS).'),

  SMTP_SECURE: z
    .string()
    .default('false')
    .describe('Set to true to use implicit TLS on SMTP connections.'),

  SMTP_USER: z
    .string()
    .optional()
    .describe('SMTP authentication username.'),

  SMTP_PASS: z
    .string()
    .optional()
    .describe('SMTP authentication password.'),

  SMTP_FROM: z
    .string()
    .default('no-reply@health-watchers.app')
    .describe('Default From address for outgoing system emails.'),

  SENDGRID_API_KEY: z
    .string()
    .optional()
    .describe('SendGrid API key when EMAIL_PROVIDER=sendgrid.'),

  SMS_PROVIDER: z
    .string()
    .optional()
    .describe('SMS provider for patient portal OTP delivery (twilio, sns, or mock).'),

  TWILIO_ACCOUNT_SID: z
    .string()
    .optional()
    .describe('Twilio Account SID for SMS notifications, OTP, and Twilio Video.'),

  TWILIO_AUTH_TOKEN: z
    .string()
    .optional()
    .describe('Twilio Auth Token for SMS notifications and OTP.'),

  TWILIO_SMS_FROM: z
    .string()
    .optional()
    .describe('Twilio sender phone number in E.164 format for notification SMS.'),

  TWILIO_PHONE_NUMBER: z
    .string()
    .optional()
    .describe('Twilio sender phone number in E.164 format for portal SMS OTP.'),

  FCM_SERVER_KEY: z
    .string()
    .optional()
    .describe('Firebase Cloud Messaging server key for push notifications.'),

  // === Telehealth & External Integrations ===
  TELEHEALTH_VIDEO_PROVIDER: z
    .enum(['mock', 'twilio', 'zoom'])
    .default('mock')
    .describe('Telehealth video room provider (mock, twilio, or zoom).'),

  TWILIO_API_KEY_SID: z
    .string()
    .optional()
    .describe('Twilio Video API Key SID when TELEHEALTH_VIDEO_PROVIDER=twilio.'),

  DAILY_API_KEY: z
    .string()
    .optional()
    .describe('Daily.co API key for telemedicine video rooms.'),

  FHIR_BASE_URL: z
    .string()
    .optional()
    .describe('Base URL advertised in FHIR R4 Bundle and CapabilityStatement resources.'),

  CLEARINGHOUSE_PROVIDER: z
    .string()
    .optional()
    .describe('Insurance claims clearinghouse adapter (mock or production provider).'),

  CLEARINGHOUSE_SETTLE_MS: z
    .string()
    .optional()
    .describe('Simulated settlement delay in milliseconds for the mock clearinghouse.'),

  // === Background Jobs & Operational Tuning ===
  JOBS_ENABLED: z
    .string()
    .default('true')
    .describe('Enable BullMQ recurring background job schedulers (set false on API-only pods).'),

  JOBS_WORKER_CONCURRENCY: positiveIntString('5').describe(
    'Maximum number of background jobs a single worker process executes concurrently.'
  ),

  IDEMPOTENCY_TTL_SECONDS: positiveIntString('86400').describe(
    'TTL in seconds for payment idempotency key mappings (default 86400 = 24 hours).'
  ),

  HTTP_REQUEST_TIMEOUT_MS: positiveIntString('30000').describe(
    'Default HTTP request timeout in milliseconds.'
  ),

  OUTBOUND_HTTP_TIMEOUT_MS: positiveIntString('5000').describe(
    'Default timeout in milliseconds for outbound HTTP calls.'
  ),

  DB_QUERY_TIMEOUT_MS: positiveIntString('10000').describe(
    'Default MongoDB query timeout in milliseconds.'
  ),

  RETRY_MAX_ATTEMPTS: positiveIntString('3').describe(
    'Maximum retry attempts for transient failures.'
  ),

  RETRY_BASE_DELAY_MS: positiveIntString('500').describe(
    'Base exponential backoff delay in milliseconds.'
  ),

  RETRY_MAX_DELAY_MS: positiveIntString('30000').describe(
    'Maximum exponential backoff delay in milliseconds.'
  ),

  BATCH_SIZE: positiveIntString('100').describe(
    'Default batch size for bulk processing operations.'
  ),

  MAX_BATCH_SIZE: positiveIntString('1000').describe(
    'Upper bound on batch sizes accepted by bulk endpoints.'
  ),

  RATE_LIMIT_WINDOW_MS: positiveIntString('60000').describe(
    'Rate limiting window length in milliseconds.'
  ),

  RATE_LIMIT_MAX_REQUESTS: positiveIntString('100').describe(
    'Maximum requests per window for general API endpoints.'
  ),

  AUTH_RATE_LIMIT_MAX_REQUESTS: positiveIntString('10').describe(
    'Maximum requests per window for authentication endpoints.'
  ),

  // === CDN & Edge Caching ===
  CDN_CACHE_MAX_AGE: z
    .string()
    .optional()
    .describe('Cache-Control max-age in seconds for immutable CDN assets.'),

  CDN_STALE_WHILE_REVALIDATE: z
    .string()
    .optional()
    .describe('Cache-Control stale-while-revalidate window in seconds.'),

  ENABLE_CDN_MONITORING: z
    .string()
    .optional()
    .describe('Set to true to enable periodic CDN health checks.'),

  CDN_MONITORING_INTERVAL: z
    .string()
    .optional()
    .describe('Interval in milliseconds between CDN health checks.'),

  CLOUDFLARE_ACCOUNT_ID: z.string().optional().describe('Cloudflare account ID for CDN health checks.'),
  CLOUDFLARE_API_KEY: z.string().optional().describe('Cloudflare API token for cache invalidation.'),
  CLOUDFLARE_ZONE_ID: z.string().optional().describe('Cloudflare zone ID for CDN cache purging.'),
  CLOUDFRONT_DISTRIBUTION_ID: z
    .string()
    .optional()
    .describe('AWS CloudFront distribution ID for CDN cache invalidation.'),
  FASTLY_API_KEY: z.string().optional().describe('Fastly API token for surrogate-key cache purging.'),
  FASTLY_SERVICE_ID: z.string().optional().describe('Fastly service ID for CDN management.'),
  NEXT_PUBLIC_API_URL: z
    .string()
    .optional()
    .describe('Public API base URL (shared with web frontend; used by CDN/scheduler helpers).'),
  NEXT_PUBLIC_CDN_URL: z
    .string()
    .optional()
    .describe('Public CDN origin URL (shared with web frontend).'),
  NEXT_PUBLIC_CDN_PROVIDER: z
    .enum(['cloudflare', 'cloudfront', 'fastly', 'custom'])
    .optional()
    .describe('Public CDN provider identifier (shared with web frontend).'),
  NEXT_PUBLIC_APP_VERSION: z
    .string()
    .optional()
    .describe('Public application version string (shared with web frontend).'),

  // === Logging, Tracing & Metrics ===
  LOG_LEVEL: z
    .enum(['debug', 'info', 'warn', 'error'])
    .default('info')
    .describe('Minimum Pino structured log level.'),

  SENTRY_DSN: z
    .string()
    .url()
    .optional()
    .describe('Sentry DSN for server-side error tracking and performance monitoring.'),

  METRICS_USERNAME: z
    .string()
    .optional()
    .describe('HTTP Basic Auth username protecting GET /metrics.'),

  METRICS_PASSWORD: z
    .string()
    .optional()
    .describe('HTTP Basic Auth password protecting GET /metrics.'),

  METRICS_ALLOWED_IPS: z
    .string()
    .optional()
    .describe('Comma-separated IP allowlist permitted to scrape GET /metrics.'),

  OTEL_EXPORTER_OTLP_ENDPOINT: z
    .string()
    .optional()
    .describe('OpenTelemetry OTLP HTTP collector endpoint (leave blank to disable OTLP export).'),

  OTEL_SAMPLING_RATE: z
    .string()
    .optional()
    .describe('Fraction of requests to trace (0.0-1.0; defaults to 1.0 in dev, 0.1 in prod).'),
});

export type ApiEnv = z.infer<typeof apiEnvSchema>;
