// End-to-end: a worker crashes mid-job; its lease expires, the task is
// re-queued and completed by another worker; credits settle.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { loadConfig } from '../src/config.mjs';
import { openDb } from '../src/db.mjs';
import { createServer } from '../src/server.mjs';

const ROOT = path.resolve(import.meta.dirname, '..');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function waitFor(fn, timeoutMs = 30000, stepMs = 100) {
  const start = Date.now();
  let last;
  while (Date.now() - start < timeoutMs) {
    last = await fn();
    if (last) return last;
    await sleep(stepMs);
  }
  throw new Error(`Timed out. Last: ${JSON.stringify(last)}`);
}

test('CPU worker recovers after a crash: leased task re-queued and job completes', async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gw-rec-'));
  const env = { GW_DB_PATH: path.join(tmp, 'rec.db'), GW_SWEEP_MS: '200', GW_LEASE_SECONDS: '2', GW_MAX_ATTEMPTS: '3' };
  const cfg = loadConfig(env);
  const db = openDb(cfg.dbPath);
  const server = createServer({ db, cfg, env: {} });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const port = server.address().port;
  const base = `http://127.0.0.1:${port}`;
  const children = [];

  const spawnWorker = (name) => {
    const child = spawn(process.execPath, [
      path.join(ROOT, 'src', 'worker.mjs'),
      '--coordinator', base,
      '--name', name,
      '--creds', path.join(tmp, `${name}.json`),
      '--categories', 'compute,hash',
      '--poll-ms', '60',
      '--register',
    ], { stdio: ['ignore', 'pipe', 'pipe'] });
    child.output = '';
    child.stdout.on('data', (d) => { child.output += d; });
    child.stderr.on('data', (d) => { child.output += d; });
    children.push(child);
    return child;
  };

  t.after(async () => {
    for (const c of children) { try { c.kill('SIGKILL'); } catch {} }
    await new Promise((r) => server.close(r));
    db.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  const wa = spawnWorker('wa');
  const wb = spawnWorker('wb');
  const wc = spawnWorker('wc');

  await waitFor(async () => {
    const r = await fetch(`${base}/api/workers`);
    const { workers } = await r.json();
    return workers.length === 3 && workers.every((w) => w.online);
  });

  await (await fetch(`${base}/api/allowance/claim`, { method: 'POST' })).json();

  const submitRes = await fetch(`${base}/api/jobs`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ category: 'compute', units: 1, spec: { op: 'mandelbrot', width: 8, height: 8, iterations: 20 } }),
  });
  assert.equal(submitRes.status, 201);
  const submitted = await submitRes.json();

  // Wait until at least one task is leased, then crash worker wa.
  await waitFor(async () => {
    const j = await (await fetch(`${base}/api/jobs/${submitted.id}`)).json();
    return j.tasks.some((t) => t.status === 'leased' || t.status === 'completed');
  }, 10000, 50);
  try { wa.kill('SIGKILL'); } catch {}

  // Job should still complete via recovery.
  const done = await waitFor(async () => {
    const j = await (await fetch(`${base}/api/jobs/${submitted.id}`)).json();
    return ['completed', 'failed', 'partial'].includes(j.status) ? j : null;
  }, 30000, 200);

  assert.equal(done.status, 'completed', `job not completed: ${JSON.stringify(done.verifications)}`);
  assert.equal(done.verifications[0].outcome, 'verified');

  // Credits settled: user spent, workers earned.
  const ledger = await (await fetch(`${base}/api/ledger`)).json();
  assert.ok(ledger.balanceMicro < 100_000_000, 'user should have spent credits');
  const mkt = await (await fetch(`${base}/api/marketplace`)).json();
  const earners = mkt.workers.filter((w) => w.unitsDone >= 1);
  assert.ok(earners.length >= 1, 'at least one worker earned');

  // Keep remaining children referenced.
  void wb; void wc;
});