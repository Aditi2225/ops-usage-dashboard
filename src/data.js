// Data loading and cleaning.
//
// The raw feed is "one row per service per day". It has rough edges, so every
// row passes through cleanRecords(), which never silently changes data: each
// fix is recorded as an issue (for the page's "Data notes" panel) and as a flag
// on the affected row (for the records table).

import { readFile } from 'node:fs/promises';

const NUMERIC_FIELDS = ['requests', 'errors', 'p95_ms', 'cost_usd'];
export const REQUIRED_FIELDS = ['date', 'service', 'requests', 'errors', 'p95_ms', 'cost_usd'];
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

/** "Payments-API " -> "payments-api", "Web Gateway" -> "web-gateway" */
export function normalizeService(name) {
  return String(name).trim().toLowerCase().replace(/[\s_]+/g, '-');
}

/** True for a real calendar date in YYYY-MM-DD form (rejects 2026-02-30). */
export function isValidDate(value) {
  if (typeof value !== 'string' || !DATE_RE.test(value)) return false;
  const d = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === value;
}

/** Inclusive list of YYYY-MM-DD dates between two dates. */
export function dateSpan(from, to) {
  const out = [];
  const end = new Date(`${to}T00:00:00Z`);
  for (let d = new Date(`${from}T00:00:00Z`); d <= end; d.setUTCDate(d.getUTCDate() + 1)) {
    out.push(d.toISOString().slice(0, 10));
  }
  return out;
}

function toNumber(value) {
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (typeof value === 'string' && value.trim() !== '' && Number.isFinite(Number(value))) return Number(value);
  return null;
}

function median(values) {
  const v = values.filter((x) => x != null).sort((a, b) => a - b);
  if (v.length === 0) return null;
  const mid = Math.floor(v.length / 2);
  return v.length % 2 ? v[mid] : (v[mid - 1] + v[mid]) / 2;
}

/**
 * How far a row sits from a service's typical day: mean absolute log-ratio of
 * requests and p95 against that service's medians. 0 = typical; ln(2) ≈ 0.69
 * means "about 2x off". Used to settle conflicting rows for the same day.
 */
function distanceFromProfile(row, profile) {
  const parts = [];
  for (const field of ['requests', 'p95_ms']) {
    if (row[field] > 0 && profile[field] > 0) parts.push(Math.abs(Math.log(row[field] / profile[field])));
  }
  return parts.length ? parts.reduce((a, b) => a + b, 0) / parts.length : Infinity;
}

const fmtDay = (iso) =>
  new Date(`${iso}T00:00:00Z`).toLocaleDateString('en-US', { month: 'short', day: 'numeric', timeZone: 'UTC' });

/**
 * Clean the raw rows.
 * @param {unknown} raw parsed JSON
 * @returns {{ records: object[], issues: object[], services: object[], dateRange: {min: string, max: string} }}
 */
