/**
 * Canonical Zod schema for stellar-service environment variables.
 *
 * Side-effect-free so `scripts/generate-env-docs.mjs` can import/parse it
 * alongside `apps/api/src/config/env.schema.ts` and `apps/web/src/lib/env.schema.ts`.
 */
import { z } from 'zod';

export const stellarConfigSchema = z.object({
  // === Stellar Service Configuration ===
  NODE_ENV: z
    .enum(['development', 'production', 'test'])
    .default('development')
    .describe('Node.js runtime environment for the Stellar microservice.'),

  SERVICE_NAME: z
    .string()
    .default('stellar-service')
    .describe('Service identifier attached to structured logs and traces.'),

  LOG_LEVEL: z
    .enum(['debug', 'info', 'warn', 'error'])
    .default('info')
    .describe('Minimum Pino log level for stellar-service.'),

  STELLAR_PORT: z
    .string()
    .default('3002')
    .describe('Port the Stellar microservice listens on (default 3002).'),

  STELLAR_SERVICE_PORT: z
    .string()
    .optional()
    .describe('Legacy fallback alias for STELLAR_PORT.'),

  STELLAR_NETWORK: z
    .enum(['mainnet', 'testnet'])
    .default('testnet')
    .describe('Stellar network target (testnet or mainnet).'),

  MAINNET_CONFIRMED: z
    .string()
    .transform((v) => v === 'true')
    .default('false')
    .describe('Safety gate — must be true when STELLAR_NETWORK=mainnet with mainnet Horizon URLs.'),

  STELLAR_DRY_RUN: z
    .string()
    .transform((v) => v === 'true')
    .default('false')
    .describe('When true, simulate Stellar transactions without submitting to Horizon.'),

  STELLAR_MAX_TRANSACTION_XLM: z
    .string()
    .default('1000')
    .describe('Maximum XLM amount permitted in a single transaction.'),

  STELLAR_PLATFORM_PUBLIC_KEY: z
    .string()
    .default('')
    .describe('Stellar public key of the platform settlement account.'),

  STELLAR_SECRET_KEY: z
    .string()
    .min(1, 'STELLAR_SECRET_KEY is required')
    .describe('Server-side Stellar signing secret key (required; never expose to clients).'),

  API_URL: z
    .string()
    .url()
    .default('http://localhost:3001')
    .describe('Base URL of the API server for posting confirmed payment webhooks.'),

  STELLAR_SERVICE_SECRET: z
    .string()
    .min(1, 'STELLAR_SERVICE_SECRET is required')
    .describe('Shared HMAC secret authenticating API and stellar-service communication.'),

  STELLAR_HORIZON_URLS: z
    .string()
    .optional()
    .describe('Optional comma-separated custom Horizon server URLs for failover.'),

  STELLAR_HORIZON_TIMEOUT_MS: z
    .string()
    .default('30000')
    .describe('Timeout in milliseconds for Horizon API requests.'),

  STELLAR_MAX_RETRIES: z
    .string()
    .default('3')
    .describe('Maximum retry attempts for transient Horizon failures.'),

  STELLAR_RETRY_DELAY_MS: z
    .string()
    .default('1000')
    .describe('Base delay in milliseconds between Horizon retry attempts.'),

  STELLAR_BATCH_SIZE: z
    .string()
    .default('50')
    .describe('Maximum payments submitted in a single Stellar batch transaction.'),

  SOROBAN_RPC_URL: z
    .string()
    .optional()
    .describe('Soroban RPC endpoint URL used for escrow smart contract calls.'),

  HOT_SIGNER_STORAGE_DIR: z
    .string()
    .optional()
    .describe('Directory storing hot/cold wallet multi-sig approval state.'),

  HOT_SIGNER_REQUIRED_APPROVALS: z
    .string()
    .default('2')
    .describe('Minimum multi-sig approvals required for cold-wallet sweeps.'),

  METRICS_USERNAME: z
    .string()
    .optional()
    .describe('HTTP Basic Auth username protecting stellar-service /metrics.'),

  METRICS_PASSWORD: z
    .string()
    .optional()
    .describe('HTTP Basic Auth password protecting stellar-service /metrics.'),

  OTEL_EXPORTER_OTLP_ENDPOINT: z
    .string()
    .optional()
    .describe('OpenTelemetry OTLP collector endpoint for stellar-service traces.'),

  OTEL_SAMPLING_RATE: z
    .string()
    .optional()
    .describe('Fraction of stellar-service requests to trace (0.0-1.0).'),
});

export type StellarEnv = z.infer<typeof stellarConfigSchema>;
