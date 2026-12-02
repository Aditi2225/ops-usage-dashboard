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

test('serves the page and refuses paths outside public/', async () => {
  const page = await get('/');
  assert.equal(page.status, 200);
  assert.match(page.type, /text\/html/);
  assert.equal((await get('/..%2Fpackage.json')).status, 404);
  assert.equal((await get('/%E0%A4%A')).status, 400);
  assert.equal((await get('/api/unknown')).status, 404);
});
