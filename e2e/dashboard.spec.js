// Reading the dashboard: insights, charts, tables, records, data notes, deep links.
import { test, expect, openDashboard, settled } from './helpers.js';

test.describe('insights and charts', () => {
  test('"View chart" switches metric and focuses the flagged service', async ({ page }) => {
    await openDashboard(page);
    await page.getByRole('button', { name: 'View chart' }).nth(1).click(); // the error-rate insight
    await expect(page.locator('#metric-switch [data-metric="errorRate"]')).toHaveAttribute('aria-checked', 'true');
    const card = page.locator('.mini[data-service="search"]');
    await expect(card).toHaveClass(/is-focused/);
    await expect(card.locator('.mini-chart')).toBeFocused();
    await expect(page).toHaveURL(/metric=errorRate/);
  });

  test('a status pill jumps to that service’s chart', async ({ page }) => {
    await openDashboard(page);
    await page.locator('#health-strip button[data-service="ledger"]').click();
    await expect(page.locator('.mini[data-service="ledger"]')).toHaveClass(/is-focused/);
  });

  test('hovering a chart shows that day’s value', async ({ page }) => {
    await openDashboard(page);
    const chart = page.locator('.mini[data-service="search"] .mini-chart');
    await chart.scrollIntoViewIfNeeded();
    const box = await chart.boundingBox();
    await page.mouse.move(box.x + box.width - 7, box.y + box.height / 2); // last day
    await expect(page.locator('#tooltip')).toBeVisible();
    await expect(page.locator('#tooltip')).toContainText('Oct 30');
    await expect(page.locator('#tooltip')).toContainText('1,389 ms');
    await page.mouse.move(0, 0);
    await expect(page.locator('#tooltip')).toBeHidden();
  });

  test('charts are readable from the keyboard, including missing days', async ({ page }) => {
    await openDashboard(page);
    const chart = page.locator('.mini[data-service="web-gateway"] .mini-chart');
    await chart.focus();
    await page.keyboard.press('End');
    await expect(page.locator('#chart-live')).toHaveText('Oct 30: 49 ms');
    for (let i = 0; i < 11; i++) await page.keyboard.press('ArrowLeft');
    await expect(page.locator('#chart-live')).toHaveText('Oct 19: no data'); // the mislabelled day stays a gap
    await page.keyboard.press('Home');
    await expect(page.locator('#chart-live')).toContainText('Oct 1:');
  });

  test('the metric switch changes every chart', async ({ page }) => {
    await openDashboard(page);
    const searchValue = page.locator('.mini[data-service="search"] .mini-value');
    await expect(searchValue).toContainText('1,102 ms');
    await page.getByRole('radio', { name: 'Cost' }).click();
    await expect(searchValue).toContainText('$');
    await page.getByRole('radio', { name: 'Cost' }).press('ArrowRight'); // wraps to p95
    await expect(page.getByRole('radio', { name: 'p95 latency' })).toHaveAttribute('aria-checked', 'true');
  });
});

test.describe('service comparison table', () => {
  test('sorts by a column and reports the order to assistive tech', async ({ page }) => {
    await openDashboard(page);
    const header = page.locator('th[data-sort="requests"]');
    await header.getByRole('button').click();
    await expect(header).toHaveAttribute('aria-sort', 'descending');
    await expect(page.locator('#service-table tbody tr').first()).toContainText('web-gateway');
    await header.getByRole('button').click();
    await expect(header).toHaveAttribute('aria-sort', 'ascending');
    await expect(page.locator('#service-table tbody tr').first()).toContainText('reports');
  });

  test('status sort puts the critical service first by default', async ({ page }) => {
    await openDashboard(page);
    await expect(page.locator('#service-table tbody tr').first()).toContainText('search');
    await expect(page.locator('#service-table tbody tr').first()).toContainText('Critical');
  });
});