export function cleanRecords(raw) {
  if (!Array.isArray(raw)) throw new DataError('Usage data must be a JSON array of rows.');

  const issues = [];
  const addIssue = (issue) => issues.push({ severity: 'warning', ...issue });

  // 1. Row-level validation and normalisation.
  const rows = [];
  const unparseable = [];
  const renamed = new Map(); // raw name -> canonical name
  raw.forEach((r, index) => {
    if (!r || typeof r !== 'object' || !isValidDate(r.date) || typeof r.service !== 'string' || !r.service.trim()) {
      unparseable.push(index);
      return;
    }
    const flags = [];
    const service = normalizeService(r.service);
    if (service !== r.service) {
      renamed.set(r.service, service);
      flags.push('renamed');
    }
    const row = {
      date: r.date,
      service,
      region: typeof r.region === 'string' ? r.region.trim() : null,
      flags,
      _index: index,
    };
    for (const field of NUMERIC_FIELDS) row[field] = toNumber(r[field]);

    if (row.requests == null || row.requests < 0) {
      unparseable.push(index);
      return;
    }
    if (row.errors == null || row.errors < 0 || row.errors > row.requests) {
      row.errors = null;
      flags.push('invalid-errors');
    }
    if (row.p95_ms == null || row.p95_ms < 0) {
      row.p95_ms = null;
      flags.push('missing-p95');
    }
    if (row.cost_usd == null || row.cost_usd < 0) {
      row.rawCost = r.cost_usd;
      row.cost_usd = null;
      flags.push('invalid-cost');
    }
    rows.push(row);
  });

  if (unparseable.length) {
    addIssue({
      type: 'dropped-unparseable',
      title: `${unparseable.length} unreadable row${unparseable.length > 1 ? 's' : ''} dropped`,
      detail: 'Missing or invalid date, service name or request count.',
      action: 'Excluded from all numbers.',
      rows: unparseable,
    });
  }
  for (const [from, to] of renamed) {
    addIssue({
      type: 'service-name',
      severity: 'info',
      title: `Service name "${from}" normalised to "${to}"`,
      detail: 'Service names are compared case-insensitively, ignoring surrounding spaces.',
      action: 'Treated as the same service.',
      rows: rows.filter((r) => r.flags.includes('renamed')).map((r) => r._index),
    });
  }

  // 2. Exact duplicates: same day, same service, same values. Keep the first.
  const fingerprint = (r) =>
    JSON.stringify([r.date, r.service, r.region, r.requests, r.errors, r.p95_ms, r.cost_usd]);
  const seen = new Map();
  const deduped = [];
  for (const row of rows) {
    const key = fingerprint(row);
    if (seen.has(key)) {
      addIssue({
        type: 'duplicate',
        severity: 'info',
        title: `Duplicate row for ${row.service} on ${fmtDay(row.date)}`,
        detail: 'Two identical rows for the same service and day.',
        action: 'Counted once.',
        rows: [seen.get(key), row._index],
      });
      continue;
    }
    seen.set(key, row._index);
    deduped.push(row);
  }

  // 3. Conflicting rows: same service and day, different values. Keep the row
  //    that matches the service's own history; quarantine the other(s).
  const groups = new Map();
  for (const row of deduped) {
    const key = `${row.date}|${row.service}`;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(row);
  }
  const profiles = new Map(); // service -> typical day, built from unambiguous rows only
  for (const group of groups.values()) {
    if (group.length !== 1) continue;
    const r = group[0];
    if (!profiles.has(r.service)) profiles.set(r.service, { requests: [], p95_ms: [] });
    profiles.get(r.service).requests.push(r.requests);
    profiles.get(r.service).p95_ms.push(r.p95_ms);
  }
  for (const [service, p] of profiles) {
    profiles.set(service, { requests: median(p.requests), p95_ms: median(p.p95_ms) });
  }
  const datesByService = new Map();
  for (const row of deduped) {
    if (!datesByService.has(row.service)) datesByService.set(row.service, new Set());
    datesByService.get(row.service).add(row.date);
  }

  const records = [];
  for (const group of groups.values()) {
    if (group.length === 1) {
      records.push(group[0]);
      continue;
    }
    const { service, date } = group[0];
    const profile = profiles.get(service);
    const ranked = [...group].sort(
      (a, b) => distanceFromProfile(a, profile ?? {}) - distanceFromProfile(b, profile ?? {}),
    );
    const [keep, ...rejected] = ranked;
    records.push(keep);
    for (const bad of rejected) {
      // Does the rejected row look like another service that is missing this day?
      let likelyOwner = null;
      let best = Math.log(1.5); // must be within ~1.5x of that service's typical day
      for (const [other, otherProfile] of profiles) {
        if (other === service || datesByService.get(other)?.has(date)) continue;
        const d = distanceFromProfile(bad, otherProfile);
        if (d < best) {
          best = d;
          likelyOwner = other;
        }
      }
      addIssue({
        type: 'conflict',
        title: `Conflicting ${service} rows on ${fmtDay(date)}`,
        detail:
          `Row #${bad._index + 1} in the file (${bad.requests.toLocaleString('en-US')} requests, p95 ${bad.p95_ms ?? '–'} ms) ` +
          `doesn't match ${service}'s usual traffic` +
          (likelyOwner ? `, but closely matches ${likelyOwner}, which has no row that day — probably mislabelled.` : '.'),
        action: `Kept the row that fits ${service}'s history; excluded the other` +
          (likelyOwner ? ` rather than guessing it into ${likelyOwner}.` : '.'),
        rows: [keep._index, bad._index],
        likelyOwner,
      });
    }
  }

  records.sort((a, b) => a.date.localeCompare(b.date) || a.service.localeCompare(b.service));

  // 4. Field-level fixes (reported per type, after dedupe so counts are honest).
  const flagged = (flag) => records.filter((r) => r.flags.includes(flag));
  const listRows = (rs) => rs.map((r) => `${r.service} ${fmtDay(r.date)}`).join(', ');
  const p95Missing = flagged('missing-p95');
  if (p95Missing.length) {
    addIssue({
      type: 'missing-p95',
      severity: 'info',
      title: `${p95Missing.length} day${p95Missing.length > 1 ? 's' : ''} missing p95 latency`,
      detail: listRows(p95Missing),
      action: 'Shown as a gap; latency figures use the days that have a value.',
      rows: p95Missing.map((r) => r._index),
    });
  }
  const badCost = flagged('invalid-cost');
  if (badCost.length) {
    addIssue({
      type: 'invalid-cost',
      title: `${badCost.length} negative or missing cost value${badCost.length > 1 ? 's' : ''}`,
      detail: badCost.map((r) => `${r.service} ${fmtDay(r.date)}: ${r.rawCost}`).join(', '),
      action: 'Treated as unknown (not as a refund), so spend totals exclude it.',
      rows: badCost.map((r) => r._index),
    });
  }
  const badErrors = flagged('invalid-errors');
  if (badErrors.length) {
    addIssue({
      type: 'invalid-errors',
      title: `${badErrors.length} invalid error count${badErrors.length > 1 ? 's' : ''}`,
      detail: listRows(badErrors),
      action: 'Excluded from error-rate figures.',
      rows: badErrors.map((r) => r._index),
    });
  }

  // 5. Missing days: services without a row for a day inside the data window.
  const allDates = records.map((r) => r.date).sort();
  const dateRange = { min: allDates[0] ?? null, max: allDates.at(-1) ?? null };
  const byService = new Map();
  for (const r of records) {
    if (!byService.has(r.service)) byService.set(r.service, { dates: new Set(), regions: new Map() });
    const s = byService.get(r.service);
    s.dates.add(r.date);
    if (r.region) s.regions.set(r.region, (s.regions.get(r.region) ?? 0) + 1);
  }
  if (dateRange.min) {
    const span = dateSpan(dateRange.min, dateRange.max);
    for (const [service, s] of byService) {
      const missing = span.filter((d) => !s.dates.has(d));
      if (missing.length) {
        addIssue({
          type: 'missing-day',
          severity: 'info',
          title: `${service} has no data for ${missing.map(fmtDay).join(', ')}`,
          detail: 'No usable row was reported for this service on that day.',
          action: 'Shown as a gap in charts; nothing is filled in.',
          rows: [],
          service,
          dates: missing,
        });
      }
    }
  }

  const services = [...byService]
    .map(([name, s]) => ({
      name,
      // most common region, in case a service ever reports from more than one
      region: [...s.regions].sort((a, b) => b[1] - a[1])[0]?.[0] ?? null,
    }))
    .sort((a, b) => a.name.localeCompare(b.name));

  const order = { warning: 0, info: 1 };
  issues.sort((a, b) => order[a.severity] - order[b.severity]);

  if (raw.length > 0 && records.length === 0) {
    const shape = describeShape(raw);
    issues.unshift({
      severity: 'warning',
      type: 'no-usable-rows',
      title: 'No usable rows in this file',
      detail: shape.missing.length
        ? `Missing field${shape.missing.length > 1 ? 's' : ''}: ${shape.missing.join(', ')}. Found: ${shape.found.join(', ') || 'nothing'}.`
        : 'Every row had an invalid date, service name or request count.',
      action: `Each row needs ${REQUIRED_FIELDS.join(', ')} (region is optional).`,
      rows: [],
    });
  }

  return {
    records: records.map(({ _index, rawCost, ...r }) => ({ ...r, sourceRow: _index })),
    issues,
    services,
    dateRange,
  };
}

