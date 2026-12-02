// Runs on both desktop and mobile: the page loads, says the right thing, and fits.
import { test, expect, openDashboard } from './helpers.js';

test('loads the sample data and leads with what needs attention', async ({ page }) => {
  await openDashboard(page);
  await expect(page).toHaveTitle('Service Health');
  await expect(page.locator('#dataset-chip')).toHaveText('Sample data');
  await expect(page.locator('#subtitle')).toHaveText('8 services · Oct 1 – Oct 30, 2026');

  await expect(page.locator('#briefing-heading')).toHaveText('search needs attention');
  await expect(page.locator('#briefing-text')).toContainText('since Oct 21');
  await expect(page.locator('#briefing-text')).toContainText('The other 7 services are normal');
  await expect(page.locator('#health-ring')).toHaveAttribute('aria-label', '7 of 8 services healthy');
  await expect(page.locator('#health-strip button')).toHaveCount(8);

  await expect(page.locator('.kpi-value')).toHaveText(['0.38%', '1.5M', '$16.7K', '$380.23']);
  await expect(page.locator('#insights .insight')).toHaveCount(2);
  await expect(page.locator('.mini')).toHaveCount(8);
  await expect(page.locator('#service-table tbody tr')).toHaveCount(8);
  await expect(page.locator('#records-count')).toHaveText('Showing 50 of 239 rows, newest first');
  await expect(page.locator('#notes .note')).toHaveCount(6);
});

test('nothing overflows the viewport sideways', async ({ page }) => {
  await openDashboard(page);
  const { scrollWidth, clientWidth } = await page.evaluate(() => ({
    scrollWidth: document.documentElement.scrollWidth,
    clientWidth: document.documentElement.clientWidth,
  }));
  expect(scrollWidth).toBeLessThanOrEqual(clientWidth);
});
