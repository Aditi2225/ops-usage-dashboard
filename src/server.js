// Zero-dependency HTTP server: a small JSON API plus the static page.
//
//   GET  /api/meta?dataset=                         services, date range, data-quality notes
//   GET  /api/summary?dataset=&services=&from=&to=  KPIs, per-service stats, insights
//   GET  /api/records?dataset=&services=&from=&to=&q=&limit=&offset=
//   POST /api/datasets   body: the JSON file   ->  { id, name, ... }
//
// `dataset` defaults to "sample" (the file the server was started with).
// Uploads live in memory only: never written to disk, gone on restart, and
// reachable only by their random id.

import { createServer } from 'node:http';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { extname, join, normalize, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DataError, datasetFromText, isValidDate, loadUsageData } from './data.js';
import { filterRecords, summarize } from './metrics.js';

const ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)));
const PUBLIC_DIR = join(ROOT, 'public');
const DEFAULT_DATA_FILE = join(ROOT, 'data', 'service-usage.json');
export const MAX_UPLOAD_BYTES = 5 * 1024 * 1024;
export const MAX_UPLOADS = 20;
export const SAMPLE_ID = 'sample';

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.json': 'application/json; charset=utf-8',
};

const SECURITY_HEADERS = {
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
  'Content-Security-Policy': "default-src 'self'; img-src 'self' data:; style-src 'self'; script-src 'self'",
};

class HttpError extends Error {
  constructor(status, message, details) {
    super(message);
    this.status = status;
    this.details = details;
  }
}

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
  if (unknown.length) throw new HttpError(400, `Unknown service: ${unknown.join(', ')}`);

  const from = params.get('from') || undefined;
  const to = params.get('to') || undefined;
  if (from && !isValidDate(from)) throw new HttpError(400, '"from" must be a date like 2026-10-01');
  if (to && !isValidDate(to)) throw new HttpError(400, '"to" must be a date like 2026-10-30');
  if (from && to && from > to) throw new HttpError(400, '"from" must be on or before "to"');

  const q = (params.get('q') ?? '').slice(0, 100);
  return { services, from, to, q };
}

function parseInteger(value, fallback, min, max) {
  if (value == null || value === '') return fallback;
  const n = Number(value);
  if (!Number.isInteger(n) || n < min || n > max) throw new HttpError(400, `Expected an integer between ${min} and ${max}`);
  return n;
}

