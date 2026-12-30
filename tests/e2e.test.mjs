// End-to-end: real server + real worker processes over HTTP.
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

async function waitFor(fn, timeoutMs = 15000, stepMs = 100) {
  const start = Date.now();
  let last;
  while (Date.now() - start < timeoutMs) {
    last = await fn();
    if (last) return last;
    await sleep(stepMs);
  }
  throw new Error(`Timed out waiting. Last value: ${JSON.stringify(last)}`);
}

test('full network flow: two real workers register, finish a verified job, and get paid', async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gw-e2e-'));
  const env = { GW_DB_PATH: path.join(tmp, 'e2e.db'), GW_SWEEP_MS: '200', GW_LEASE_SECONDS: '10', GW_MAX_ATTEMPTS: '2' };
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
      '--categories', 'compute,hash,embedding',
      '--poll-ms', '80',
      '--register',
    ], { stdio: ['ignore', 'pipe', 'pipe'] });
    child.output = '';
    child.stdout.on('data', (d) => { child.output += d; });
    child.stderr.on('data', (d) => { child.output += d; });
    children.push(child);
    return child;
  };

  t.after(async () => {
    for (const c of children) c.kill('SIGTERM');
    await new Promise((r) => server.close(r));
    db.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  spawnWorker('worker-a');
  spawnWorker('worker-b');
  await waitFor(async () => {
    const r = await fetch(`${base}/api/workers`);
    const { workers } = await r.json();
    return workers.length === 2 && workers.every((w) => w.online);
  });

  // New member claims the free allowance.
  const claim = await (await fetch(`${base}/api/allowance/claim`, { method: 'POST' })).json();
  assert.equal(claim.welcomeMicro, 100_000_000);
  assert.equal(claim.monthlyMicro, 0, 'monthly top-up is removed');
  assert.equal(claim.balanceMicro, 100_000_000);
  const secondClaim = await (await fetch(`${base}/api/allowance/claim`, { method: 'POST' })).json();
  assert.equal(secondClaim.welcomeMicro, 0);
  assert.equal(secondClaim.monthlyMicro, 0);
  assert.equal(secondClaim.balanceMicro, 100_000_000);

  // Bad requests are rejected cleanly.
  const badJob = await fetch(`${base}/api/jobs`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ category: 'compute', units: 1, spec: { op: 'not_allowed' } }),
  });
  assert.equal(badJob.status, 400);

  // Submit a compute job.
  const submitRes = await fetch(`${base}/api/jobs`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ category: 'compute', units: 1, spec: { op: 'mandelbrot', width: 16, height: 16, iterations: 60 } }),
  });
  assert.equal(submitRes.status, 201);
  const submitted = await submitRes.json();
  assert.equal(submitted.status, 'queued');
  assert.equal(submitted.tasks.length, 2);

  const done = await waitFor(async () => {
    const j = await (await fetch(`${base}/api/jobs/${submitted.id}`)).json();
    return ['completed', 'failed', 'partial'].includes(j.status) ? j : null;
  });
  assert.equal(done.status, 'completed', `job failed: ${JSON.stringify(done.verifications)}`);
  assert.equal(done.verifications.length, 1);
  assert.equal(done.verifications[0].outcome, 'verified');
  assert.ok(done.tasks.every((t) => t.status === 'completed'));
  assert.equal(done.tasks[0].resultHash, done.tasks[1].resultHash);
  assert.equal(done.verifications[0].canonicalHash, done.tasks[0].resultHash);

  // Two distinct workers did the two replicas.
  const mkt = await (await fetch(`${base}/api/marketplace`)).json();
  const earners = mkt.workers.filter((w) => w.unitsDone === 1);
  assert.equal(earners.length, 2, 'both replicas must come from different workers or be paid twice');
  assert.equal(new Set(done.tasks.map((t) => t.workerId)).size, 2);

  // Ledger: user paid the quoted total, zero left in escrow.
  const ledger = await (await fetch(`${base}/api/ledger`)).json();
  assert.equal(ledger.balanceMicro, 100_000_000 - done.pricing.total);
  assert.ok(ledger.entries.some((e) => e.kind === 'job_escrow'));
  const dash = await (await fetch(`${base}/api/dashboard`)).json();
  assert.equal(dash.flow.spentMicro, done.pricing.total);

  // Analytics API feeds the provider earnings and consumer spending views.
  const analytics = await (await fetch(`${base}/api/analytics`)).json();
  assert.equal(analytics.windowMinutes, 60);
  assert.equal(analytics.provider.series.length, 12);
  assert.equal(analytics.consumer.series.length, 12);
  assert.ok(analytics.provider.totals.earnedMicro > 0);
  assert.equal(analytics.provider.totals.paidReplicas, 2);
  assert.equal(analytics.consumer.totals.jobsSubmitted, 1);
  assert.equal(analytics.consumer.totals.spentMicro, done.pricing.total);
  assert.equal(analytics.consumer.totals.avgCostPerJobMicro, done.pricing.total);
});
