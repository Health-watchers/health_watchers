import dotenv from 'dotenv';
import path from 'path';
import { stellarConfigSchema } from './config.schema';

export { stellarConfigSchema } from './config.schema';

if (process.env.NODE_ENV !== 'production') {
  dotenv.config({ path: path.resolve(__dirname, '../../../.env') });
}

// ── Validation ──────────────────────────────────────────────────────

const parsed = stellarConfigSchema.safeParse(process.env);

if (!parsed.success) {
  const errors = parsed.error.issues
    .map((i) => `  - ${i.path.join('.')}: ${i.message}`)
    .join('\n');
  console.error(`FATAL: Stellar service configuration is invalid:\n${errors}`);
  process.exit(1);
}

const cfg = parsed.data;

// Mainnet safety: MAINNET_CONFIRMED must be true when using mainnet Horizon URLs.
const isMainnet = cfg.STELLAR_NETWORK === 'mainnet';
const customHorizonUrls = cfg.STELLAR_HORIZON_URLS?.split(',')
  .map((u) => u.trim())
  .filter(Boolean);
const usesMainnetHorizon =
  isMainnet && (!customHorizonUrls || customHorizonUrls.some((u) => u.includes('stellar.org')));

if (usesMainnetHorizon && !cfg.MAINNET_CONFIRMED) {
  console.error(
    "FATAL: MAINNET_CONFIRMED must be 'true' when STELLAR_NETWORK=mainnet and mainnet Horizon URLs are used."
  );
  process.exit(1);
}

// ── Exported config ─────────────────────────────────────────────────

function getHorizonUrls(): string[] {
  if (customHorizonUrls && customHorizonUrls.length > 0) return customHorizonUrls;
  if (isMainnet) {
    return ['https://horizon.stellar.org', 'https://horizon.stellar.lobstr.co'];
  }
  return ['https://horizon-testnet.stellar.org', 'https://horizon.stellar.lobstr.co/testnet'];
}

export const stellarConfig = {
  nodeEnv: cfg.NODE_ENV,
  serviceName: cfg.SERVICE_NAME,
  logLevel: cfg.LOG_LEVEL,
  packageVersion: process.env.npm_package_version ?? '1.0.0',
  network: cfg.STELLAR_NETWORK,
  mainnetConfirmed: cfg.MAINNET_CONFIRMED,
  dryRun: cfg.STELLAR_DRY_RUN,
  maxTransactionXlm: parseFloat(cfg.STELLAR_MAX_TRANSACTION_XLM),
  port: cfg.STELLAR_PORT || cfg.STELLAR_SERVICE_PORT || '3002',
  platformPublicKey: cfg.STELLAR_PLATFORM_PUBLIC_KEY,
  stellarSecretKey: cfg.STELLAR_SECRET_KEY,
  apiUrl: cfg.API_URL,
  sharedSecret: cfg.STELLAR_SERVICE_SECRET,
  horizonUrl: isMainnet ? 'https://horizon.stellar.org' : 'https://horizon-testnet.stellar.org',
  horizonUrls: getHorizonUrls(),
  horizonTimeoutMs: parseInt(cfg.STELLAR_HORIZON_TIMEOUT_MS, 10),
  maxRetries: parseInt(cfg.STELLAR_MAX_RETRIES, 10),
  retryDelayMs: parseInt(cfg.STELLAR_RETRY_DELAY_MS, 10),
  batchSize: parseInt(cfg.STELLAR_BATCH_SIZE, 10),
  sorobanRpcUrl: cfg.SOROBAN_RPC_URL ?? '',
  hotSignerStorageDir: cfg.HOT_SIGNER_STORAGE_DIR,
  hotSignerRequiredApprovals: Number(cfg.HOT_SIGNER_REQUIRED_APPROVALS),
  metricsUsername: cfg.METRICS_USERNAME,
  metricsPassword: cfg.METRICS_PASSWORD ?? '',
  otelEndpoint: cfg.OTEL_EXPORTER_OTLP_ENDPOINT,
  otelSamplingRate: cfg.OTEL_SAMPLING_RATE,
};