/** Read a request body as UTF-8, refusing anything over `limit` bytes. */
function readBody(req, limit) {
  return new Promise((resolveBody, reject) => {
    const declared = Number(req.headers['content-length']);
    if (declared > limit) {
      req.resume();
      return reject(new HttpError(413, `File is too large (max ${limit / 1024 / 1024} MB).`));
    }
    const chunks = [];
    let size = 0;
    const onData = (chunk) => {
      size += chunk.length;
      if (size > limit) {
        // Stop buffering and discard the rest, so the client still receives a readable 413.
        req.off('data', onData);
        req.resume();
        reject(new HttpError(413, `File is too large (max ${limit / 1024 / 1024} MB).`));
        return;
      }
      chunks.push(chunk);
    };
    req.on('data', onData);
    req.on('end', () => resolveBody(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

/** Keep a display name for an uploaded file: printable, short, no paths. */
function cleanFileName(value) {
  let name = 'upload.json';
  try {
    name = decodeURIComponent(String(value ?? '')) || name;
  } catch {
    /* keep the default */
  }
  return name.split(/[\\/]/).pop().replace(/[^\w.\- ()]/g, '').slice(0, 80) || 'upload.json';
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

function describe(id, dataset) {
  return {
    id,
    name: dataset.name,
    uploaded: id !== SAMPLE_ID,
    recordCount: dataset.records.length,
    serviceCount: dataset.services.length,
    dateRange: dataset.dateRange,
    issueCount: dataset.issues.length,
  };
}

export async function createApp({ dataFile = DEFAULT_DATA_FILE } = {}) {
  const sample = await loadUsageData(dataFile);
  const datasets = new Map([[SAMPLE_ID, { ...sample, name: 'Sample data', knownServices: new Set(sample.services.map((s) => s.name)) }]]);

  const getDataset = (params) => {
    const id = params.get('dataset') || SAMPLE_ID;
    const dataset = datasets.get(id);
    if (!dataset) throw new HttpError(404, 'That uploaded file is no longer available (uploads are cleared when the server restarts). Upload it again.');
    return dataset;
  };

  const getRoutes = {
    '/api/meta': (params) => {
      const d = getDataset(params);
      return {
        dataset: describe(params.get('dataset') || SAMPLE_ID, d),
        services: d.services,
        dateRange: d.dateRange,
        dataQuality: d.issues,
        recordCount: d.records.length,
      };
    },
    '/api/summary': (params) => {
      const d = getDataset(params);
      return summarize(d.records, parseFilters(params, d.knownServices));
    },
    '/api/records': (params) => {
      const d = getDataset(params);
      const filters = parseFilters(params, d.knownServices);
      const limit = parseInteger(params.get('limit'), 50, 1, 500);
      const offset = parseInteger(params.get('offset'), 0, 0, 1e6);
      const rows = filterRecords(d.records, filters).slice().reverse(); // newest first
      return { total: rows.length, limit, offset, rows: rows.slice(offset, offset + limit) };
    },
    '/api/health': () => ({ ok: true }),
  };

  async function upload(req) {
    const type = String(req.headers['content-type'] ?? '');
    if (type && !/^(application\/json|text\/plain|application\/octet-stream)\b/i.test(type)) {
      throw new HttpError(415, 'Upload the file as JSON.');
    }
    const name = cleanFileName(req.headers['x-file-name']);
    const text = await readBody(req, MAX_UPLOAD_BYTES);
    let data;
    try {
      data = datasetFromText(text, name);
    } catch (err) {
      if (err instanceof DataError) throw new HttpError(422, err.message, err.details);
      throw err;
    }
    const id = randomUUID();
    datasets.set(id, { ...data, name, knownServices: new Set(data.services.map((s) => s.name)) });
    // Bound memory: drop the oldest upload (Map keeps insertion order; the sample is first and stays).
    if (datasets.size > MAX_UPLOADS + 1) {
      const oldest = [...datasets.keys()].find((k) => k !== SAMPLE_ID);
      datasets.delete(oldest);
    }
    return describe(id, datasets.get(id));
  }

  return createServer(async (req, res) => {
    try {
      const url = new URL(req.url, 'http://localhost');
      if (url.pathname === '/api/datasets') {
        if (req.method !== 'POST') return send(res, 405, 'Method not allowed', { Allow: 'POST' });
        return sendJson(res, 201, await upload(req));
      }
      if (req.method !== 'GET' && req.method !== 'HEAD') {
        return send(res, 405, 'Method not allowed', { Allow: 'GET, HEAD' });
      }
      if (url.pathname.startsWith('/api/')) {
        const handler = getRoutes[url.pathname];
        if (!handler) return sendJson(res, 404, { error: 'Not found' });
        return sendJson(res, 200, handler(url.searchParams));
      }
      return await serveStatic(url.pathname, res);
    } catch (err) {
      if (err instanceof HttpError) return sendJson(res, err.status, { error: err.message, ...(err.details ? { details: err.details } : {}) });
      console.error(err);
      return sendJson(res, 500, { error: 'Internal server error' });
    }
  });
}

// Run directly: `node src/server.js`
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const port = Number(process.env.PORT) || 3000;
  try {
    const server = await createApp({ dataFile: process.env.DATA_FILE || DEFAULT_DATA_FILE });
    server.on('error', (err) => {
      console.error(err.code === 'EADDRINUSE' ? `Port ${port} is already in use. Try: PORT=4000 npm start` : err.message);
      process.exit(1);
    });
    server.listen(port, () => console.log(`Ops dashboard running at http://localhost:${port}`));
  } catch (err) {
    if (!(err instanceof DataError)) throw err;
    console.error(`Could not start: ${err.message}`);
    process.exit(1);
  }
}
