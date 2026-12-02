// Uploading files: the happy paths and every kind of bad file.
import { test, expect, openDashboard, makeRows, jsonFile, toasts } from './helpers.js';

const upload = (page, file) => page.locator('#file-input').setInputFiles(file);

test.describe('valid uploads', () => {
  test('a good file replaces the sample and is analysed the same way', async ({ page }) => {
    await openDashboard(page);
    await upload(page, jsonFile('team-usage.json', makeRows({ degrade: 'billing' })));

    await expect(toasts(page).filter({ hasText: 'Loaded team-usage.json' })).toContainText('42 rows · 2 services · 0 data notes');
    await expect(toasts(page).filter({ hasText: 'Loaded' })).toHaveCount(1);
    await expect(page.locator('#dataset-chip')).toContainText('team-usage.json');
    await expect(page).toHaveURL(/dataset=[0-9a-f-]{36}/);
    await expect(page.locator('#briefing-heading')).toHaveText('billing needs attention');
    await expect(page.locator('.mini')).toHaveCount(2);
    await expect(page.locator('#notes')).toContainText('No data problems found');
    await expect(page.locator('#notes-link')).toBeHidden();
  });

  test('the upload survives a reload, and × returns to the sample', async ({ page }) => {
    await openDashboard(page);
    await upload(page, jsonFile('keep.json', makeRows()));
    await expect(page.locator('#dataset-chip')).toContainText('keep.json');
    await page.reload();
    await expect(page.locator('#dataset-chip')).toContainText('keep.json');
    await page.getByRole('button', { name: 'Close this file and go back to the sample data' }).click();
    await expect(page.locator('#dataset-chip')).toHaveText('Sample data');
    await expect(page).not.toHaveURL(/dataset=/);
    await expect(page.locator('.mini')).toHaveCount(8);
  });

  test('a file with rough edges is cleaned and the problems are listed', async ({ page }) => {
    const rows = makeRows();
    rows[3].cost_usd = -5; // negative cost
    rows[5].p95_ms = null; // missing latency
    rows.push({ ...rows[0] }); // exact duplicate
    rows.push({ ...rows[1], service: 'Checkout ' }); // case/space variant (also a conflicting row)
    await openDashboard(page);
    await upload(page, jsonFile('messy.json', rows));
    await expect(toasts(page).filter({ hasText: 'Loaded messy.json' })).toBeVisible();
    await expect(page.locator('#notes')).toContainText('negative or missing cost');
    await expect(page.locator('#notes')).toContainText('missing p95');
    await expect(page.locator('#notes')).toContainText('Duplicate row');
    await expect(page.locator('#notes-link')).toBeVisible();
  });

  test('a file wrapped as {"data": [...]} is accepted', async ({ page }) => {
    await openDashboard(page);
    await upload(page, jsonFile('wrapped.json', { data: makeRows({ services: ['api'] }) }));
    await expect(page.locator('#dataset-chip')).toContainText('wrapped.json');
    await expect(page.locator('.mini')).toHaveCount(1);
  });

  test('dragging a file onto the page uploads it', async ({ page }) => {
    await openDashboard(page);
    const text = JSON.stringify(makeRows({ services: ['dropped-service'] }));
    await page.evaluate((content) => {
      const dt = new DataTransfer();
      dt.items.add(new File([content], 'dropped.json', { type: 'application/json' }));
      document.dispatchEvent(new DragEvent('dragenter', { dataTransfer: dt, bubbles: true, cancelable: true }));
    }, text);
    await expect(page.locator('#drop-overlay')).toBeVisible();
    await page.evaluate((content) => {
      const dt = new DataTransfer();
      dt.items.add(new File([content], 'dropped.json', { type: 'application/json' }));
      document.dispatchEvent(new DragEvent('drop', { dataTransfer: dt, bubbles: true, cancelable: true }));
    }, text);
    await expect(page.locator('#drop-overlay')).toBeHidden();
    await expect(page.locator('#dataset-chip')).toContainText('dropped.json');
    await expect(page.locator('.mini[data-service="dropped-service"]')).toBeVisible();
  });

  test('a file too short for trends disables long presets and says why', async ({ page }) => {
    await openDashboard(page);
    await upload(page, jsonFile('short.json', makeRows({ days: 2 })));
    await expect(page.locator('#briefing-heading')).toHaveText('Not enough history to judge trends yet');
    await expect(page.getByRole('button', { name: '7 days' })).toBeDisabled();
    await expect(page.getByRole('button', { name: '14 days' })).toBeDisabled();
    await expect(page.getByRole('button', { name: 'All' })).toHaveAttribute('aria-pressed', 'true');
  });
});

