import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openDb } from '../src/db.mjs';
import { claimAllowance, ensureAccount, balance, credits, transfer, TREASURY, reconcileLedger } from '../src/ledger.mjs';
import {
  registerWorker, submitJob, claimTask, completeTask, getJob, recoverSettlements, reconcileSettlements,
} from '../src/network.mjs';
import { runOp } from '../src/jobs.mjs';

const CFG = { leaseSeconds: 45, maxAttempts: 3, sweepMs: 1000, workerTokenPepper: 'test', defaultUser: 'alice' };

function setup() {
  const db = openDb(':memory:');
  const now = Date.UTC(2026, 11, 2);
  ensureAccount(db, 'alice', 'user');
  claimAllowance(db, 'alice', Date.UTC(2026, 11, 1));
  const w1 = registerWorker(db, { name: 'w1', cpuCores: 4, ramMb: 2048, categories: ['hash'], maxConcurrent: 2 }, CFG);
  const w2 = registerWorker(db, { name: 'w2', cpuCores: 4, ramMb: 2048, categories: ['hash'], maxConcurrent: 2 }, CFG);
  return { db, w1, w2, now };
}

test('ledger: same idempotency key does not post twice', () => {
  const db = openDb(':memory:');
  ensureAccount(db, 'alice', 'user');
  const key = 'grant:alice:1';
  transfer(db, { from: TREASURY, to: 'alice', amount: credits(5), kind: 'test_grant', idempotencyKey: key });
  transfer(db, { from: TREASURY, to: 'alice', amount: credits(5), kind: 'test_grant', idempotencyKey: key });
  assert.equal(balance(db, 'alice'), credits(5));
  assert.equal(Number(db.prepare('SELECT COUNT(*) AS c FROM ledger_entries').get().c), 1);
  assert.equal(reconcileLedger(db).ok, true);
});

test('settlement: repeating recovery does not pay twice and reconciliation stays clean', () => {
  const { db, w1, w2, now } = setup();
  const job = submitJob(db, { requester: 'alice', category: 'hash', units: 1, spec: { op: 'sha256_iter', input: 'once', iterations: 50 } }, CFG, now);

  for (const w of [w1, w2]) {
    const a = claimTask(db, w.id, w.token, CFG, now);
    completeTask(db, w.id, w.token, a.task.id, runOp(a.job.spec), CFG, now);
  }
  const done = getJob(db, job.id);
  assert.equal(done.status, 'completed');
  const entriesBefore = Number(db.prepare('SELECT COUNT(*) AS c FROM ledger_entries').get().c);
  const payouts = [balance(db, `worker:${w1.id}`), balance(db, `worker:${w2.id}`)];

  recoverSettlements(db, now + 1000, CFG);
  recoverSettlements(db, now + 2000, CFG);

  assert.equal(Number(db.prepare('SELECT COUNT(*) AS c FROM ledger_entries').get().c), entriesBefore);
  assert.deepEqual([balance(db, `worker:${w1.id}`), balance(db, `worker:${w2.id}`)], payouts);
  assert.equal(balance(db, job.escrowAcct), 0);
  const report = reconcileSettlements(db);
  assert.equal(report.ok, true);
  assert.equal(report.ledger.duplicatePayments.length, 0);
  assert.equal(report.pendingKeys, 0);
});

test('recovery: an interrupted settlement with completed tasks but no verification is settled', () => {
  const { db, w1, w2, now } = setup();
  const job = submitJob(db, { requester: 'alice', category: 'hash', units: 1, spec: { op: 'sha256_iter', input: 'recover', iterations: 50 } }, CFG, now);
  const a1 = claimTask(db, w1.id, w1.token, CFG, now);
  const a2 = claimTask(db, w2.id, w2.token, CFG, now);
  const out = runOp(a1.job.spec);

  // Simulate a crash before settlement: results are stored, but no verification or payment exists.
  for (const a of [a1, a2]) {
    db.prepare(`UPDATE tasks SET status = 'completed', result = ?, result_hash = ?, completed_at = ? WHERE id = ?`)
      .run(JSON.stringify(out.result), out.hash, now, a.task.id);
  }
  assert.equal(Number(db.prepare('SELECT COUNT(*) AS c FROM verifications WHERE job_id = ?').get(job.id).c), 0);
  assert.equal(balance(db, job.escrowAcct), job.pricing.total);

  const report = recoverSettlements(db, now + 1000, CFG);
  const done = getJob(db, job.id);
  assert.equal(done.status, 'completed');
  assert.equal(done.verifications.length, 1);
  assert.equal(balance(db, job.escrowAcct), 0);
  assert.equal(balance(db, `worker:${w1.id}`) + balance(db, `worker:${w2.id}`), job.pricing.rewardPerReplica * 2);
  assert.equal(report.reconciliation.ok, true);
});

test('reconciliation: detects a duplicate payment entry', () => {
  const { db, w1, w2, now } = setup();
  const job = submitJob(db, { requester: 'alice', category: 'hash', units: 1, spec: { op: 'sha256_iter', input: 'dup', iterations: 20 } }, CFG, now);
  for (const w of [w1, w2]) {
    const a = claimTask(db, w.id, w.token, CFG, now);
    completeTask(db, w.id, w.token, a.task.id, runOp(a.job.spec), CFG, now);
  }
  const pay = db.prepare(`SELECT * FROM ledger_entries WHERE kind = 'worker_reward' LIMIT 1`).get();
  db.prepare(
    `INSERT INTO ledger_entries(tx_id, from_acct, to_acct, amount, kind, memo, idem_key, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
  ).run('tx_duplicate', pay.from_acct, pay.to_acct, pay.amount, pay.kind, pay.memo, 'manual-dup', now);
  const report = reconcileSettlements(db);
  assert.equal(report.ok, false);
  assert.ok(report.ledger.duplicatePayments.length >= 1);
});
