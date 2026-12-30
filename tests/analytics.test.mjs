import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openDb } from '../src/db.mjs';
import { claimAllowance, ensureAccount, balance } from '../src/ledger.mjs';
import { registerWorker, heartbeat, submitJob, claimTask, completeTask } from '../src/network.mjs';
import { runOp } from '../src/jobs.mjs';
import { buildAnalytics } from '../src/analytics.mjs';

const CFG = { leaseSeconds: 45, maxAttempts: 2, sweepMs: 1000, workerTokenPepper: 'test', defaultUser: 'alice' };

function drain(db, workers, now) {
  for (const w of workers) heartbeat(db, w.id, w.token, CFG, now);
  for (let round = 0; round < 20; round++) {
    let did = false;
    for (const w of workers) {
      let a;
      while ((a = claimTask(db, w.id, w.token, CFG, now))) {
        did = true;
        completeTask(db, w.id, w.token, a.task.id, runOp(a.job.spec), CFG, now);
      }
    }
    if (!did) break;
  }
}

test('analytics: provider earnings and consumer spending match ledger and jobs', () => {
  const db = openDb(':memory:');
  const now = Date.UTC(2026, 11, 2, 12, 0, 0);
  ensureAccount(db, 'alice', 'user');
  claimAllowance(db, 'alice', now - 100_000);
  const w1 = registerWorker(db, { name: 'cpu-1', cpuCores: 4, ramMb: 4096, categories: ['hash', 'compute'], maxConcurrent: 2 }, CFG, now);
  const w2 = registerWorker(db, { name: 'cpu-2', cpuCores: 4, ramMb: 4096, categories: ['hash', 'compute'], maxConcurrent: 1 }, CFG, now);

  const job1 = submitJob(db, { requester: 'alice', category: 'hash', units: 1, spec: { op: 'sha256_iter', input: 'one', iterations: 100 } }, CFG, now - 10 * 60_000);
  drain(db, [w1, w2], now - 10 * 60_000);
  const job2 = submitJob(db, { requester: 'alice', category: 'hash', units: 1, spec: { op: 'sha256_iter', input: 'two', iterations: 100 } }, CFG, now - 2 * 60_000);
  drain(db, [w1, w2], now - 2 * 60_000);
  heartbeat(db, w1.id, w1.token, CFG, now);
  heartbeat(db, w2.id, w2.token, CFG, now);

  const analytics = buildAnalytics(db, 'alice', { now });
  assert.equal(analytics.windowMinutes, 60);
  assert.equal(analytics.provider.series.length, 12);
  assert.equal(analytics.consumer.series.length, 12);

  const rewardSum = db.prepare(
    `SELECT COALESCE(SUM(amount), 0) AS v FROM ledger_entries WHERE kind = 'worker_reward'`
  ).get().v;
  assert.equal(analytics.provider.totals.earnedMicro, Number(rewardSum));
  assert.equal(analytics.provider.totals.paidReplicas, 4);
  assert.equal(analytics.provider.totals.workersOnline, 2);
  assert.equal(analytics.provider.totals.capacitySlots, 3);
  assert.equal(analytics.provider.workers.length, 2);
  assert.ok(analytics.provider.workers.every((w) => w.earnedMicro > 0 && w.paidReplicas === 2));
  assert.equal(analytics.provider.series.reduce((n, b) => n + b.earningsMicro, 0), Number(rewardSum));

  const totalCost = job1.pricing.total + job2.pricing.total;
  assert.equal(analytics.consumer.totals.jobsSubmitted, 2);
  assert.equal(analytics.consumer.totals.jobsCompleted, 2);
  assert.equal(analytics.consumer.totals.spentMicro, totalCost);
  assert.equal(analytics.consumer.totals.avgCostPerJobMicro, Math.round(totalCost / 2));
  assert.equal(analytics.consumer.series.reduce((n, b) => n + b.jobs, 0), 2);
  assert.equal(analytics.consumer.series.reduce((n, b) => n + b.quotedMicro, 0), totalCost);
  assert.equal(analytics.consumer.series[11].costPerJobMicro, job2.pricing.total);
  assert.equal(balance(db, 'alice'), 100_000_000 - totalCost);

  const sampleCount = db.prepare('SELECT COUNT(*) AS c FROM metric_samples').get().c;
  assert.equal(Number(sampleCount), 1, 'one live utilization sample is recorded per analytics poll');
  assert.equal(typeof analytics.provider.series[11].utilizationPct, 'number');
});

test('analytics: utilization reflects active leased slots on online workers', () => {
  const db = openDb(':memory:');
  const now = Date.UTC(2026, 11, 2, 12, 0, 0);
  ensureAccount(db, 'alice', 'user');
  claimAllowance(db, 'alice', now - 100_000);
  const w1 = registerWorker(db, { name: 'cpu-1', cpuCores: 4, ramMb: 4096, categories: ['hash'], maxConcurrent: 2 }, CFG, now);
  registerWorker(db, { name: 'cpu-2', cpuCores: 4, ramMb: 4096, categories: ['hash'], maxConcurrent: 1 }, CFG, now);
  submitJob(db, { requester: 'alice', category: 'hash', units: 1, replicas: 2, spec: { op: 'sha256_iter', input: 'lease', iterations: 100 } }, CFG, now);
  const lease = claimTask(db, w1.id, w1.token, CFG, now);
  assert.ok(lease, 'one task is leased to the first worker');

  const analytics = buildAnalytics(db, 'alice', { now });
  assert.equal(analytics.provider.totals.activeTasks, 1);
  assert.equal(analytics.provider.totals.capacitySlots, 3);
  assert.ok(Math.abs(analytics.provider.totals.utilizationPct - (100 / 3)) < 0.01);
  const worker = analytics.provider.workers.find((w) => w.id === w1.id);
  assert.equal(worker.activeTasks, 1);
  assert.equal(worker.utilizationPct, 50);
});
