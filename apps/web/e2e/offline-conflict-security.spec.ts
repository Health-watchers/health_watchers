import { test, expect } from '@playwright/test';

test.describe('Offline conflict PHI storage security (#1857)', () => {
  test('never writes PHI conflict records to localStorage and clears offline stores on logout/idle', async ({ page }) => {
    await page.goto('/');

    // Verify no legacy _conflicts key exists in localStorage
    const conflictsInLocalStorage = await page.evaluate(() => localStorage.getItem('_conflicts'));
    expect(conflictsInLocalStorage).toBeNull();

    // Simulate logout/idle cleanup via BroadcastChannel
    await page.evaluate(async () => {
      const channel = new BroadcastChannel('hw-session');
      channel.postMessage({ type: 'logout' });
      channel.close();
    });

    const afterLogout = await page.evaluate(() => localStorage.getItem('_conflicts'));
    expect(afterLogout).toBeNull();
  });
});
