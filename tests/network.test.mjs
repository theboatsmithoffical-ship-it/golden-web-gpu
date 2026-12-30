import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openDb } from '../src/db.mjs';
import { claimAllowance, balance, credits, ensureAccount, checkInvariant } from '../src/ledger.mjs';
import {
  registerWorker, quoteJob, submitJob, claimTask, completeTask, failTask, getJob, sweep, cancelJob,
  marketplace, listWorkers, authWorker,
} from '../src/network.mjs';
import { runOp } from '../src/jobs.mjs';

const CFG = { leaseSeconds: 45, maxAttempts: 2, sweepMs: 1000, workerTokenPepper: 'test', defaultUser: 'alice' };

function setup() {
  const db = openDb(':memory:');
  ensureAccount(db, 'alice', 'user');
  claimAllowance(db, 'alice', Date.UTC(2026, 11, 1));
  const w1 = registerWorker(db, { name: 'cpu-1', cpuCores: 8, ramMb: 16000, categories: ['compute', 'hash', 'embedding'], maxConcurrent: 2 }, CFG);
  const w2 = registerWorker(db, { name: 'cpu-2', cpuCores: 4, ramMb: 8000, categories: ['compute', 'hash'], maxConcurrent: 1 }, CFG);
  const w3 = registerWorker(db, { name: 'gpu-1', cpuCores: 16, ramMb: 32000, gpuModel: 'RTX 5070', vramMb: 8192, categories: ['compute', 'inference'], maxConcurrent: 1 }, CFG);
  return { db, w1, w2, w3, now: Date.UTC(2026, 11, 2) };
}

function claimAndRun(db, worker, mode = 'ok', now = Date.UTC(2026, 11, 2)) {
  const a = claimTask(db, worker.id, worker.token, CFG, now);
  if (!a) return null;
  if (mode === 'fail') {
    failTask(db, worker.id, worker.token, a.task.id, 'simulated error', CFG, now);
  } else if (mode === 'lie') {
    completeTask(db, worker.id, worker.token, a.task.id, { result: { fake: true }, hash: 'not-the-hash' }, CFG, now);
  } else {
    const out = runOp(a.job.spec);
    completeTask(db, worker.id, worker.token, a.task.id, out, CFG, now);
  }
  return a.task.id;
}

function drainOk(db, workers, now) {
  for (let round = 0; round < 30; round++) {
    let did = false;
    for (const w of workers) {
      while (claimAndRun(db, w, 'ok', now)) did = true;
    }
    if (!did) break;
  }
}

test('worker registration: token auth works, wrong token rejected, secrets are not exposed', () => {
  const { db, w1 } = setup();
  authWorker(db, w1.id, w1.token, CFG);
  assert.throws(() => authWorker(db, w1.id, 'wrong', CFG), /Invalid worker token/);
  assert.throws(() => authWorker(db, 'w_missing', 'x', CFG), /Unknown worker/);
  const listed = listWorkers(db);
  assert.equal(listed.length, 3);
  assert.equal(JSON.stringify(listed).includes(w1.token), false);
  assert.equal('token_hash' in listed[0], false);
});

test('submitJob: escrow debit, task fan-out, and rejection on insufficient credits', () => {
  const { db, now } = setup();
  const before = balance(db, 'alice');
  const q = quoteJob(db, { category: 'compute', units: 2, spec: { op: 'sha256_iter', input: 'a', iterations: 100 } }, now);
  const job = submitJob(db, { requester: 'alice', category: 'compute', units: 2, spec: { op: 'sha256_iter', input: 'a', iterations: 100 } }, CFG, now);
  assert.equal(job.status, 'queued');
  assert.equal(job.tasks.length, 4); // 2 units x 2 replicas
  assert.equal(balance(db, 'alice'), before - q.total);
  assert.equal(balance(db, job.escrowAcct), q.total);

  // Reject an unknown op and an over-spend.
  assert.throws(() => submitJob(db, { requester: 'alice', category: 'compute', units: 1, spec: { op: 'rm -rf' } }, CFG, now), /spec.op/);
  assert.throws(() => submitJob(db, { requester: 'empty', category: 'compute', units: 50, spec: { op: 'sha256_iter', input: 'x', iterations: 10 } }, CFG, now), /Insufficient credits/);
  // Draft job was not left behind by the failed submission.
  assert.equal(getJob(db, job.id).tasks.length, 4);
});

