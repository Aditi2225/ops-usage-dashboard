// Shared fixtures for the end-to-end tests.
import { test as base, expect } from '@playwright/test';

/**
 * `page` that fails the test on any uncaught exception or console error.
 * Network 4xx logs ("Failed to load resource") are allowed, because several
 * negative tests provoke them on purpose; the UI response is asserted instead.
 * By default the first-visit guide offer is pre-dismissed so it doesn't cover
 * the page; tests about that offer set `guideSeen: false`.
 */
export const test = base.extend({
  guideSeen: [true, { option: true }],
  page: async ({ page, guideSeen }, use) => {
    const problems = [];
    page.on('pageerror', (err) => problems.push(`pageerror: ${err.message}`));
    page.on('console', (msg) => {
      if (msg.type() === 'error' && !/Failed to load resource/.test(msg.text())) problems.push(`console: ${msg.text()}`);
    });
    if (guideSeen) {
      await page.addInitScript(() => {
        try { localStorage.setItem('ops-dashboard:guide-seen', '1'); } catch { /* ignore */ }
      });
    }
    await use(page);
    expect(problems, 'the page logged no errors').toEqual([]);
  },
});
export { expect };

/** Open the dashboard and wait until the data has rendered. */
export async function openDashboard(page, query = '') {
  await page.goto(`/${query}`);
  await expect(page.locator('#main')).toHaveAttribute('aria-busy', 'false');
  await expect(page.locator('#briefing-heading')).not.toHaveText(/Loading/);
}

/** Wait for a re-render after a filter change. */
export async function settled(page) {
  await expect(page.locator('#main')).toHaveAttribute('aria-busy', 'false');
}

/** Usage rows for upload tests: `days` days of steady traffic per service, optionally degrading at the end. */
export function makeRows({ services = ['checkout', 'billing'], days = 21, degrade = null, start = '2026-09-01' } = {}) {
  const rows = [];
  const first = new Date(`${start}T00:00:00Z`);
  for (let d = 0; d < days; d++) {
    const date = new Date(first.getTime() + d * 864e5).toISOString().slice(0, 10);
    for (const service of services) {
      const late = degrade === service && d >= days - 5;
      rows.push({ date, service, region: 'eu-west-1', requests: 10000 + d, errors: 20, p95_ms: late ? 600 : 120, cost_usd: 12.5 });
    }
  }
  return rows;
}

export const jsonFile = (name, data) => ({
  name,
  mimeType: 'application/json',
  buffer: Buffer.from(typeof data === 'string' ? data : JSON.stringify(data)),
});

/** Visible toast texts. */
export const toasts = (page) => page.locator('.toast');
