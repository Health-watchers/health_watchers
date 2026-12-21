/**
 * Canonical Zod schemas for Next.js web application environment variables.
 *
 * Side-effect-free so `scripts/generate-env-docs.mjs` can generate
 * `.env.example` and `docs/ENV_REFERENCE.md` directly from these schemas.
 */
import { z } from 'zod';

export const webPublicEnvSchema = z.object({
  // === Web Frontend (Public — exposed to browser) ===
  NEXT_PUBLIC_API_URL: z
    .string()
    .default('http://localhost:3001')
    .describe('Base URL of the Health Watchers REST API consumed by the browser.'),

  NEXT_PUBLIC_STELLAR_NETWORK: z
    .enum(['testnet', 'mainnet'])
    .default('testnet')
    .describe('Stellar network displayed in the web UI for explorer links and payment badges.'),

  NEXT_PUBLIC_CDN_URL: z
    .string()
    .optional()
    .describe('Optional CDN origin URL for static assets (empty serves from same origin).'),

  NEXT_PUBLIC_CDN_PROVIDER: z
    .enum(['cloudflare', 'cloudfront', 'fastly', 'custom'])
    .default('custom')
    .describe('CDN provider identifier used for asset URL formatting.'),

  NEXT_PUBLIC_SUPPORT_EMAIL: z
    .string()
    .optional()
    .describe('Support email address displayed on error pages and help dialogs.'),

  NEXT_PUBLIC_APP_VERSION: z
    .string()
    .default('latest')
    .describe('Application release version string used for cache-busting and diagnostics.'),

  NEXT_PUBLIC_SENTRY_DSN: z
    .string()
    .url()
    .optional()
    .describe('Browser Sentry DSN for frontend error monitoring (PHI scrubbed before send).'),
});

export const webServerEnvSchema = z.object({
  // === Web Frontend (Server-only) ===
  NEXT_TELEMETRY_DISABLED: z
    .string()
    .default('1')
    .describe('Disable Next.js anonymous build/runtime telemetry (1 = disabled).'),

  CDN_API_KEY: z
    .string()
    .optional()
    .describe('Server-only CDN API key for cache invalidation (never expose to browser).'),
});

export type WebPublicEnv = z.infer<typeof webPublicEnvSchema>;
export type WebServerEnv = z.infer<typeof webServerEnvSchema>;