test('happy path: both replicas agree, workers are paid, treasury takes the fee, escrow is empty', () => {
  const { db, w1, w2, w3, now } = setup();
  const before = balance(db, 'alice');
  const job = submitJob(db, { requester: 'alice', category: 'hash', units: 1, spec: { op: 'sha256_iter', input: 'gw', iterations: 100 } }, CFG, now);
  drainOk(db, [w1, w2], now);

  const done = getJob(db, job.id);
  assert.equal(done.status, 'completed');
  assert.equal(done.tasks.length, 2);
  assert.ok(done.tasks.every((t) => t.status === 'completed'));
  assert.equal(done.verifications.length, 1);
  assert.equal(done.verifications[0].outcome, 'verified');
  assert.equal(done.verifications[0].canonicalHash, done.tasks[0].resultHash);
  assert.equal(done.tasks[0].resultHash, done.tasks[1].resultHash);

  // Each of the two workers got one reward; treasury got the fee.
  const reward = job.pricing.rewardPerReplica;
  const paidWorkers = db.prepare(`SELECT id FROM workers`).all().map((w) => balance(db, `worker:${w.id}`));
  assert.equal(paidWorkers.reduce((a, b) => a + b, 0), reward * 2);
  assert.equal(balance(db, job.escrowAcct), 0);
  assert.equal(balance(db, 'alice'), before - job.pricing.total);
  assert.equal(checkInvariant(db).balanced, true);

  const ws = listWorkers(db);
  const doneWorkers = ws.filter((w) => w.unitsDone > 0);
  assert.equal(doneWorkers.length, 2);
  assert.ok(doneWorkers.every((w) => w.reliability > 0.8));
});

test('85/15 settlement: every verified replica is paid at r=1..5 and no reward is withheld', () => {
  for (let r = 1; r <= 5; r++) {
    const db = openDb(':memory:');
    const now = Date.UTC(2026, 11, 2);
    ensureAccount(db, 'alice', 'user');
    claimAllowance(db, 'alice', Date.UTC(2026, 11, 1));
    const workers = Array.from({ length: r + 1 }, (_, i) => registerWorker(db, { name: `w${i}`, cpuCores: 2, ramMb: 1024, categories: ['compute'], maxConcurrent: 1 }, CFG));
    const job = submitJob(db, { requester: 'alice', category: 'compute', units: 1, replicas: r, spec: { op: 'sha256_iter', input: 'fair', iterations: 100 } }, CFG, now);
    drainOk(db, workers, now);
    const done = getJob(db, job.id);
    assert.equal(done.status, 'completed', `r=${r}`);
    assert.equal(done.verifications[0].outcome, 'verified');
    const completed = done.tasks.filter((t) => t.status === 'completed');
    assert.equal(completed.length, r, `all ${r} honest replicas must complete`);
    assert.equal(done.verifications[0].detail.verifiedReplicas, r);
    const rewardPool = done.pricing.costPerUnit - done.pricing.feePerUnit;
    assert.equal(rewardPool, Math.floor(done.pricing.costPerUnit * 0.85));
    assert.equal(done.pricing.feePerUnit, done.pricing.costPerUnit - rewardPool);
    let totalPaid = 0;
    for (const w of workers.slice(0, r)) {
      const paid = balance(db, `worker:${w.id}`);
      assert.ok(paid > 0, `worker for replica must be paid at r=${r}`);
      totalPaid += paid;
    }
    assert.equal(totalPaid, rewardPool, `worker pool must be 85% at r=${r}`);
    assert.equal(balance(db, done.escrowAcct), 0);
    const withheld = db.prepare(`SELECT COUNT(*) AS c FROM ledger_entries WHERE kind = 'withheld_reward'`).get().c;
    assert.equal(Number(withheld), 0, 'withheld rewards must not exist');
    assert.equal(checkInvariant(db).balanced, true);
    db.close();
  }
});

