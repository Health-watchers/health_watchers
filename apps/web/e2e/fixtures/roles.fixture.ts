import { test as base, expect, type Page } from '@playwright/test';
import { LoginPage } from '../pages/LoginPage';
import { PortalLoginPage } from '../pages/portal/PortalLoginPage';
import {
  balanceResponse,
  confirmPaymentResponse,
  createIntentResponse,
  fundResponse,
} from './stellar-api.fixture';

export interface RoleCredentials {
  email: string;
  password: string;
  mfaCode?: string;
}

/**
 * Default credentials matching `scripts/seed.ts`.
 * Environment variables override defaults in CI / staging environments.
 */
export const SEEDED_ROLES = {
  doctor: {
    email: process.env.E2E_DOCTOR_EMAIL || 'doctor@seed.dev',
    password: process.env.E2E_DOCTOR_PASSWORD || 'Seed@1234!',
    mfaCode: process.env.E2E_DOCTOR_MFA_CODE || '123456',
  },
  clinicAdmin: {
    email: process.env.E2E_ADMIN_EMAIL || 'clinicadmin@seed.dev',
    password: process.env.E2E_ADMIN_PASSWORD || 'Seed@1234!',
    mfaCode: process.env.E2E_ADMIN_MFA_CODE || '123456',
  },
  superAdmin: {
    email: process.env.E2E_SUPERADMIN_EMAIL || 'superadmin@seed.dev',
    password: process.env.E2E_SUPERADMIN_PASSWORD || 'Seed@1234!',
    mfaCode: process.env.E2E_SUPERADMIN_MFA_CODE || '123456',
  },
  portalPatient: {
    email: process.env.E2E_PATIENT_EMAIL || 'alice.johnson@seed.dev',
    password: process.env.E2E_PATIENT_PASSWORD || 'Seed@1234!',
    mfaCode: process.env.E2E_PATIENT_MFA_CODE || '123456',
  },
} as const satisfies Record<string, RoleCredentials>;

/**
 * Signs in a staff user via the UI and handles an optional MFA challenge if
 * the account has 2FA enabled.
 */
export async function loginStaff(page: Page, creds: RoleCredentials): Promise<void> {
  const loginPage = new LoginPage(page);
  await loginPage.goto();
  await loginPage.login(creds.email, creds.password);

  const otpInput = page.getByLabel(/one.?time.?code|otp|authenticator|verification.?code|mfa/i);
  const mfaVisible = await otpInput.isVisible({ timeout: 2_000 }).catch(() => false);
  if (mfaVisible && creds.mfaCode) {
    await otpInput.fill(creds.mfaCode);
    await page.getByRole('button', { name: /verify|confirm|continue|submit/i }).click();
  }

  await expect(page).not.toHaveURL(/\/login/);
}

/**
 * Intercepts Stellar testnet BFF endpoints with deterministic fixture payloads
 * so E2E payment tests never depend on external Horizon / Friendbot uptime.
 */
export async function mockStellarTestnetRoutes(page: Page): Promise<void> {
  await page.route('**/api/payments/balance**', async (route) => {
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify(balanceResponse),
    });
  });

  await page.route('**/api/payments/fund**', async (route) => {
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify(fundResponse),
    });
  });

  await page.route('**/api/payments/intent**', async (route) => {
    await route.fulfill({
      status: 201,
      contentType: 'application/json',
      body: JSON.stringify(createIntentResponse),
    });
  });

  await page.route('**/api/**/payments/**/confirm**', async (route) => {
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify(confirmPaymentResponse),
    });
  });
}

export interface RoleFixtures {
  doctorPage: Page;
  clinicAdminPage: Page;
  portalPage: Page;
}

export const test = base.extend<RoleFixtures>({
  doctorPage: async ({ browser }, use) => {
    const context = await browser.newContext();
    const page = await context.newPage();
    await loginStaff(page, SEEDED_ROLES.doctor);
    await use(page);
    await context.close();
  },

  clinicAdminPage: async ({ browser }, use) => {
    const context = await browser.newContext();
    const page = await context.newPage();
    await loginStaff(page, SEEDED_ROLES.clinicAdmin);
    await use(page);
    await context.close();
  },

  portalPage: async ({ browser }, use) => {
    const context = await browser.newContext();
    const page = await context.newPage();
    const portalLogin = new PortalLoginPage(page);
    await portalLogin.goto();
    await portalLogin.login(SEEDED_ROLES.portalPatient.email, SEEDED_ROLES.portalPatient.password);
    await use(page);
    await context.close();
  },
});

export { expect };