test.describe('daily records', () => {
  test('search finds rows by data flag, service or date', async ({ page }) => {
    await openDashboard(page);
    const search = page.getByRole('searchbox', { name: 'Search records' });
    await search.fill('missing-p95');
    await expect(page.locator('#records-count')).toHaveText('Showing 2 of 2 rows, newest first matching “missing-p95”');
    await expect(page.locator('#records-table tbody .flag')).toHaveText(['p95 missing', 'p95 missing']);
    await search.fill('2026-10-19');
    await expect(page.locator('#records-table tbody tr')).toHaveCount(7); // web-gateway has no row that day
    await expect(page).toHaveURL(/q=2026-10-19/);
  });

  test('negative: a search with no matches says so', async ({ page }) => {
    await openDashboard(page);
    await page.getByRole('searchbox', { name: 'Search records' }).fill('no-such-service');
    await expect(page.locator('#records-table tbody')).toHaveText('No rows match “no-such-service”.');
    await expect(page.locator('#more')).toBeHidden();
  });

  test('"Show more" pages through the rows until all are shown', async ({ page }) => {
    await openDashboard(page);
    const rows = page.locator('#records-table tbody tr');
    await expect(rows).toHaveCount(50);
    await page.getByRole('button', { name: 'Show more' }).click();
    await expect(rows).toHaveCount(100);
    for (let i = 0; i < 3; i++) await page.getByRole('button', { name: 'Show more' }).click();
    await expect(rows).toHaveCount(239);
    await expect(page.locator('#more')).toBeHidden();
  });
});

test.describe('data notes', () => {
  test('explain every cleaning decision, linked from the header', async ({ page }) => {
    await openDashboard(page);
    await expect(page.locator('#notes-link')).toHaveText(/6 data notes · 2 to review/);
    const notes = page.locator('#notes .note');
    await expect(notes.filter({ hasText: 'Conflicting payments-api rows on Oct 19' })).toContainText('web-gateway');
    await expect(notes.filter({ hasText: 'negative or missing cost' })).toContainText('-130.28');
    await expect(notes.filter({ hasText: 'Duplicate row' })).toContainText('Counted once');
    await page.locator('#notes-link').click();
    await expect(page.locator('#data-notes')).toBeFocused();
    await expect(page.locator('#data-notes')).toBeInViewport();
  });
});

test.describe('deep links', () => {
  test('filters, metric and search are restored from the URL', async ({ page }) => {
    await openDashboard(page, '?services=search,ledger&from=2026-10-10&metric=cost&q=search');
    await expect(page.locator('#services-summary')).toHaveText('2 of 8 services');
    await expect(page.locator('#from')).toHaveValue('2026-10-10');
    await expect(page.getByRole('radio', { name: 'Cost' })).toHaveAttribute('aria-checked', 'true');
    await expect(page.locator('.mini')).toHaveCount(2);
    await expect(page.getByRole('searchbox', { name: 'Search records' })).toHaveValue('search');
    await expect(page.locator('#records-count')).toHaveText(/of 21 rows/);
  });

  test('negative: nonsense URL parameters fall back to defaults without errors', async ({ page }) => {
    await openDashboard(page, '?from=2026-13-45&to=yesterday&services=nope,<script>&metric=bogus');
    await settled(page);
    await expect(page.locator('#from')).toHaveValue('2026-10-01');
    await expect(page.locator('#to')).toHaveValue('2026-10-30');
    await expect(page.locator('#services-summary')).toHaveText('All services');
    await expect(page.getByRole('radio', { name: 'p95 latency' })).toHaveAttribute('aria-checked', 'true');
    await expect(page.locator('#error')).toBeHidden();
  });

  test('negative: dates outside the data are ignored', async ({ page }) => {
    await openDashboard(page, '?from=2025-01-01&to=2027-01-01');
    await expect(page.locator('#from')).toHaveValue('2026-10-01');
    await expect(page.locator('#to')).toHaveValue('2026-10-30');
  });
});