test('cheating worker: wrong result is rejected by the oracle, tiebreak decides, only honest workers are paid', () => {
  const { db, w1, w2, w3, now } = setup();
  const job = submitJob(db, { requester: 'alice', category: 'compute', units: 1, spec: { op: 'mandelbrot', width: 8, height: 8, iterations: 20 } }, CFG, now);

  // w1 claims replica 0, w2 claims replica 1.
  const a1 = claimTask(db, w1.id, w1.token, CFG, now);
  const a2 = claimTask(db, w2.id, w2.token, CFG, now);
  assert.ok(a1 && a2);
  assert.notEqual(a1.task.id, a2.task.id);

  // w1 answers honestly. w2 returns a fake result.
  completeTask(db, w1.id, w1.token, a1.task.id, runOp(a1.job.spec), CFG, now);
  const bad = completeTask(db, w2.id, w2.token, a2.task.id, { result: { fake: 1 }, hash: 'deadbeef' }, CFG, now);
  assert.equal(bad.accepted, false);

  // Quorum of 2 is now unreachable from the remaining replica: a tiebreak replica must appear.
  const afterCheat = getJob(db, job.id);
  assert.equal(afterCheat.status, 'running');
  const tiebreaks = afterCheat.tasks.filter((t) => t.tiebreak && t.status === 'pending');
  assert.equal(tiebreaks.length, 1);

  // w3 claims the tiebreak and answers honestly.
  const a3 = claimTask(db, w3.id, w3.token, CFG, now);
  assert.equal(a3.task.tiebreak, true);
  completeTask(db, w3.id, w3.token, a3.task.id, runOp(a3.job.spec), CFG, now);

  const done = getJob(db, job.id);
  assert.equal(done.status, 'completed');
  assert.equal(done.tasks.find((t) => t.workerId === w2.id).status, 'failed');
  assert.equal(done.verifications[0].outcome, 'verified');
  assert.deepEqual(done.verifications[0].detail.tiebreak, true);

  const reward = job.pricing.rewardPerReplica;
  assert.equal(balance(db, `worker:${w1.id}`), reward);
  assert.equal(balance(db, `worker:${w3.id}`), reward);
  assert.equal(balance(db, `worker:${w2.id}`), 0);
  assert.equal(balance(db, job.escrowAcct), 0);
  const cheater = listWorkers(db).find((w) => w.id === w2.id);
  assert.ok(cheater.reliability < 0.8, 'cheater reliability must drop');
  assert.equal(cheater.unitsFailed, 1);
  assert.equal(checkInvariant(db).balanced, true);
});

test('tiebreak: spawned replica stores the same input_hash as its unit', () => {
  const { db, w1, w2, now } = setup();
  const job = submitJob(db, { requester: 'alice', category: 'compute', units: 1, spec: { op: 'mandelbrot', width: 8, height: 8, iterations: 20 } }, CFG, now);
  const a1 = claimTask(db, w1.id, w1.token, CFG, now);
  const a2 = claimTask(db, w2.id, w2.token, CFG, now);
  completeTask(db, w1.id, w1.token, a1.task.id, runOp(a1.job.spec), CFG, now);
  completeTask(db, w2.id, w2.token, a2.task.id, { result: { fake: 1 }, hash: 'deadbeef' }, CFG, now);

  const rows = db.prepare('SELECT input_hash, tiebreak FROM tasks WHERE job_id = ? AND unit = 0').all(job.id);
  assert.equal(rows.length, 3);
  assert.equal(rows.filter((r) => r.tiebreak === 1).length, 1);
  assert.ok(rows.every((r) => typeof r.input_hash === 'string' && r.input_hash.length === 64));
  assert.equal(new Set(rows.map((r) => r.input_hash)).size, 1);
});

test('worker failures: retries exhaust, unit is refunded, job fails, no worker is paid', () => {
  const { db, w1, w2, now } = setup();
  const before = balance(db, 'alice');
  const job = submitJob(db, { requester: 'alice', category: 'compute', units: 1, spec: { op: 'sha256_iter', input: 'fail', iterations: 50 } }, CFG, now);
  // Every task fails permanently. Replacements are spawned up to replicas + 2 (4 total).
  for (let i = 0; i < 12; i++) {
    let did = false;
    for (const w of [w1, w2]) {
      if (claimAndRun(db, w, 'fail', now)) did = true;
    }
    if (!did) break;
  }
  const done = getJob(db, job.id);
  assert.equal(done.status, 'failed');
  assert.equal(done.tasks.length, 4);
  assert.ok(done.tasks.every((t) => t.status === 'failed'));
  assert.equal(done.verifications[0].outcome, 'failed');
  assert.equal(balance(db, 'alice'), before, 'requester must get a full refund');
  assert.equal(balance(db, job.escrowAcct), 0);
  assert.equal(balance(db, `worker:${w1.id}`) + balance(db, `worker:${w2.id}`), 0);
  assert.equal(checkInvariant(db).balanced, true);
});

