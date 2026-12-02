// Period presets, custom ranges, service filter, reset.
import { test, expect, openDashboard, settled } from './helpers.js';

const pressed = (page) => page.locator('[data-preset][aria-pressed="true"]');
const setDate = async (page, id, value) => {
  await page.locator(`#${id}`).fill(value);
  await page.locator(`#${id}`).dispatchEvent('change');
  await settled(page);
};

test('defaults to the whole data window', async ({ page }) => {
  await openDashboard(page);
  await expect(pressed(page)).toHaveText('All');
  await expect(page.locator('#comparison-note')).toContainText('Oct 1 – Oct 30 (30 days)');
});

test('7-day preset narrows totals but still judges trends against full history', async ({ page }) => {
  await openDashboard(page);
  await page.getByRole('button', { name: '7 days' }).click();
  await settled(page);
  await expect(pressed(page)).toHaveText('7 days');
  await expect(page).toHaveURL(/from=2026-10-24/);
  await expect(page.locator('#comparison-note')).toContainText('Oct 24 – Oct 30 (7 days)');
  // Regression: short windows used to flag healthy services because of a weekend dip.
  await expect(page.locator('#briefing-heading')).toHaveText('search needs attention');
  await expect(page.locator('#health-ring')).toHaveAttribute('aria-label', '7 of 8 services healthy');
});

test('14-day preset', async ({ page }) => {
  await openDashboard(page);
  await page.getByRole('button', { name: '14 days' }).click();
  await settled(page);
  await expect(page.locator('#from')).toHaveValue('2026-10-17');
  await expect(pressed(page)).toHaveText('14 days');
});

test('typing a custom range selects "Custom" and updates everything', async ({ page }) => {
  await openDashboard(page);
  await setDate(page, 'from', '2026-10-05');
  await setDate(page, 'to', '2026-10-25');
  await expect(pressed(page)).toHaveText('Custom');
  await expect(page).toHaveURL(/from=2026-10-05&to=2026-10-25/);
  await expect(page.locator('#comparison-note')).toContainText('Oct 5 – Oct 25 (21 days)');
  await expect(page.locator('#records-count')).toHaveText(/of 167 rows/);
});

test('the "Custom" button hands focus to the date fields', async ({ page }) => {
  await openDashboard(page);
  await page.getByRole('button', { name: 'Custom' }).click();
  await expect(page.locator('#from')).toBeFocused();
});

test('negative: "from" after "to" is corrected instead of erroring', async ({ page }) => {
  await openDashboard(page);
  await setDate(page, 'to', '2026-10-10');
  await setDate(page, 'from', '2026-10-20'); // later than "to"
  await expect(page.locator('#from')).toHaveValue('2026-10-20');
  await expect(page.locator('#to')).toHaveValue('2026-10-20');
  await expect(page.locator('#error')).toBeHidden();
});

test('negative: dates typed outside the data are clamped', async ({ page }) => {
  await openDashboard(page);
  await setDate(page, 'from', '2026-09-01');
  await expect(page.locator('#from')).toHaveValue('2026-10-01');
  await setDate(page, 'to', '2026-12-31');
  await expect(page.locator('#to')).toHaveValue('2026-10-30');
});

test('negative: a period too short for trends explains why instead of guessing', async ({ page }) => {
  await openDashboard(page);
  await setDate(page, 'to', '2026-10-10');
  await expect(page.locator('#briefing-heading')).toHaveText('Not enough history to judge trends yet');
  await expect(page.locator('#insights')).toContainText('needs 14 days');
  await expect(page.locator('.mini .badge')).toHaveCount(0);
});

test('service filter: pick one service', async ({ page }) => {
  await openDashboard(page);
  await page.locator('#service-dropdown summary').click();
  await page.getByRole('button', { name: 'Clear' }).click();
  await page.getByRole('checkbox', { name: /ledger/ }).check();
  await settled(page);
  await expect(page.locator('#services-summary')).toHaveText('ledger');
  await expect(page.locator('.mini')).toHaveCount(1);
  await expect(page.locator('#briefing-heading')).toHaveText('All clear: every service is within its normal range');
  await expect(page).toHaveURL(/services=ledger/);
  await page.keyboard.press('Escape');
  await expect(page.locator('#service-dropdown')).not.toHaveAttribute('open', '');
});

test('negative: no services selected shows a clear empty state', async ({ page }) => {
  await openDashboard(page);
  await page.locator('#service-dropdown summary').click();
  await page.getByRole('button', { name: 'Clear' }).click();
  await settled(page);
  await expect(page.locator('#services-summary')).toHaveText('None selected');
  await expect(page.locator('#briefing-heading')).toHaveText('No services selected');
  await expect(page.locator('#service-table tbody')).toHaveText('No services selected.');
  await expect(page.locator('#records-table tbody')).toHaveText('No services selected.');
  await page.getByRole('button', { name: 'Select all' }).click();
  await expect(page.locator('#services-summary')).toHaveText('All services');
});

test('reset restores every filter', async ({ page }) => {
  await openDashboard(page, '?services=search&from=2026-10-20&metric=cost&q=x');
  await page.getByRole('button', { name: 'Reset' }).click();
  await settled(page);
  await expect(page).toHaveURL(/\/$/);
  await expect(page.locator('.mini')).toHaveCount(8);
  await expect(page.getByRole('searchbox', { name: 'Search records' })).toHaveValue('');
  await expect(page.getByRole('radio', { name: 'p95 latency' })).toHaveAttribute('aria-checked', 'true');
});
