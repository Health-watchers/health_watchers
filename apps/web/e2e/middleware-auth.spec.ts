import { test, expect } from '@playwright/test';

function makeUnsignedJwt(payload: Record<string, unknown>): string {
  const header = Buffer.from(JSON.stringify({ alg: 'HS256', typ: 'JWT' })).toString('base64url');
  const body = Buffer.from(JSON.stringify(payload)).toString('base64url');
  return `${header}.${body}.e2e-signature`;
}

test.describe('Middleware auth & role gating (#1808)', () => {
  test('unauthenticated user visiting /patients is redirected to /login', async ({ page }) => {
    await page.goto('/patients');
    await expect(page).toHaveURL(/\/login\?returnTo=%2Fpatients/);
  });

  test('DOCTOR visiting /settings receives 403 Forbidden', async ({ context, page, baseURL }) => {
    const origin = baseURL ?? 'http://localhost:3000';
    const doctorJwt = makeUnsignedJwt({
      sub: 'e2e-doctor',
      role: 'DOCTOR',
      onboardingCompleted: true,
    });

    await context.addCookies([
      {
        name: 'accessToken',
        value: doctorJwt,
        url: origin,
        httpOnly: true,
        sameSite: 'Lax',
      },
    ]);

    const response = await page.goto('/settings');
    expect(response?.status()).toBe(403);
  });

  test('portal user visiting staff routes is redirected to /portal/dashboard', async ({
    context,
    page,
    baseURL,
  }) => {
    const origin = baseURL ?? 'http://localhost:3000';
    const portalJwt = makeUnsignedJwt({
      sub: 'e2e-patient',
      role: 'PATIENT',
    });

    await context.addCookies([
      {
        name: 'portalAccessToken',
        value: portalJwt,
        url: origin,
        httpOnly: true,
        sameSite: 'Lax',
      },
    ]);

    await page.goto('/patients');
    await expect(page).toHaveURL(/\/portal\/dashboard/);
  });
});
