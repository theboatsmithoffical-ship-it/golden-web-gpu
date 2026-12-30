import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openDb } from '../src/db.mjs';
import { loadConfig } from '../src/config.mjs';
import { createServer } from '../src/server.mjs';
import { claimAllowance, ensureAccount, balance, credits, checkInvariant } from '../src/ledger.mjs';
import {
  registerWorker, submitJob, claimTask, completeTask, withdrawWorkerEarnings, listJobs,
} from '../src/network.mjs';
import { runOp } from '../src/jobs.mjs';

const CFG = { leaseSeconds: 45, maxAttempts: 3, sweepMs: 1000, workerTokenPepper: 'test', defaultUser: 'alice' };

function setup() {
  const db = openDb(':memory:');
  const now = Date.UTC(2026, 11, 2);
  ensureAccount(db, 'alice', 'user');
  claimAllowance(db, 'alice', Date.UTC(2026, 11, 1));
  const w1 = registerWorker(db, { name: 'w1', cpuCores: 4, ramMb: 2048, categories: ['hash'], maxConcurrent: 2 }, CFG, now, 'alice');
  const w2 = registerWorker(db, { name: 'w2', cpuCores: 4, ramMb: 2048, categories: ['hash'], maxConcurrent: 2 }, CFG, now, 'alice');
  return { db, w1, w2, now };
}

test('submitJob: same idempotencyKey returns the same job and debits once', () => {
  const { db, now } = setup();
  const before = balance(db, 'alice');
  const req = {
    requester: 'alice', category: 'hash', units: 1, idempotencyKey: 'submit-once',
    spec: { op: 'sha256_iter', input: 'idem', iterations: 20 },
  };
  const first = submitJob(db, req, CFG, now);
  const second = submitJob(db, req, CFG, now);
  assert.equal(second.id, first.id);
  assert.equal(second.quote.total, first.quote.total);
  assert.equal(listJobs(db, { requester: 'alice' }).length, 1);
  assert.equal(balance(db, 'alice'), before - first.pricing.total);
  assert.equal(checkInvariant(db).balanced, true);
});

test('worker withdrawal: owner withdraws once and other users are blocked', () => {
  const { db, w1, w2, now } = setup();
  const job = submitJob(db, { requester: 'alice', category: 'hash', units: 1, spec: { op: 'sha256_iter', input: 'pay', iterations: 20 } }, CFG, now);
  for (const w of [w1, w2]) {
    const a = claimTask(db, w.id, w.token, CFG, now);
    completeTask(db, w.id, w.token, a.task.id, runOp(a.job.spec), CFG, now);
  }
  const earned = balance(db, `worker:${w1.id}`);
  assert.ok(earned > 0);
  const aliceBefore = balance(db, 'alice');

  assert.throws(() => withdrawWorkerEarnings(db, w1.id, 'mallory', {}, now), /Only the worker owner/);
  const first = withdrawWorkerEarnings(db, w1.id, 'alice', { idempotencyKey: 'payout-1' }, now);
  assert.equal(first.amountMicro, earned);
  assert.equal(balance(db, `worker:${w1.id}`), 0);
  assert.equal(balance(db, 'alice'), aliceBefore + earned);
  const second = withdrawWorkerEarnings(db, w1.id, 'alice', { idempotencyKey: 'payout-1' }, now);
  assert.deepEqual(second, first);
  assert.equal(balance(db, 'alice'), aliceBefore + earned);
  assert.equal(balance(db, job.escrowAcct), 0);
  assert.equal(checkInvariant(db).balanced, true);
});

test('server: health and audit routes expose settlement status and audit entries', async (t) => {
  const db = openDb(':memory:');
  const cfg = loadConfig({ GW_USER: 'alice' });
  const server = createServer({ db, cfg, env: {} });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  t.after(() => new Promise((r) => server.close(r)));
  const base = `http://127.0.0.1:${server.address().port}`;

  const claim = await fetch(`${base}/api/allowance/claim`, { method: 'POST' });
  assert.equal(claim.status, 200);
  const reg = await fetch(`${base}/api/workers/register`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ name: 'w', cpuCores: 2, ramMb: 1024, categories: ['hash'] }),
  });
  assert.equal(reg.status, 201);
  const worker = await reg.json();

  const health = await fetch(`${base}/api/health`);
  assert.equal(health.status, 200);
  const h = await health.json();
  assert.equal(h.ok, true);
  assert.equal(h.settlement.escrowIssues.length, 0);

  const audit = await (await fetch(`${base}/api/audit?limit=10`)).json();
  assert.ok(audit.entries.some((e) => e.action === 'worker.register' && e.subject === worker.id));
});