test.describe('rejected uploads (negative)', () => {
  const rejects = [
    ['wrong field names', jsonFile('wrong.json', [{ day: '2026-10-01', name: 'x', count: 5 }]), /missing date, service, requests, errors, p95_ms, cost_usd\. Fields found: day, name, count/],
    ['invalid JSON', jsonFile('broken.json', '{"date": "2026-10-01",'), /not valid JSON/],
    ['an empty array', jsonFile('empty.json', '[]'), /has no rows/],
    ['an empty file', jsonFile('blank.json', ''), /is empty/],
    ['an object without rows', jsonFile('object.json', { hello: 'world' }), /must contain a JSON array/],
    ['rows with impossible dates', jsonFile('dates.json', makeRows({ days: 2 }).map((r) => ({ ...r, date: '2026-02-30' }))), /could be used/],
  ];
  for (const [name, file, message] of rejects) {
    test(`${name} is rejected with a reason and the current data is kept`, async ({ page }) => {
      await openDashboard(page);
      await upload(page, file);
      const toast = toasts(page).filter({ hasText: `Couldn’t use ${file.name}` });
      await expect(toast).toBeVisible();
      await expect(toast).toContainText(message);
      await expect(page.locator('#dataset-chip')).toHaveText('Sample data');
      await expect(page.locator('.mini')).toHaveCount(8);
      await expect(page).not.toHaveURL(/dataset=/);
    });
  }

  test('a non-JSON file is refused before uploading', async ({ page }) => {
    await openDashboard(page);
    const requests = [];
    page.on('request', (r) => r.url().includes('/api/datasets') && requests.push(r));
    await upload(page, { name: 'notes.txt', mimeType: 'text/plain', buffer: Buffer.from('hello') });
    await expect(toasts(page).filter({ hasText: 'That isn’t a JSON file' })).toBeVisible();
    expect(requests).toHaveLength(0);
  });

  test('a file over 5 MB is refused before uploading', async ({ page }) => {
    await openDashboard(page);
    const requests = [];
    page.on('request', (r) => r.url().includes('/api/datasets') && requests.push(r));
    await upload(page, { name: 'huge.json', mimeType: 'application/json', buffer: Buffer.alloc(5 * 1024 * 1024 + 10, 32) });
    await expect(toasts(page).filter({ hasText: 'File is too large' })).toContainText('the limit is 5 MB');
    expect(requests).toHaveLength(0);
  });

  test('a link to an upload that no longer exists falls back to the sample', async ({ page }) => {
    await page.goto('/?dataset=00000000-0000-0000-0000-000000000000');
    await expect(toasts(page).filter({ hasText: 'Uploaded file not found' })).toContainText('Upload it again');
    await expect(page.locator('#dataset-chip')).toHaveText('Sample data');
    await expect(page.locator('.mini')).toHaveCount(8);
    await expect(page).not.toHaveURL(/dataset=/);
  });

  test('an uploaded name cannot inject markup', async ({ page }) => {
    await openDashboard(page);
    await upload(page, jsonFile('<img src=x onerror=alert(1)>.json', makeRows()));
    await expect(page.locator('#dataset-chip')).toContainText('img srcx onerroralert(1).json');
    await expect(page.locator('#dataset-chip img')).toHaveCount(0);
  });
});

test.describe('server started with an unusable data file', () => {
  test('shows an empty state that explains the problem, and upload recovers', async ({ page }) => {
    await page.goto('http://localhost:4399/');
    await expect(page.locator('#empty-state')).toBeVisible();
    await expect(page.locator('#empty-reason')).toContainText('No usable rows in this file');
    await expect(page.locator('#empty-reason')).toContainText('Found: day, name, count');
    await expect(page.locator('#filters')).toBeHidden();
    await expect(page.locator('#briefing')).toBeHidden();
    await expect(page.getByRole('link', { name: 'Download example' })).toHaveAttribute('href', '/example.json');

    await page.locator('#file-input').setInputFiles(jsonFile('fixed.json', makeRows()));
    await expect(page.locator('#empty-state')).toBeHidden();
    await expect(page.locator('#briefing')).toBeVisible();
    await expect(page.locator('.mini')).toHaveCount(2);
  });
});
