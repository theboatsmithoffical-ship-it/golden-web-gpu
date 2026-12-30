import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openDb } from '../src/db.mjs';
import { saveCheckpoint, loadCheckpoint, clearCheckpoint, reassignTask } from '../src/checkpoint.mjs';
import { registerWorker } from '../src/network.mjs';

const CFG = { leaseSeconds: 45, maxAttempts: 2, sweepMs: 1000, workerTokenPepper: 'test', defaultUser: 'alice' };

test('checkpoint: save and load round-trips state', () => {
  const db = openDb(':memory:');
  saveCheckpoint(db, 'task_1', 'w_1', { step: 3, partial: 'abc' }, 0.5);
  const cp = loadCheckpoint(db, 'task_1');
  assert.equal(cp.taskId, 'task_1');
  assert.equal(cp.workerId, 'w_1');
  assert.deepEqual(cp.state, { step: 3, partial: 'abc' });
  assert.equal(cp.progress, 0.5);
  clearCheckpoint(db, 'task_1');
  assert.equal(loadCheckpoint(db, 'task_1'), null);
});

test('checkpoint: reassignTask flips leased task to pending', () => {
  const db = openDb(':memory:');
  const w = registerWorker(db, { name: 'w', cpuCores: 2, ramMb: 1024, categories: ['compute'], maxConcurrent: 1 }, CFG);
  // manually insert a job+task leased to w
  db.prepare(`INSERT INTO jobs(id, requester, category, units, replicas, spec, priority, hardware, status, unit_price, cost_per_unit, reward_per_replica, fee_per_unit, quoted_cost, escrow_acct, created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
    .run('job_x', 'alice', 'compute', 1, 1, '{}', 'normal', 'cpu', 'running', 10, 10, 5, 1, 10, 'esc', Date.now());
  db.prepare(`INSERT INTO tasks(id, job_id, unit, replica, category, status, input, created_at, worker_id) VALUES (?,?,?,?,?,?,?,?,?)`)
    .run('task_x', 'job_x', 0, 0, 'compute', 'leased', '{}', Date.now(), w.id);
  assert.equal(reassignTask(db, 'task_x'), true);
  const t = db.prepare('SELECT status, worker_id FROM tasks WHERE id = ?').get('task_x');
  assert.equal(t.status, 'pending');
  assert.equal(t.worker_id, null);
  assert.equal(reassignTask(db, 'task_x'), false);
});
