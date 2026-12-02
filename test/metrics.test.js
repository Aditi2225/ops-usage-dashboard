import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { cleanRecords, loadUsageData } from '../src/data.js';
import { errorRate, filterRecords, median, splitWindow, summarize } from '../src/metrics.js';

const DATA_FILE = fileURLToPath(new URL('../data/service-usage.json', import.meta.url));

function series(service, values) {
  return values.map((v, i) => ({
    date: `2026-10-${String(i + 1).padStart(2, '0')}`,
    service,
    region: 'eu-west-1',
    requests: 1000,
    errors: 10,
    p95_ms: 100,
    cost_usd: 5,
    ...v,
  }));
}
const flat = (n) => Array.from({ length: n }, () => ({}));

test('median ignores nulls', () => {
  assert.equal(median([3, null, 1, 2]), 2);
  assert.equal(median([4, 1, 3, 2]), 2.5);
  assert.equal(median([null]), null);
});

test('error rate is weighted by requests, not averaged per day', () => {
  const rows = [
    { requests: 1000, errors: 10 }, // 1%
    { requests: 9000, errors: 0 }, // 0%
    { requests: 500, errors: null }, // excluded
  ];
  assert.equal(errorRate(rows), 0.1); // 10 / 10000, not (1% + 0%) / 2
  assert.equal(errorRate([]), null);
});

test('splitWindow compares the last 7 days with at least 7 days before them', () => {
  const d = (n) => Array.from({ length: n }, (_, i) => `d${i}`);
  const split = splitWindow(d(30));
  assert.equal(split.recent.length, 7);
  assert.equal(split.baseline.length, 23);
  assert.equal(splitWindow(d(14)).baseline.length, 7);
  assert.equal(splitWindow(d(13)), null);
});

test('flags a service whose latency climbs, with the day it started', () => {
  const p95 = [100, 102, 98, 101, 99, 100, 103, 97, 100, 101, 150, 220, 260, 300, 340, 380];
  const { records } = cleanRecords([
    ...series('degrading', p95.map((p95_ms) => ({ p95_ms }))),
    ...series('steady', flat(16)),
  ]);
  const summary = summarize(records);
  const degrading = summary.services.find((s) => s.service === 'degrading');
  const steady = summary.services.find((s) => s.service === 'steady');

  assert.equal(degrading.status, 'critical');
  assert.equal(steady.status, 'ok');
  assert.equal(summary.services[0].service, 'degrading', 'worst first');
  const [insight] = summary.insights;
  assert.equal(insight.service, 'degrading');
  assert.equal(insight.metric, 'p95');
  assert.equal(insight.since, '2026-10-11');
  assert.equal(summary.kpis.attention.value, 1);
});

test('a small error-rate wobble on a tiny base is not flagged', () => {
  // 0.01% -> 0.03% is 3x but only +0.02 points: noise, not an incident.
  const errors = [...Array(10).fill(1), ...Array(6).fill(3)];
  const { records } = cleanRecords(series('quiet', errors.map((e) => ({ requests: 10000, errors: e }))));
  assert.equal(summarize(records).services[0].status, 'ok');
});

test('short windows skip trend comparison instead of guessing', () => {
  const { records } = cleanRecords(series('a', flat(3)));
  const summary = summarize(records);
  assert.equal(summary.comparison, null);
  assert.equal(summary.kpis.errorRate.change, null);
  assert.equal(summary.services[0].status, 'ok');
});

test('filters by service, date range and search text', () => {
  const { records } = cleanRecords([...series('a', flat(10)), ...series('b', flat(10))]);
  assert.equal(filterRecords(records, { services: ['a'] }).length, 10);
  assert.equal(filterRecords(records, { from: '2026-10-03', to: '2026-10-05' }).length, 6);
  assert.equal(filterRecords(records, { q: 'B' }).length, 10);
  const summary = summarize(records, { services: ['b'], from: '2026-10-02', to: '2026-10-09' });
  assert.deepEqual(summary.services.map((s) => s.service), ['b']);
  assert.equal(summary.range.days, 8);
  assert.equal(summarize(records, { from: '2026-11-01' }).kpis, null);
});

test('spend excludes unknown cost rather than counting it as zero or negative', () => {
  const rows = series('a', flat(4));
  rows[0].cost_usd = -100;
  const { records } = cleanRecords(rows);
  const summary = summarize(records);
  assert.equal(summary.kpis.cost.total, 15);
  assert.equal(summary.services[0].costPerMillion, 15 / 3000 * 1e6);
});

test('real data: only search is flagged, starting Oct 21', async () => {
  const { records } = await loadUsageData(DATA_FILE);
  const summary = summarize(records);
  assert.deepEqual(
    summary.services.filter((s) => s.status !== 'ok').map((s) => s.service),
    ['search'],
  );
  const metrics = summary.insights.map((i) => i.metric).sort();
  assert.deepEqual(metrics, ['errorRate', 'p95']);
  assert.ok(summary.insights.every((i) => i.since === '2026-10-21'));

  // Before the incident, nothing is flagged.
  const early = summarize(records, { to: '2026-10-20' });
  assert.equal(early.insights.length, 0);
});

test('real data: a short view is still judged against full history', async () => {
  // Regression: a 7-day view used to compare 3 days with 4, so a weekend dip
  // made normal weekday cost look like a jump on three healthy services.
  const { records } = await loadUsageData(DATA_FILE);
  const week = summarize(records, { from: '2026-10-24' });
  assert.equal(week.range.days, 7);
  assert.deepEqual(
    week.services.filter((s) => s.status !== 'ok').map((s) => `${s.service}:${s.status}`),
    ['search:critical'],
  );
  assert.equal(week.services[0].daily.length, 7, 'charts still show only the selected days');
  const total = week.services.reduce((a, s) => a + s.requests, 0);
  assert.equal(Math.round(week.kpis.requests.value * 7), total, 'totals cover only the selected days');
});