/** A problem with the input file that should be shown to a person, not logged as a crash. */
export class DataError extends Error {
  constructor(message, details = {}) {
    super(message);
    this.name = 'DataError';
    this.details = details;
  }
}

/**
 * Compare the fields a file actually has with the ones we need, so a rejected
 * file can say *why* ("missing p95_ms; found latency_ms") instead of "no data".
 */
export function describeShape(rows) {
  const found = new Set();
  for (const r of rows.slice(0, 50)) {
    if (r && typeof r === 'object' && !Array.isArray(r)) Object.keys(r).forEach((k) => found.add(k));
  }
  return {
    expected: REQUIRED_FIELDS,
    found: [...found].slice(0, 20),
    missing: REQUIRED_FIELDS.filter((f) => !found.has(f)),
  };
}

/**
 * Parse file text into an array of rows. Accepts a top-level array, or an
 * object wrapping one under a common key ({"data": [...]}, {"rows": [...]}, ...).
 */
export function parseUsageText(text, sourceName = 'file') {
  const trimmed = String(text ?? '').replace(/^﻿/, '').trim();
  if (!trimmed) throw new DataError(`${sourceName} is empty.`);
  let parsed;
  try {
    parsed = JSON.parse(trimmed);
  } catch (err) {
    throw new DataError(`${sourceName} is not valid JSON (${err.message}).`);
  }
  if (Array.isArray(parsed)) return parsed;
  if (parsed && typeof parsed === 'object') {
    for (const key of ['data', 'rows', 'records', 'items', 'usage']) {
      if (Array.isArray(parsed[key])) return parsed[key];
    }
  }
  throw new DataError(`${sourceName} must contain a JSON array of rows, like [{"date": "2026-10-01", ...}].`);
}

/**
 * Parse and clean in one step, rejecting files with nothing usable in them.
 * @param {{ allowEmpty?: boolean }} options allowEmpty keeps an empty dataset (used for the server's own file)
 */
export function datasetFromText(text, sourceName, { allowEmpty = false } = {}) {
  const raw = parseUsageText(text, sourceName);
  const data = cleanRecords(raw);
  if (data.records.length === 0 && !allowEmpty) {
    if (raw.length === 0) throw new DataError(`${sourceName} has no rows.`);
    const shape = describeShape(raw);
    throw new DataError(
      shape.missing.length
        ? `None of the ${raw.length} rows in ${sourceName} could be used: missing ${shape.missing.join(', ')}.`
        : `None of the ${raw.length} rows in ${sourceName} could be used: dates, service names or request counts are invalid.`,
      shape,
    );
  }
  return data;
}

export async function loadUsageData(filePath) {
  let text;
  try {
    text = await readFile(filePath, 'utf8');
  } catch (err) {
    throw new DataError(err.code === 'ENOENT' ? `Data file not found: ${filePath}` : `Could not read ${filePath}: ${err.message}`);
  }
  return datasetFromText(text, filePath, { allowEmpty: true });
}
