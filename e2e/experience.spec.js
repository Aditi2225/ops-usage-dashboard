// Theme, guide, shortcuts, first-visit offer, and recovering from API failures.
import { test, expect, openDashboard, makeRows, jsonFile, toasts } from './helpers.js';

const bodyBg = (page) => page.evaluate(() => getComputedStyle(document.body).backgroundColor);
const DARK = 'rgb(11, 11, 11)';
const LIGHT = 'rgb(246, 247, 248)';

test.describe('theme', () => {
  test('follows the OS setting when nothing is saved', async ({ page }) => {
    await page.emulateMedia({ colorScheme: 'dark' });
    await openDashboard(page);
    expect(await bodyBg(page)).toBe(DARK);
    await page.emulateMedia({ colorScheme: 'light' });
    expect(await bodyBg(page)).toBe(LIGHT);
    await expect(page.locator('#theme-toggle')).toHaveAttribute('aria-label', 'Switch to dark theme');
  });

  test('the toggle switches theme and remembers it across reloads', async ({ page }) => {
    await page.emulateMedia({ colorScheme: 'dark' });
    await openDashboard(page);
    await page.getByRole('button', { name: 'Switch to light theme' }).click();
    expect(await bodyBg(page)).toBe(LIGHT);
    await page.reload();
    await expect(page.locator('#main')).toHaveAttribute('aria-busy', 'false');
    expect(await bodyBg(page)).toBe(LIGHT); // saved choice beats the OS
    await page.keyboard.press('t');
    expect(await bodyBg(page)).toBe(DARK);
  });
});

test.describe('guided tour', () => {
  test('walks through all 14 steps with Next and Back', async ({ page }) => {
    test.slow(); // 14 animated steps
    await openDashboard(page);
    await page.getByRole('button', { name: 'Guide' }).click();
    const dialog = page.getByRole('dialog', { name: 'Welcome' });
    await expect(dialog).toBeVisible();
    await expect(dialog).toContainText('Step 1 of 14');
    await expect(dialog.getByRole('button', { name: 'Back' })).toHaveCount(0);

    await dialog.getByRole('button', { name: 'Start' }).click();
    const step2 = page.getByRole('dialog', { name: 'Your morning briefing' });
    await expect(step2).toContainText('Step 2 of 14');
    await expect(page.locator('.tour-ring')).toBeVisible();
    await expect(page.locator('.tour-progress .done')).toHaveCount(2);
    await step2.getByRole('button', { name: 'Back' }).click();
    await expect(page.getByRole('dialog', { name: 'Welcome' })).toBeVisible();

    const titles = [];
    for (let i = 0; i < 14; i++) {
      titles.push(await page.locator('#tour-title').textContent());
      await expect(page.locator('.tour-pop')).toBeInViewport();
      await page.locator('[data-tour="next"]').click();
    }
    expect(titles).toEqual([
      'Welcome', 'Your morning briefing', 'Service status', 'Key numbers', 'Needs attention', 'Filters', 'Pick a metric',
      'Trend charts', 'Service comparison', 'Daily records', 'Data notes', 'Use your own data', 'Light or dark', 'That’s it',
    ]);
    await expect(page.locator('.tour-pop')).toHaveCount(0); // "Finish" closed it
  });

  test('keyboard: arrows move, Esc leaves and focus returns to the Guide button', async ({ page }) => {
    await openDashboard(page);
    await page.getByRole('button', { name: 'Guide' }).click();
    await page.keyboard.press('ArrowRight');
    await page.keyboard.press('ArrowRight');
    await expect(page.locator('.tour-step')).toHaveText('Step 3 of 14');
    await page.keyboard.press('ArrowLeft');
    await expect(page.locator('.tour-step')).toHaveText('Step 2 of 14');
    await page.keyboard.press('Escape');
    await expect(page.locator('.tour-pop')).toHaveCount(0);
    await expect(page.getByRole('button', { name: 'Guide' })).toBeFocused();
  });

  test('"Leave guide" closes it from any step', async ({ page }) => {
    await openDashboard(page);
    await page.keyboard.press('g');
    await page.keyboard.press('ArrowRight');
    await page.getByRole('button', { name: 'Leave guide' }).click();
    await expect(page.locator('.tour-pop')).toHaveCount(0);
    await expect(page.locator('.tour-ring')).toHaveCount(0);
  });

  test('negative: page shortcuts are disabled while the guide is open', async ({ page }) => {
    await openDashboard(page);
    await page.keyboard.press('g');
    await page.keyboard.press('2'); // would switch metric
    await expect(page.getByRole('radio', { name: 'p95 latency' })).toHaveAttribute('aria-checked', 'true');
  });
});