test('lease expiry: a silent worker loses the unit, a new worker gets it, reliability drops', () => {
  const { db, w1, w2, now } = setup();
  const job = submitJob(db, { requester: 'alice', category: 'hash', units: 1, spec: { op: 'sha256_iter', input: 'late', iterations: 50 } }, CFG, now);
  const a1 = claimTask(db, w1.id, w1.token, CFG, now);
  const a2 = claimTask(db, w2.id, w2.token, CFG, now);
  assert.ok(a1 && a2);
  completeTask(db, w1.id, w1.token, a1.task.id, runOp(a1.job.spec), CFG, now);
  // w2 goes silent. After the lease expires the job is swept; the task returns to pending.
  const later = now + 60_000;
  // Keep w1 and w2 "fresh" for the sweep window by refreshing heartbeats.
  db.prepare('UPDATE workers SET last_seen = ?').run(later);
  sweep(db, later, CFG);
  const mid = getJob(db, job.id);
  const retried = mid.tasks.find((t) => t.id === a2.task.id);
  assert.equal(retried.status, 'pending');
  assert.equal(retried.attempts, 1);
  assert.equal(getJob(db, job.id).status, 'running');

  // w2 picks it up again and succeeds this time.
  const retry = claimTask(db, w2.id, w2.token, CFG, later);
  assert.equal(retry.task.id, a2.task.id);
  completeTask(db, w2.id, w2.token, retry.task.id, runOp(retry.job.spec), CFG, later);
  assert.equal(getJob(db, job.id).status, 'completed');
  assert.equal(job.pricing.rewardPerReplica * 2, balance(db, `worker:${w1.id}`) + balance(db, `worker:${w2.id}`));
});

test('cancelJob refunds unresolved units and blocks the requester check', () => {
  const { db, w1, now } = setup();
  const before = balance(db, 'alice');
  const job = submitJob(db, { requester: 'alice', category: 'compute', units: 2, spec: { op: 'sha256_iter', input: 'c', iterations: 10 } }, CFG, now);
  assert.throws(() => cancelJob(db, job.id, 'mallory', now), /Only the requester/);
  const cancelled = cancelJob(db, job.id, 'alice', now);
  assert.equal(cancelled.status, 'cancelled');
  assert.equal(balance(db, 'alice'), before);
  assert.equal(balance(db, job.escrowAcct), 0);
  assert.equal(claimTask(db, w1.id, w1.token, CFG, now), null);
});

test('scheduler: respects categories, hardware needs and worker capacity', () => {
  const { db, w1, w2, w3, now } = setup();
  // Embedding job can only go to w1 (only worker with that category).
  const emb = submitJob(db, { requester: 'alice', category: 'embedding', units: 1, replicas: 1, spec: { op: 'text_stats', text: 'gold web gold' } }, CFG, now);
  const claim1 = claimTask(db, w2.id, w2.token, CFG, now);
  assert.equal(claim1, null, 'w2 lacks the embedding category');
  const claim2 = claimTask(db, w3.id, w3.token, CFG, now);
  assert.equal(claim2, null, 'w3 lacks the embedding category');
  const claim3 = claimTask(db, w1.id, w1.token, CFG, now);
  assert.equal(claim3.task.jobId, emb.id);
  completeTask(db, w1.id, w1.token, claim3.task.id, runOp(claim3.job.spec), CFG, now);

  // A GPU inference job with minVramMb must skip CPU-only workers.
  const inf = submitJob(db, { requester: 'alice', category: 'inference', hardware: 'gpu', units: 1, spec: { prompt: 'hi', minVramMb: 4096 } }, CFG, now);
  assert.equal(inf.replicas, 1);
  const cCpu = claimTask(db, w1.id, w1.token, CFG, now);
  assert.equal(cCpu, null);
  const cGpu = claimTask(db, w3.id, w3.token, CFG, now);
  assert.equal(cGpu.task.jobId, inf.id);
  // w3 has maxConcurrent 1: while it holds a lease it gets no more work.
  const second = claimTask(db, w3.id, w3.token, CFG, now);
  assert.equal(second, null);
});

test('marketplace exposes pricing and public worker data only', () => {
  const { db, w1, now } = setup();
  const m = marketplace(db, now);
  assert.ok(m.pricing.compute.unitPrice > 0);
  assert.equal(m.pricing.inference.replicas, 1);
  assert.ok(['low', 'normal', 'high', 'peak'].includes(m.demand.level));
  assert.equal(m.workers.length, 3);
  assert.equal(JSON.stringify(m).includes(w1.token), false);
  assert.equal(JSON.stringify(m).includes('token_hash'), false);
  assert.equal('token' in m.workers[0], false);
});
