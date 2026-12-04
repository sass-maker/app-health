import { expect, test } from '@playwright/test';
import { receivedFixture } from './received-fixture';

for (const width of [390, 768, 1440]) {
  test(`edge-counted public successes at ${width}px`, async ({ page }) => {
    await page.setViewportSize({ width, height: 1000 });
    await receivedFixture(page, 'endpoints');
    await page.route('**/v1/endpoints?**', (route) =>
      route.fulfill({
        json: {
          refreshed_at: Date.now(),
          window: '15m',
          endpoints: [
            {
              method: 'GET',
              route: '/products/:id',
              request_count: 20,
              error_count: 20,
              error_rate: 1,
              p50_ms: 5,
              p95_ms: 20,
              last_seen: Date.now(),
              health_state: 'insufficient-data',
              successes_at_edge: true,
            },
          ],
        },
      }),
    );
    await page.goto('/app?demo=populated#backend');
    await expect(
      page.getByText('20 captured 5xx', { exact: true }).filter({ visible: true }),
    ).toBeVisible();
    await expect(
      page.getByText('successes counted at edge', { exact: true }).filter({ visible: true }),
    ).toBeVisible();
    await expect(page.getByText('100.0%', { exact: true })).toHaveCount(0);
    await page.getByRole('tab', { name: 'diagnostics' }).click();
    await expect(page.getByText('the complete accepted shape')).toBeVisible();
  });
}
