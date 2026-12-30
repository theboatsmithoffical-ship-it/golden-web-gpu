import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openDb } from '../src/db.mjs';
import { runOp } from '../src/jobs.mjs';
import { balance, claimAllowance, ensureAccount } from '../src/ledger.mjs';
import {
  claimTask, completeTask, failTask, getJob, recoverSettlements, registerWorker, submitJob, sweep,
} from '../src/network.mjs';

const now = Date.UTC(2026, 11, 1);
const cfg = { leaseSeconds: 2, maxAttempts: 3, workerTokenPepper: 'test' };
const spec = { op: 'sha256_iter', input: 'retry', iterations: 50 };

function setup(t) {
  const db = openDb(':memory:');
  t.after(() => db.close());
  ensureAccount(db, 'alice', 'user');
  claimAllowance(db, 'alice', now);
  const [a, b, provider] = ['a', 'b', 'provider'].map(name =>
    registerWorker(db, { name, cpuCores: 4, ramMb: 8192 }, cfg, now));
  const submit = priority => submitJob(db, { requester: 'alice', category: 'compute', replicas: 1, spec, priority }, cfg, now);
  function boundJob() {
    const job = submit('high');
    // Only the bridge's binding survives. No live allocation is required for a retry.
    db.exec('CREATE TABLE ram_checkpoint_bindings(job_id TEXT PRIMARY KEY, worker_id TEXT NOT NULL)');
    db.prepare('INSERT INTO ram_checkpoint_bindings VALUES (?, ?)').run(job.id, provider.id);
    return job;
  }
  const signed = (w, attempt) => ({ worker: db.prepare('SELECT * FROM workers WHERE id = ?').get(w.id), signedRamTls: true, attempt });
  const claim = (w, at = now) => claimTask(db, w.id, '', cfg, at, { ...signed(w), ramCheckpoints: true });
  return { db, a, b, provider, submit, boundJob, signed, claim };
}

test('only bound jobs need signed TLS opt-in and a worker independent of the provider', t => {
  const { db, a, provider, submit, boundJob, signed, claim } = setup(t);
  const legacy = submit('normal');
  const plain = claim(a).task;
  assert.equal(plain.jobId, legacy.id);
  assert.equal('ramCheckpoint' in plain || 'attempt' in plain, false);
  assert.equal(completeTask(db, a.id, a.token, plain.id, runOp(spec), cfg, now).accepted, true);

  const job = boundJob();
  assert.equal(claimTask(db, a.id, a.token, cfg, now, { ramCheckpoints: true }), null);
  assert.equal(claimTask(db, a.id, '', cfg, now, signed(a)), null);
  assert.equal(claimTask(db, a.id, '', cfg, now, { ...signed(a), signedRamTls: false, ramCheckpoints: true }), null);
  assert.equal(claim(provider), null);
  const ordinary = submit('normal');
  const skipped = claim(provider).task;
  assert.equal(skipped.jobId, ordinary.id);
  assert.equal('ramCheckpoint' in skipped || 'attempt' in skipped, false);
  const assignment = claim(a);
  assert.equal(assignment.task.id, job.tasks[0].id);
  assert.equal(assignment.task.ramCheckpoint, true);
  assert.equal(assignment.task.attempt, 1);
  assert.equal(assignment.task.attempts, assignment.task.attempt);
  assert.deepEqual(assignment.job.spec, spec);
});

test('both report paths fence expired and reissued leases; only the final worker is paid once', t => {
  const { db, a, b, boundJob, signed, claim } = setup(t);
  const job = boundJob();
  const first = claim(a).task;
  const out = runOp(spec);
  function rejectBoth(w, at, opts, code = 'CONFLICT') {
    assert.throws(() => completeTask(db, w.id, w.token, first.id, out, cfg, at, opts), { code });
    assert.throws(() => failTask(db, w.id, w.token, first.id, 'late', cfg, at, opts), { code });
  }
  rejectBoth(a, now, { attempt: 1 }, 'UNAUTHORIZED');
  rejectBoth(a, now, { ...signed(a, 1), signedRamTls: false }, 'UNAUTHORIZED');
  rejectBoth(a, now, signed(a));
  rejectBoth(a, now, signed(a, '1'));
  rejectBoth(b, now, signed(b, 1));
  const expiry = now + cfg.leaseSeconds * 1000;
  rejectBoth(a, expiry, signed(a, 1)); // Not swept yet.
  sweep(db, expiry + 1, cfg);
  assert.equal(getJob(db, job.id).tasks[0].status, 'pending');
  const second = claim(a, expiry + 1).task;
  assert.equal(second.id, first.id);
  assert.equal(second.attempt, 2);
  rejectBoth(a, expiry + 2, signed(a, first.attempt));

  const later = expiry + 1 + cfg.leaseSeconds * 1000 + 1;
  const third = claim(b, later).task;
  assert.equal(third.id, first.id);
  assert.equal(third.attempt, 3);
  assert.equal(third.ramCheckpoint, true);
  rejectBoth(a, later, signed(a, third.attempt));
  assert.equal(balance(db, job.escrowAcct), job.pricing.total);
  const finish = payload => completeTask(db, b.id, '', third.id, payload, cfg, later, signed(b, third.attempt));
  assert.deepEqual(finish(out), { accepted: true, hash: out.hash });
  assert.deepEqual(finish(out), { accepted: true, hash: out.hash });
  assert.throws(() => finish({ ...out, result: {} }), { code: 'CONFLICT' });
  rejectBoth(b, later, signed(b, second.attempt));
  assert.equal(recoverSettlements(db, later + 1, cfg).reconciliation.ok, true);
  const done = getJob(db, job.id);
  assert.equal(done.status, 'completed');
  assert.deepEqual(done.verifications.map(v => v.canonicalHash), [out.hash]);
  assert.equal(balance(db, job.escrowAcct), 0);
  assert.equal(balance(db, `worker:${a.id}`), 0);
  assert.equal(balance(db, `worker:${b.id}`), job.pricing.rewardPoolPerUnit);
  const entries = db.prepare('SELECT kind FROM ledger_entries WHERE from_acct = ? ORDER BY id').all(job.escrowAcct);
  assert.deepEqual(entries.map(e => e.kind), ['worker_reward', 'network_fee']);
});

test('a current failure allows a replacement task, fenced by task ID even at the same attempt', t => {
  const { db, a, boundJob, signed, claim } = setup(t);
  const job = boundJob();
  const first = claim(a).task;
  const fail = () => failTask(db, a.id, '', first.id, 'runner stopped', cfg, now, signed(a, first.attempt));
  assert.equal(fail().ok, true);
  const replacement = claim(a).task;
  assert.equal(replacement.jobId, job.id);
  assert.notEqual(replacement.id, first.id);
  assert.equal(replacement.ramCheckpoint, true);
  assert.equal(replacement.attempt, first.attempt);
  assert.throws(fail, { code: 'CONFLICT' });
  assert.throws(() => completeTask(db, a.id, '', first.id, runOp(spec), cfg, now, signed(a, 1)), { code: 'CONFLICT' });
  assert.equal(completeTask(db, a.id, '', replacement.id, runOp(spec), cfg, now, signed(a, 1)).accepted, true);
});
