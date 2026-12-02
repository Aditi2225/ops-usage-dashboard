import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import {
  cleanRecords,
  DataError,
  datasetFromText,
  isValidDate,
  loadUsageData,
  normalizeService,
  parseUsageText,
} from '../src/data.js';

const DATA_FILE = fileURLToPath(new URL('../data/service-usage.json', import.meta.url));

/** n consecutive October days of steady traffic for one service. */
function days(service, n, overrides = {}, startDay = 1) {
  return Array.from({ length: n }, (_, i) => ({
    date: `2026-10-${String(startDay + i).padStart(2, '0')}`,
    service,
    region: 'eu-west-1',
    requests: 1000,
    errors: 10,
    p95_ms: 100,
    cost_usd: 5,
    ...overrides,
  }));
}
const issuesOfType = (result, type) => result.issues.filter((i) => i.type === type);

test('normalizeService and isValidDate', () => {
  assert.equal(normalizeService(' Payments-API '), 'payments-api');
  assert.equal(normalizeService('Web Gateway'), 'web-gateway');
  assert.equal(isValidDate('2026-10-01'), true);
  assert.equal(isValidDate('2026-02-30'), false);
  assert.equal(isValidDate('10/01/2026'), false);
  assert.equal(isValidDate(null), false);
});

test('rejects input that is not an array', () => {
  assert.throws(() => cleanRecords({ rows: [] }), DataError);
});

test('parseUsageText explains bad files instead of crashing', () => {
  assert.throws(() => parseUsageText('', 'a.json'), /a\.json is empty/);
  assert.throws(() => parseUsageText('hello', 'a.json'), (err) => err instanceof DataError && /not valid JSON/.test(err.message));
  assert.throws(() => parseUsageText('{"x": 1}', 'a.json'), /must contain a JSON array/);
  assert.equal(parseUsageText('﻿[{"a":1}]').length, 1, 'tolerates a byte-order mark');
  assert.equal(parseUsageText('{"data": [{"a": 1}, {"a": 2}]}').length, 2, 'unwraps {"data": [...]}');
});

test('a file with the wrong field names is rejected with what is missing', () => {
  const text = JSON.stringify([{ day: '2026-10-01', name: 'x', count: 5, errors: 1 }]);
  assert.throws(
    () => datasetFromText(text, 'w.json'),
    (err) => err instanceof DataError && /missing date, service, requests, p95_ms, cost_usd/.test(err.message) && err.details.found.includes('day'),
  );
  // The server's own file may be empty: it starts and shows an empty state instead of crashing.
  const empty = datasetFromText(text, 'w.json', { allowEmpty: true });
  assert.equal(empty.records.length, 0);
  assert.equal(empty.issues[0].type, 'no-usable-rows');
  assert.throws(() => datasetFromText('[]', 'e.json'), /has no rows/);
});

test('clean data passes through untouched with no issues', () => {
  const result = cleanRecords([...days('a', 5), ...days('b', 5)]);
  assert.equal(result.records.length, 10);
  assert.deepEqual(result.issues, []);
  assert.deepEqual(result.services.map((s) => s.name), ['a', 'b']);
  assert.deepEqual(result.dateRange, { min: '2026-10-01', max: '2026-10-05' });
});

test('service names differing only in case are merged and reported', () => {
  const rows = days('auth', 3);
  rows[1].service = 'AUTH';
  const result = cleanRecords(rows);
  assert.equal(result.services.length, 1);
  assert.ok(result.records.every((r) => r.service === 'auth'));
  assert.equal(issuesOfType(result, 'service-name').length, 1);
  assert.deepEqual(result.records[1].flags, ['renamed']);
});

test('exact duplicate rows are counted once', () => {
  const rows = days('auth', 3);
  rows.push({ ...rows[1] });
  const result = cleanRecords(rows);
  assert.equal(result.records.length, 3);
  assert.equal(issuesOfType(result, 'duplicate').length, 1);
});