test.describe('first visit', () => {
  test.use({ guideSeen: false });

  test('offers the guide once; taking it starts the tour', async ({ page }) => {
    await openDashboard(page);
    const offer = toasts(page).filter({ hasText: 'New here?' });
    await expect(offer).toBeVisible();
    await offer.getByRole('button', { name: 'Take the guide' }).click();
    await expect(page.locator('.tour-step')).toHaveText('Step 1 of 14');
    await page.keyboard.press('Escape');
    await page.reload();
    await expect(page.locator('#main')).toHaveAttribute('aria-busy', 'false');
    await page.waitForTimeout(1500); // the offer appears after ~1s if it is going to
    await expect(toasts(page).filter({ hasText: 'New here?' })).toHaveCount(0);
  });

  test('dismissing the offer also stops it reappearing', async ({ page }) => {
    await openDashboard(page);
    const offer = toasts(page).filter({ hasText: 'New here?' });
    await offer.getByRole('button', { name: 'Dismiss' }).click();
    await page.reload();
    await page.waitForTimeout(1500);
    await expect(toasts(page).filter({ hasText: 'New here?' })).toHaveCount(0);
  });
});

test.describe('keyboard shortcuts', () => {
  test('/ 1–4 ? r work from anywhere on the page', async ({ page }) => {
    await openDashboard(page, '?metric=cost&from=2026-10-20');
    await page.keyboard.press('/');
    await expect(page.getByRole('searchbox', { name: 'Search records' })).toBeFocused();
    await page.locator('body').click({ position: { x: 5, y: 5 } });
    await page.keyboard.press('2');
    await expect(page.getByRole('radio', { name: 'Error rate' })).toHaveAttribute('aria-checked', 'true');
    await page.keyboard.press('?');
    await expect(page.getByRole('dialog', { name: 'Keyboard shortcuts' })).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(page.getByRole('dialog', { name: 'Keyboard shortcuts' })).toBeHidden();
    await page.keyboard.press('r');
    await expect(page.locator('#from')).toHaveValue('2026-10-01');
  });

  test('u opens the file picker', async ({ page }) => {
    await openDashboard(page);
    const chooser = page.waitForEvent('filechooser');
    await page.keyboard.press('u');
    expect((await chooser).isMultiple()).toBe(false);
  });

  test('negative: typing in the search box never triggers shortcuts', async ({ page }) => {
    await openDashboard(page);
    let pickerOpened = false;
    page.on('filechooser', () => { pickerOpened = true; });
    const search = page.getByRole('searchbox', { name: 'Search records' });
    await search.click();
    await page.keyboard.type('ut2r');
    await expect(search).toHaveValue('ut2r');
    await expect(page.getByRole('radio', { name: 'p95 latency' })).toHaveAttribute('aria-checked', 'true');
    expect(pickerOpened).toBe(false);
  });
});

test.describe('API failures', () => {
  test('negative: a failed load shows Retry, which recovers without double-binding', async ({ page }) => {
    let failures = 2;
    await page.route('**/api/meta*', (route) => (failures-- > 0 ? route.abort('connectionrefused') : route.continue()));
    await page.goto('/');
    const banner = page.locator('#error');
    await expect(banner).toContainText('Couldn’t load data');
    await banner.getByRole('button', { name: 'Retry' }).click();
    await expect(banner).toContainText('Couldn’t load data');
    await banner.getByRole('button', { name: 'Retry' }).click();
    await expect(banner).toBeHidden();
    await expect(page.locator('#briefing-heading')).toHaveText('search needs attention');

    // Regression: each retry used to re-attach listeners, so one upload fired several times.
    await page.locator('#file-input').setInputFiles(jsonFile('once.json', makeRows()));
    await expect(toasts(page).filter({ hasText: 'Loaded once.json' })).toHaveCount(1);
    await page.waitForTimeout(500);
    await expect(toasts(page).filter({ hasText: 'Loaded' })).toHaveCount(1);
  });

  test('negative: a failing summary request shows an error but keeps the page usable', async ({ page }) => {
    await openDashboard(page);
    await page.route('**/api/summary*', (route) => route.fulfill({ status: 500, contentType: 'application/json', body: '{"error":"Internal server error"}' }));
    await page.getByRole('button', { name: '7 days' }).click();
    await expect(page.locator('#error')).toContainText('Internal server error');
    await page.unroute('**/api/summary*');
    await page.locator('#error').getByRole('button', { name: 'Retry' }).click();
    await expect(page.locator('#error')).toBeHidden();
    await expect(page.locator('#comparison-note')).toContainText('(7 days)');
  });
});
