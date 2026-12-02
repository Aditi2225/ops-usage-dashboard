// Zero-dependency HTTP server: a small JSON API plus the static page.
//
//   GET /api/meta                         services, date range, data-quality notes
//   GET /api/summary?services=&from=&to=  KPIs, per-service stats, insights
//   GET /api/records?services=&from=&to=&q=&limit=&offset=   cleaned rows

import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { extname, join, normalize, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isValidDate, loadUsageData } from './data.js';
import { filterRecords, summarize } from './metrics.js';

const ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)));
const PUBLIC_DIR = join(ROOT, 'public');
const DEFAULT_DATA_FILE = join(ROOT, 'data', 'service-usage.json');

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
};

const SECURITY_HEADERS = {
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
  'Content-Security-Policy': "default-src 'self'; img-src 'self' data:; style-src 'self'; script-src 'self'",
};

class BadRequest extends Error {}

function send(res, status, body, headers = {}) {
  res.writeHead(status, { ...SECURITY_HEADERS, ...headers });
  res.end(body);
}
const sendJson = (res, status, data) =>
  send(res, status, JSON.stringify(data), { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });

/** Parse and validate the shared filter query parameters. */
export function parseFilters(params, knownServices) {
  const services = (params.get('services') ?? '')
    .split(',')
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);
  const unknown = services.filter((s) => !knownServices.has(s));
  if (unknown.length) throw new BadRequest(`Unknown service: ${unknown.join(', ')}`);

  const from = params.get('from') || undefined;
  const to = params.get('to') || undefined;
  if (from && !isValidDate(from)) throw new BadRequest('"from" must be a date like 2026-10-01');
  if (to && !isValidDate(to)) throw new BadRequest('"to" must be a date like 2026-10-30');
  if (from && to && from > to) throw new BadRequest('"from" must be on or before "to"');

  const q = (params.get('q') ?? '').slice(0, 100);
  return { services, from, to, q };
}

function parseInteger(value, fallback, min, max) {
  if (value == null || value === '') return fallback;
  const n = Number(value);
  if (!Number.isInteger(n) || n < min || n > max) throw new BadRequest(`Expected an integer between ${min} and ${max}`);
  return n;
}

async function serveStatic(pathname, res) {
  let relative;
  try {
    relative = pathname === '/' ? 'index.html' : decodeURIComponent(pathname).replace(/^\/+/, '');
  } catch {
    return send(res, 400, 'Bad request');
  }
  const filePath = normalize(join(PUBLIC_DIR, relative));
  if (!filePath.startsWith(PUBLIC_DIR + sep)) return send(res, 404, 'Not found');
  try {
    const body = await readFile(filePath);
    send(res, 200, body, {
      'Content-Type': MIME[extname(filePath)] ?? 'application/octet-stream',
      'Cache-Control': 'no-cache',
    });
  } catch {
    send(res, 404, 'Not found', { 'Content-Type': 'text/plain; charset=utf-8' });
  }
}

export async function createApp({ dataFile = DEFAULT_DATA_FILE } = {}) {
  const data = await loadUsageData(dataFile);
  const knownServices = new Set(data.services.map((s) => s.name));

  const routes = {
    '/api/meta': () => ({
      services: data.services,
      dateRange: data.dateRange,
      dataQuality: data.issues,
      recordCount: data.records.length,
    }),
    '/api/summary': (params) => summarize(data.records, parseFilters(params, knownServices)),
    '/api/records': (params) => {
      const filters = parseFilters(params, knownServices);
      const limit = parseInteger(params.get('limit'), 50, 1, 500);
      const offset = parseInteger(params.get('offset'), 0, 0, 1e6);
      const rows = filterRecords(data.records, filters).slice().reverse(); // newest first
      return { total: rows.length, limit, offset, rows: rows.slice(offset, offset + limit) };
    },
    '/api/health': () => ({ ok: true }),
  };

  return createServer(async (req, res) => {
    try {
      const url = new URL(req.url, 'http://localhost');
      if (req.method !== 'GET' && req.method !== 'HEAD') {
        return send(res, 405, 'Method not allowed', { Allow: 'GET, HEAD' });
      }
      if (url.pathname.startsWith('/api/')) {
        const handler = routes[url.pathname];
        if (!handler) return sendJson(res, 404, { error: 'Not found' });
        return sendJson(res, 200, handler(url.searchParams));
      }
      return await serveStatic(url.pathname, res);
    } catch (err) {
      if (err instanceof BadRequest) return sendJson(res, 400, { error: err.message });
      console.error(err);
      return sendJson(res, 500, { error: 'Internal server error' });
    }
  });
}

// Run directly: `node src/server.js`
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const port = Number(process.env.PORT) || 3000;
  const server = await createApp({ dataFile: process.env.DATA_FILE || DEFAULT_DATA_FILE });
  server.listen(port, () => console.log(`Ops dashboard running at http://localhost:${port}`));
}
