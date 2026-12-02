// Aggregation and "what needs attention" detection. Pure functions over the
// cleaned records from data.js, so they are easy to test.

import { dateSpan } from './data.js';

/** Thresholds for flagging a service, comparing recent days to its own baseline. */
export const THRESHOLDS = {
  p95: { warning: 1.3, critical: 2 }, // recent median p95 / baseline median p95
  errorRate: { warning: 1.5, critical: 2, minDeltaPct: 0.1 }, // plus >= 0.1 pp absolute rise
  cost: { warning: 1.3 }, // recent median daily cost / baseline
};
export const RECENT_DAYS = 7;
export const MIN_BASELINE_DAYS = 7;

const sum = (values) => values.reduce((a, b) => a + (b ?? 0), 0);

export function median(values) {
  const v = values.filter((x) => x != null && Number.isFinite(x)).sort((a, b) => a - b);
  if (v.length === 0) return null;
  const mid = Math.floor(v.length / 2);
  return v.length % 2 ? v[mid] : (v[mid - 1] + v[mid]) / 2;
}

/** Error rate in percent over rows with a valid error count; null if no traffic. */
export function errorRate(rows) {
  const valid = rows.filter((r) => r.errors != null && r.requests > 0);
  const req = sum(valid.map((r) => r.requests));
  return req > 0 ? (sum(valid.map((r) => r.errors)) / req) * 100 : null;
}

/** Dollars per million requests, over rows whose cost is known. */
export function costPerMillion(rows) {
  const known = rows.filter((r) => r.cost_usd != null);
  const req = sum(known.map((r) => r.requests));
  return req > 0 ? (sum(known.map((r) => r.cost_usd)) / req) * 1e6 : null;
}

const ratio = (recent, base) => (recent != null && base != null && base > 0 ? recent / base : null);
const pctChange = (curr, prev) => (curr != null && prev != null && prev !== 0 ? ((curr - prev) / prev) * 100 : null);

export function filterRecords(records, { services, from, to, q } = {}) {
  const wanted = services?.length ? new Set(services) : null;
  const needle = q?.trim().toLowerCase();
  return records.filter(
    (r) =>
      (!wanted || wanted.has(r.service)) &&
      (!from || r.date >= from) &&
      (!to || r.date <= to) &&
      (!needle ||
        [r.service, r.region, r.date, ...r.flags].some((v) => v && String(v).toLowerCase().includes(needle))),
  );
}

/**
 * Split history into "recent" (the last 7 days) and "baseline" (every day before).
 * Needs at least 7 baseline days: whole weeks on both sides, so weekday/weekend
 * swings don't look like trends. Returns null when there isn't enough history.
 */
export function splitWindow(dates) {
  if (dates.length < RECENT_DAYS + MIN_BASELINE_DAYS) return null;
  return { baseline: dates.slice(0, -RECENT_DAYS), recent: dates.slice(-RECENT_DAYS), recentDays: RECENT_DAYS };
}

/** First date of the unbroken run, ending on the last day, where test(value) holds. */
function onsetOfCurrentRun(points, test) {
  let since = null;
  for (let i = points.length - 1; i >= 0; i--) {
    if (points[i].value == null) continue; // a gap doesn't break the run
    if (!test(points[i].value)) break;
    since = points[i].date;
  }
  return since;
}

function assessService(daily, split) {
  const result = { status: 'ok', signals: [], trend: null };
  if (!split) return result;
  const pick = (dates, key) => daily.filter((d) => dates.includes(d.date)).map((d) => d[key]);

  // Baseline vs recent medians for every charted metric (the charts show these).
  result.trend = {};
  for (const key of ['p95', 'errorRate', 'requests', 'cost']) {
    const base = median(pick(split.baseline, key));
    const recent = median(pick(split.recent, key));
    result.trend[key] = { base, recent, ratio: ratio(recent, base) };
  }

  const metrics = [
    { key: 'p95', label: 'p95 latency', unit: 'ms', t: THRESHOLDS.p95 },
    { key: 'errorRate', label: 'error rate', unit: '%', t: THRESHOLDS.errorRate },
    { key: 'cost', label: 'daily cost', unit: '$', t: THRESHOLDS.cost },
  ];
  for (const m of metrics) {
    const { base, recent, ratio: r } = result.trend[m.key];
    if (r == null) continue;
    if (m.key === 'errorRate' && recent - base < m.t.minDeltaPct) continue;
    const level = m.t.critical && r >= m.t.critical ? 'critical' : r >= m.t.warning ? 'warning' : null;
    if (!level) continue;
    const since = onsetOfCurrentRun(
      daily.map((d) => ({ date: d.date, value: d[m.key] })),
      (v) => v / base >= m.t.warning,
    );
    result.signals.push({ metric: m.key, label: m.label, unit: m.unit, level, base, recent, ratio: r, since });
  }
  if (result.signals.some((s) => s.level === 'critical')) result.status = 'critical';
  else if (result.signals.length) result.status = 'warning';
  return result;
}

