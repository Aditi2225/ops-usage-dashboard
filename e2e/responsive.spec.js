// Mobile project only: phone-specific layout and interactions.
import { test, expect, openDashboard } from './helpers.js';

test('service table becomes stacked cards with labels', async ({ page }) => {
  await openDashboard(page);
  await expect(page.locator('#service-table thead')).toBeHidden();
  const label = await page.locator('#service-table td[data-label="Requests"]').first().evaluate(
    (td) => getComputedStyle(td, '::before').content,
  );
  expect(label).toBe('"Requests"');
});

test('charts stack in a single column', async ({ page }) => {
  await openDashboard(page);
  const columns = await page.locator('#multiples').evaluate((el) => getComputedStyle(el).gridTemplateColumns.split(' ').length);
  expect(columns).toBe(1);
});

test('header actions fit on one row and the guide card stays on screen', async ({ page }) => {
  test.slow(); // 14 animated steps
  await openDashboard(page);
  const upload = await page.locator('#upload-button').boundingBox();
  const guide = await page.locator('#guide-button').boundingBox();
  expect(Math.abs(upload.y - guide.y)).toBeLessThan(2);
  await page.locator('#guide-button').tap();
  for (let i = 0; i < 14; i++) {
    await expect(page.locator('.tour-pop')).toBeInViewport({ ratio: 1 });
    await page.locator('[data-tour="next"]').tap();
  }
  await expect(page.locator('.tour-pop')).toHaveCount(0);
});

test('every width from phone to wide desktop has no sideways scroll', async ({ page }) => {
  test.slow(); // seven page loads
  for (const width of [320, 375, 414, 768, 1024, 1280, 1920]) {
    await page.setViewportSize({ width, height: 900 });
    await openDashboard(page);
    const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
    expect(overflow, `overflow at ${width}px`).toBeLessThanOrEqual(0);
  }
});
