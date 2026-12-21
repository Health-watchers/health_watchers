import { test, expect } from '@playwright/test';

function makeUnsignedJwt(payload: Record<string, unknown>): string {
  const header = Buffer.from(JSON.stringify({ alg: 'HS256', typ: 'JWT' })).toString('base64url');
  const body = Buffer.from(JSON.stringify(payload)).toString('base64url');
  return `${header}.${body}.e2e-signature`;
}

test.describe('Settings Webhooks & API Keys cookie auth (#1806)', () => {
  test.beforeEach(async ({ context, baseURL }) => {
    const origin = baseURL ?? 'http://localhost:3000';
    const adminJwt = makeUnsignedJwt({
      sub: 'e2e-admin',
      role: 'CLINIC_ADMIN',
      onboardingCompleted: true,
    });

    await context.addCookies([
      {
        name: 'accessToken',
        value: adminJwt,
        url: origin,
        httpOnly: true,
        sameSite: 'Lax',
      },
      {
        name: 'csrf-token',
        value: 'e2e-csrf-token',
        url: origin,
        httpOnly: false,
        sameSite: 'Lax',
      },
    ]);
  });

  test('lists, creates, and deletes a webhook using cookie credentials + CSRF header', async ({
    page,
  }) => {
    const webhooks: Array<Record<string, unknown>> = [];

    await page.route('**/api/v1/webhooks/stats/overview', async (route) => {
      expect(route.request().headers()['authorization']).toBeUndefined();
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          status: 'success',
          data: {
            totalWebhooks: webhooks.length,
            activeWebhooks: webhooks.length,
            deliveries: { delivered: 0, pending: 0, failed: 0, dead: 0 },
          },
        }),
      });
    });

    await page.route('**/api/v1/webhooks', async (route) => {
      const req = route.request();
      expect(req.headers()['authorization']).toBeUndefined();

      if (req.method() === 'GET') {
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({ status: 'success', data: webhooks }),
        });
        return;
      }

      if (req.method() === 'POST') {
        expect(req.headers()['x-csrf-token']).toBe('e2e-csrf-token');
        const body = req.postDataJSON() as { url: string; events: string[] };
        const created = {
          id: 'wh-e2e-1',
          url: body.url,
          events: body.events,
          isActive: true,
          createdAt: new Date().toISOString(),
        };
        webhooks.push(created);
        await route.fulfill({
          status: 201,
          contentType: 'application/json',
          body: JSON.stringify({ status: 'success', data: created }),
        });
      }
    });

    await page.route('**/api/v1/webhooks/wh-e2e-1/deliveries', async (route) => {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ status: 'success', data: [] }),
      });
    });

    await page.route('**/api/v1/webhooks/wh-e2e-1', async (route) => {
      if (route.request().method() === 'DELETE') {
        expect(route.request().headers()['authorization']).toBeUndefined();
        expect(route.request().headers()['x-csrf-token']).toBe('e2e-csrf-token');
        webhooks.length = 0;
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({ status: 'success' }),
        });
      }
    });

    page.on('dialog', (dialog) => dialog.accept());

    await page.goto('/settings');
    const newWebhookBtn = page.getByRole('button', { name: /\+ New Webhook/i });
    await expect(newWebhookBtn).toBeVisible();
    await newWebhookBtn.click();

    await page.getByPlaceholder('https://your-server.com/webhook').fill('https://hooks.example.com/hw');
    await page.getByRole('button', { name: 'payment.confirmed' }).click();
    await page.getByRole('button', { name: 'Create Webhook' }).click();

    await expect(page.getByText('https://hooks.example.com/hw')).toBeVisible();

    await page.getByRole('button', { name: 'Details' }).click();
    await page.getByRole('button', { name: 'Delete Webhook' }).click();
    await expect(page.getByText('https://hooks.example.com/hw')).not.toBeVisible();
  });

  test('lists, creates, and revokes an API key using cookie credentials + CSRF header', async ({
    page,
  }) => {
    const keys: Array<Record<string, unknown>> = [];

    await page.route('**/api/v1/api-keys', async (route) => {
      const req = route.request();
      expect(req.headers()['authorization']).toBeUndefined();

      if (req.method() === 'GET') {
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({ status: 'success', data: keys }),
        });
        return;
      }

      if (req.method() === 'POST') {
        expect(req.headers()['x-csrf-token']).toBe('e2e-csrf-token');
        const body = req.postDataJSON() as { name: string; scopes: string[] };
        const created = {
          _id: 'key-e2e-1',
          id: 'key-e2e-1',
          name: body.name,
          prefix: 'abc12345',
          key: 'hw_abc12345_secretvalue',
          scopes: body.scopes,
          isActive: true,
          createdAt: new Date().toISOString(),
        };
        keys.push(created);
        await route.fulfill({
          status: 201,
          contentType: 'application/json',
          body: JSON.stringify({ status: 'success', data: created }),
        });
      }
    });

    await page.route('**/api/v1/api-keys/key-e2e-1', async (route) => {
      if (route.request().method() === 'DELETE') {
        expect(route.request().headers()['authorization']).toBeUndefined();
        expect(route.request().headers()['x-csrf-token']).toBe('e2e-csrf-token');
        keys.length = 0;
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({ status: 'success' }),
        });
      }
    });

    page.on('dialog', (dialog) => dialog.accept());

    await page.goto('/settings');
    const newKeyBtn = page.getByRole('button', { name: /\+ New API Key/i });
    await expect(newKeyBtn).toBeVisible();
    await newKeyBtn.click();

    await page.getByPlaceholder('e.g. Lab System Integration').fill('Lab Integration');
    await page.getByRole('button', { name: 'patients:read' }).click();
    await page.getByRole('button', { name: 'Generate API Key' }).click();

    await expect(page.getByText('hw_abc12345_secretvalue')).toBeVisible();
    await expect(page.getByText('Lab Integration')).toBeVisible();

    await page.getByRole('button', { name: 'Revoke' }).click();
    await expect(page.getByText('Lab Integration')).not.toBeVisible();
  });
});