test('conflicting rows keep the one that fits the service, and name the likely owner', () => {
  const rows = [
    ...days('small', 10, { requests: 1000, p95_ms: 200 }),
    ...days('big', 10, { requests: 50000, p95_ms: 40 }),
  ];
  // "big" is missing day 5; a row with big's profile is mislabelled as "small".
  const bigDay5 = rows.findIndex((r) => r.service === 'big' && r.date === '2026-10-05');
  rows.splice(bigDay5, 1);
  rows.push({ date: '2026-10-05', service: 'Small', region: 'eu-west-1', requests: 51000, errors: 5, p95_ms: 41, cost_usd: 9 });

  const result = cleanRecords(rows);
  const kept = result.records.filter((r) => r.service === 'small' && r.date === '2026-10-05');
  assert.equal(kept.length, 1);
  assert.equal(kept[0].requests, 1000, 'kept the row matching small’s history');
  assert.equal(
    result.records.some((r) => r.service === 'big' && r.date === '2026-10-05'),
    false,
    'did not guess the row into big',
  );
  const [conflict] = issuesOfType(result, 'conflict');
  assert.equal(conflict.likelyOwner, 'big');
  assert.equal(issuesOfType(result, 'missing-day')[0].service, 'big');
});

test('invalid field values become null, never zero or a guess', () => {
  const rows = days('auth', 4);
  rows[0].cost_usd = -12.5;
  rows[1].p95_ms = null;
  rows[2].errors = 5000; // more errors than requests
  rows[3].requests = '1200'; // numeric string is accepted
  const result = cleanRecords(rows);
  const [r0, r1, r2, r3] = result.records;
  assert.equal(r0.cost_usd, null);
  assert.deepEqual(r0.flags, ['invalid-cost']);
  assert.equal(r1.p95_ms, null);
  assert.equal(r2.errors, null);
  assert.equal(r3.requests, 1200);
  assert.equal(issuesOfType(result, 'invalid-cost').length, 1);
  assert.equal(issuesOfType(result, 'missing-p95').length, 1);
  assert.equal(issuesOfType(result, 'invalid-errors').length, 1);
});

test('rows without a usable date, service or request count are dropped and reported', () => {
  const rows = days('auth', 2);
  rows.push({ ...rows[0], date: '2026-02-30' });
  rows.push({ ...rows[0], service: '' });
  rows.push({ ...rows[0], date: '2026-10-09', requests: -1 });
  rows.push(null);
  const result = cleanRecords(rows);
  assert.equal(result.records.length, 2);
  assert.deepEqual(issuesOfType(result, 'dropped-unparseable')[0].rows, [2, 3, 4, 5]);
});

test('real data file: every known rough edge is found and handled', async () => {
  const result = await loadUsageData(DATA_FILE);
  assert.equal(result.services.length, 8);
  assert.deepEqual(result.dateRange, { min: '2026-10-01', max: '2026-10-30' });
  // 241 rows - 1 exact duplicate - 1 mislabelled conflicting row
  assert.equal(result.records.length, 239);

  const keys = new Set(result.records.map((r) => `${r.date}|${r.service}`));
  assert.equal(keys.size, result.records.length, 'one row per service per day');

  const conflict = issuesOfType(result, 'conflict')[0];
  assert.equal(conflict.likelyOwner, 'web-gateway');
  const payments19 = result.records.find((r) => r.service === 'payments-api' && r.date === '2026-10-19');
  assert.ok(payments19.requests < 150000, 'kept the genuine payments-api row');

  assert.deepEqual(issuesOfType(result, 'missing-day').map((i) => i.service), ['web-gateway']);
  assert.equal(result.records.filter((r) => r.p95_ms === null).length, 2);
  assert.equal(result.records.filter((r) => r.cost_usd === null).length, 1);
  assert.ok(result.records.every((r) => r.cost_usd === null || r.cost_usd >= 0));
});