const groupByService = (rows) => {
  const map = new Map();
  for (const r of rows) {
    if (!map.has(r.service)) map.set(r.service, []);
    map.get(r.service).push(r);
  }
  return map;
};

/**
 * Everything the dashboard needs for one filter selection.
 *
 * Two windows are involved on purpose:
 *  - the selected period (from..to) scopes totals, charts and tables;
 *  - trend flags and "vs previous 7 days" always compare the 7 days ending on
 *    `to` with all history before them, whatever `from` is. A short view
 *    therefore never compares a few days against a few days.
 *
 * @param {object[]} records cleaned records, sorted by date
 * @param {{services?: string[], from?: string, to?: string}} filters
 */
export function summarize(records, filters = {}) {
  const rows = filterRecords(records, { services: filters.services, from: filters.from, to: filters.to });
  if (rows.length === 0) {
    return { range: null, recentFrom: null, comparison: null, kpis: null, services: [], insights: [], dates: [] };
  }

  // Selected period, clipped to the data.
  const dates = dateSpan(rows[0].date, rows.at(-1).date);
  // History available for judging trends: everything up to the period's end.
  const history = filterRecords(records, { services: filters.services, to: dates.at(-1) });
  const historyDates = dateSpan(history[0].date, dates.at(-1));
  const split = splitWindow(historyDates);
  const historyByService = groupByService(history);

  const services = [...groupByService(rows)].map(([name, serviceRows]) => {
    const byDate = new Map(historyByService.get(name).map((r) => [r.date, r]));
    const fullDaily = historyDates.map((date) => {
      const r = byDate.get(date);
      return {
        date,
        requests: r?.requests ?? null,
        errors: r?.errors ?? null,
        errorRate: r ? errorRate([r]) : null,
        p95: r?.p95_ms ?? null,
        cost: r?.cost_usd ?? null,
      };
    });
    const daily = fullDaily.filter((d) => d.date >= dates[0]);
    const requests = sum(serviceRows.map((r) => r.requests));
    const cost = sum(serviceRows.map((r) => r.cost_usd));
    const recentRows = split ? historyByService.get(name).filter((r) => split.recent.includes(r.date)) : serviceRows;
    const assessment = assessService(fullDaily, split);
    return {
      service: name,
      region: serviceRows.find((r) => r.region)?.region ?? null,
      days: serviceRows.length,
      requests,
      errors: sum(serviceRows.map((r) => r.errors)),
      errorRate: errorRate(serviceRows),
      p95Median: median(serviceRows.map((r) => r.p95_ms)),
      p95Recent: median(recentRows.map((r) => r.p95_ms)),
      cost,
      costPerMillion: costPerMillion(serviceRows),
      status: assessment.status,
      signals: assessment.signals,
      trend: assessment.trend,
      daily,
    };
  });

  const rank = { critical: 0, warning: 1, ok: 2 };
  services.sort((a, b) => rank[a.status] - rank[b.status] || b.requests - a.requests);

  // Headline numbers for the period, with last-7-days vs the 7 before when history allows.
  const inDates = (set) => history.filter((r) => set.includes(r.date));
  let comparison = null;
  if (split) {
    const prevDates = split.baseline.slice(-split.recentDays);
    comparison = { days: split.recentDays, current: split.recent, previous: prevDates };
  }
  const kpi = (fn, unit) => {
    const value = fn(rows);
    if (!comparison) return { value, unit, change: null };
    const curr = fn(inDates(comparison.current));
    const prev = fn(inDates(comparison.previous));
    return { value, unit, current: curr, previous: prev, change: pctChange(curr, prev) };
  };
  const dailyAvg = (fn) => (rs) => {
    const days = new Set(rs.map((r) => r.date)).size;
    return days ? fn(rs) / days : null;
  };
  const kpis = {
    attention: {
      value: services.filter((s) => s.status !== 'ok').length,
      critical: services.filter((s) => s.status === 'critical').length,
      total: services.length,
    },
    errorRate: kpi(errorRate, '%'),
    requests: kpi(dailyAvg((rs) => sum(rs.map((r) => r.requests))), 'req/day'),
    cost: {
      ...kpi(dailyAvg((rs) => sum(rs.map((r) => r.cost_usd))), '$/day'),
      total: sum(rows.map((r) => r.cost_usd)),
    },
    costPerMillion: kpi(costPerMillion, '$/1M req'),
  };

  const insights = services
    .flatMap((s) => s.signals.map((sig) => ({ service: s.service, ...sig })))
    .sort((a, b) => (a.level === b.level ? b.ratio - a.ratio : a.level === 'critical' ? -1 : 1));

  return {
    range: { from: dates[0], to: dates.at(-1), days: dates.length },
    recentFrom: split ? split.recent[0] : null,
    comparison,
    kpis,
    services,
    insights,
    dates,
  };
}
