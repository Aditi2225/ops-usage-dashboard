// Starting the real server process with good and bad configuration.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer } from 'node:net';
import { fileURLToPath } from 'node:url';

const SERVER = fileURLToPath(new URL('../src/server.js', import.meta.url));
const dir = mkdtempSync(join(tmpdir(), 'ops-dashboard-'));
const file = (name, content) => {
  const p = join(dir, name);
  writeFileSync(p, content);
  return p;
};

const freePort = () =>
  new Promise((resolve) => {
    const s = createServer().listen(0, () => {
      const { port } = s.address();
      s.close(() => resolve(port));
    });
  });

/** Run the server; resolve when it prints the ready line or exits. */
function start(env) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [SERVER], { env: { ...process.env, ...env }, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    let err = '';
    const timer = setTimeout(() => finish('timeout'), 8000);
    function finish(how, code = null) {
      clearTimeout(timer);
      resolve({ how, code, out, err, child });
    }
    child.stdout.on('data', (d) => {
      out += d;
      if (out.includes('running at')) finish('ready');
    });
    child.stderr.on('data', (d) => { err += d; });
    child.on('exit', (code) => finish('exited', code));
  });
}

test('starts with the sample data and serves it', async () => {
  const port = await freePort();
  const run = await start({ PORT: String(port) });
  try {
    assert.equal(run.how, 'ready');
    assert.match(run.out, new RegExp(`http://localhost:${port}`));
    const meta = await (await fetch(`http://localhost:${port}/api/meta`)).json();
    assert.equal(meta.recordCount, 239);
  } finally {
    run.child.kill();
  }
});

test('negative: a missing data file exits with a one-line message, not a stack trace', async () => {
  const run = await start({ PORT: String(await freePort()), DATA_FILE: join(dir, 'nope.json') });
  assert.equal(run.how, 'exited');
  assert.equal(run.code, 1);
  assert.match(run.err, /^Could not start: Data file not found: .*nope\.json\s*$/);
  assert.doesNotMatch(run.err, /\bat .*\.js:\d+/); // no stack frames
});

test('negative: a data file that is not JSON exits with the reason', async () => {
  const run = await start({ PORT: String(await freePort()), DATA_FILE: file('bad.json', 'hello') });
  assert.equal(run.code, 1);
  assert.match(run.err, /Could not start: .*bad\.json is not valid JSON/);
});

test('negative: a JSON object instead of rows exits with the reason', async () => {
  const run = await start({ PORT: String(await freePort()), DATA_FILE: file('obj.json', '{"a": 1}') });
  assert.equal(run.code, 1);
  assert.match(run.err, /must contain a JSON array of rows/);
});

test('an empty or unusable data file still starts, so the page can explain and accept an upload', async () => {
  for (const content of ['[]', '[{"day": "2026-10-01"}]']) {
    const port = await freePort();
    const run = await start({ PORT: String(port), DATA_FILE: file(`empty-${port}.json`, content) });
    try {
      assert.equal(run.how, 'ready', content);
      const meta = await (await fetch(`http://localhost:${port}/api/meta`)).json();
      assert.equal(meta.recordCount, 0);
      const summary = await (await fetch(`http://localhost:${port}/api/summary`)).json();
      assert.equal(summary.kpis, null);
    } finally {
      run.child.kill();
    }
  }
});

test('negative: a port already in use gives a hint instead of a crash', async () => {
  const blocker = createServer().listen(0);
  await new Promise((r) => blocker.once('listening', r));
  const { port } = blocker.address();
  try {
    const run = await start({ PORT: String(port) });
    assert.equal(run.code, 1);
    assert.match(run.err, new RegExp(`Port ${port} is already in use. Try: PORT=4000 npm start`));
  } finally {
    blocker.close();
  }
});
