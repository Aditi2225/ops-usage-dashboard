import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { createApp } from '../src/server.js';

let server;
let base;

before(async () => {
  server = await createApp();
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${server.address().port}`;
});
after(() => new Promise((resolve) => server.close(resolve)));

const get = async (path) => {
  const res = await fetch(base + path);
  const type = res.headers.get('content-type') ?? '';
  return { status: res.status, type, body: type.includes('json') ? await res.json() : await res.text() };
};

test('GET /api/meta lists services, range and data notes', async () => {
  const { status, body } = await get('/api/meta');
  assert.equal(status, 200);
  assert.equal(body.services.length, 8);
  assert.equal(body.dateRange.max, '2026-10-30');
  assert.ok(body.dataQuality.some((i) => i.type === 'conflict'));
});

test('GET /api/summary applies service and date filters', async () => {
  const { status, body } = await get('/api/summary?services=search,ledger&from=2026-10-10&to=2026-10-30');
  assert.equal(status, 200);
  assert.deepEqual(body.services.map((s) => s.service).sort(), ['ledger', 'search']);
  assert.equal(body.range.from, '2026-10-10');
  assert.equal(body.services[0].service, 'search');
  assert.equal(body.services[0].status, 'critical');
});

test('GET /api/records supports search and paging', async () => {
  const { body } = await get('/api/records?q=missing-p95');
  assert.equal(body.total, 2);
  const page = await get('/api/records?limit=5&offset=5');
  assert.equal(page.body.rows.length, 5);
  assert.equal(page.body.total, 239);
});

test('bad filters return 400 with a readable message', async () => {
  for (const path of [
    '/api/summary?from=2026-13-01',
    '/api/summary?from=2026-10-20&to=2026-10-01',
    '/api/summary?services=nope',
    '/api/records?limit=0',
  ]) {
    const { status, body } = await get(path);
    assert.equal(status, 400, path);
    assert.ok(body.error, path);
  }
});

const upload = (body, headers = {}) =>
  fetch(`${base}/api/datasets`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-File-Name': 'my%20usage.json', ...headers },
    body,
  }).then(async (res) => ({ status: res.status, body: await res.json() }));

test('uploading a valid file creates a separate dataset', async () => {
  const rows = Array.from({ length: 20 }, (_, i) => ({
    date: `2026-09-${String(i + 1).padStart(2, '0')}`,
    service: 'checkout',
    region: 'eu-west-1',
    requests: 1000,
    errors: 2,
    p95_ms: i < 13 ? 100 : 300,
    cost_usd: 4,
  }));
  const { status, body } = await upload(JSON.stringify(rows));
  assert.equal(status, 201);
  assert.equal(body.name, 'my usage.json');
  assert.equal(body.recordCount, 20);
  assert.match(body.id, /^[0-9a-f-]{36}$/);

  const meta = await get(`/api/meta?dataset=${body.id}`);
  assert.deepEqual(meta.body.services.map((s) => s.name), ['checkout']);
  const summary = await get(`/api/summary?dataset=${body.id}`);
  assert.equal(summary.body.services[0].status, 'critical');
  // The sample data is untouched.
  assert.equal((await get('/api/meta')).body.services.length, 8);
});

test('bad uploads get a clear reason', async () => {
  const wrong = await upload(JSON.stringify([{ day: '2026-10-01', name: 'x' }]));
  assert.equal(wrong.status, 422);
  assert.match(wrong.body.error, /missing/);
  assert.ok(wrong.body.details.found.includes('day'));

  assert.equal((await upload('not json')).status, 422);
  assert.equal((await upload('[]')).status, 422);
  assert.equal((await upload('[]', { 'Content-Type': 'image/png' })).status, 415);
  const huge = await upload('x'.repeat(5 * 1024 * 1024 + 1));
  assert.equal(huge.status, 413);
});

test('unknown datasets return 404 and uploads require POST', async () => {
  const missing = await get('/api/meta?dataset=00000000-0000-0000-0000-000000000000');
  assert.equal(missing.status, 404);
  assert.match(missing.body.error, /Upload it again/);
  assert.equal((await get('/api/datasets')).status, 405);
});

test('service filter is case-insensitive and HEAD requests work', async () => {
  const { status, body } = await get('/api/summary?services=SEARCH,%20Ledger%20');
  assert.equal(status, 200);
  assert.deepEqual(body.services.map((s) => s.service).sort(), ['ledger', 'search']);
  const head = await fetch(`${base}/api/meta`, { method: 'HEAD' });
  assert.equal(head.status, 200);
});

test('negative: more parameter edge cases', async () => {
  const cases = [
    ['/api/records?limit=501', 400], // over the page-size cap
    ['/api/records?limit=abc', 400],
    ['/api/records?offset=-1', 400],
    ['/api/summary?to=2026-02-30', 400], // impossible date
    ['/api/summary?from=20261001', 400], // wrong format
  ];
  for (const [path, expected] of cases) assert.equal((await get(path)).status, expected, path);

  // A long search string is truncated, not rejected.
  const long = await get(`/api/records?q=${'a'.repeat(5000)}`);
  assert.equal(long.status, 200);
  assert.equal(long.body.total, 0);

  // A range with no data is an empty result, not an error.
  const empty = await get('/api/summary?from=2026-10-30&to=2026-10-30&services=web-gateway');
  assert.equal(empty.status, 200);
  assert.equal(empty.body.services.length, 1);
});

test('negative: wrong methods and odd paths', async () => {
  assert.equal((await fetch(`${base}/api/summary`, { method: 'POST' })).status, 405);
  assert.equal((await fetch(`${base}/`, { method: 'DELETE' })).status, 405);
  for (const path of ['/%2e%2e/package.json', '/..%5c..%5cpackage.json', '/public/../src/server.js', '/nope.html']) {
    assert.equal((await get(path)).status, 404, path);
  }
  const page = await fetch(`${base}/`);
  assert.match(page.headers.get('content-security-policy'), /default-src 'self'/);
  assert.equal(page.headers.get('x-content-type-options'), 'nosniff');
});

test('serves the page and refuses paths outside public/', async () => {
  const page = await get('/');
  assert.equal(page.status, 200);
  assert.match(page.type, /text\/html/);
  assert.equal((await get('/..%2Fpackage.json')).status, 404);
  assert.equal((await get('/%E0%A4%A')).status, 400);
  assert.equal((await get('/api/unknown')).status, 404);
});
