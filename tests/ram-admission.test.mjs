import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openDb } from '../src/db.mjs';
import { runOp } from '../src/jobs.mjs';
import { balance, claimAllowance, ensureAccount } from '../src/ledger.mjs';
import {
  cancelJob, claimTask, completeTask, getJob, heartbeat, quoteJob, recoverSettlements,
  registerWorker, setWorkerStatus, submitJob, sweep,
} from '../src/network.mjs';
import { workerProfile } from '../src/ram/admission.mjs';
import { createRamStore } from '../src/ram/store.mjs';
import { chooseBackend, rankNodes } from '../src/scheduler.mjs';

const MIB = 1024 ** 2;
const NOW = 1_800_000_000_000;
const cfg = { leaseSeconds: 5, maxAttempts: 3, workerTokenPepper: 'test', env: { GW_RAM_ENABLED: '1' } };

function setup(t, options = {}) {
  const db = openDb(':memory:');
  t.after(() => db.close());
  ensureAccount(db, 'alice', 'user');
  claimAllowance(db, 'alice', NOW);
  const worker = registerWorker(db, { cpuCores: 4, ramMb: 8192, maxConcurrent: 3, ...options }, cfg, NOW);
  const { id, token } = worker;
  const submit = (requirements = {}, extra = {}) => submitJob(db, {
    requester: 'alice', category: 'compute', replicas: 1,
    spec: { op: 'sha256_iter', iterations: 3, ...requirements }, ...extra,
  }, cfg, NOW);
  function check(job, expected, now = NOW, config = cfg) {
    const row = db.prepare('SELECT * FROM workers WHERE id=?').get(id);
    const profile = workerProfile(db, row, config, now);
    assert.equal(chooseBackend(profile, job, now), expected);
    assert.equal(rankNodes([{ profile }], job, now).length, expected ? 1 : 0);
    const result = claimTask(db, id, token, config, now);
    if (expected) assert.equal(result?.task.jobId, job.id);
    else assert.equal(result, null);
    return result;
  }
  return { db, id, token, submit, check };
}

function mixed({ db, id }) {
  const store = createRamStore(db);
  let seq = 0;
  function sample(room, overrides, now = NOW) {
    return {
      platform: 'linux', arch: 'x86_64', sampledAt: now, reportSeq: ++seq,
      totalBytes: 8192 * MIB, availableBytes: 4096 * MIB, hostUsedBytes: 4096 * MIB,
      pressurePct: 50, pressure: false, swapUsedBytes: null,
      ...(room !== undefined && { hostHeadroomBytes: room }),
      capacityBytes: 512 * MIB, contributableBytes: 512 * MIB,
      reservedBytes: 0, usedBytes: 0, stagedBytes: 0, ...overrides,
    };
  }
  function report(room, overrides = {}, bootId = 'boot', now = NOW) {
    const telemetry = sample(room, overrides, now);
    store.report(id, bootId, telemetry, now, true);
    // Simulate only optional fields omitted by M4 stores, leaving all other
    // counters, order, boot and freshness to the actual report path.
    for (const key of ['hostHeadroomBytes', 'runnerBytes', 'maxRamBytes']) {
      if (telemetry[key] !== undefined) db.prepare(`UPDATE ram_providers SET telemetry=json_insert(telemetry, ?, ?)
        WHERE worker_id=?`).run(`$.${key}`, telemetry[key], id);
    }
  }
  const reserve = (bytes, requestId) => store.begin('principal', {
    op: 'reserve', workerId: id, requestId, jobId: 'objects', bytes, ttlMs: 20_000,
  }, requestId, 0, new Map(), NOW);
  return { store, report, reserve, sample };
}

test('validated byte requirements cannot create escrow, remote authority or a GPU escape hatch', t => {
  const { db, submit, check } = setup(t, { gpus: [{ vramMb: 2048 }, { vramMb: 2048 }] });
  const before = balance(db, 'alice');
  for (const invalid of [{ minCpuCores: 0 }, { minRamMb: 0 }, { minRamMb: '1' }, { minRamMb: 1.5 },
    { minRamMb: 2 ** 33 }, { minRamBytes: 2 ** 53 }, { minRamBytes: 1, minRamMb: 1 },
    { minVramMb: -1 }, { requireGpu: 'no' }, { remoteObjectBytes: 1, requester: 'someone', allocationId: 'fake' }]) {
    assert.throws(() => submit(invalid), { code: 'BAD_REQUEST' });
  }
  assert.equal(balance(db, 'alice'), before);
  for (const need of [{ minCpuCores: 5 }, { minVramMb: 4096 }, { minRamBytes: 8192 * MIB + 1 }]) {
    check(submit(need, { hardware: 'gpu', priority: 'high' }), null);
  }
  const gpu = submit({ minVramMb: 2048, minRamMb: 4096 }, { hardware: 'gpu', units: 2 });
  check(gpu, 'gpu'); // Skips the three higher-priority non-fitting jobs.
  check(gpu, null); // Primary VRAM already committed.
  const profile = { cpu: { physicalCores: 4, freeRamMb: 5 }, gpus: [{ vramMb: 8192 }], remoteBytes: 8192 * MIB };
  assert.equal(chooseBackend(profile, { minRamMb: 6 }), null);
  assert.equal(chooseBackend({ ...profile, capacity: 0 }, { requireGpu: true }), null);
});

test('high_mem keeps 8192 MiB; disabled, absent tables and never-enrolled compute remain usable', t => {
  const fixture = setup(t, { maxConcurrent: 1 });
  const { db, submit, check } = fixture;
  const job = submit({}, { hardware: 'high_mem', units: 2 });
  check(job, 'cpu');
  check(job, null);
  cancelJob(db, job.id, 'alice', NOW);
  const { report } = mixed(fixture);
  const ordinary = submit();
  check(ordinary, 'cpu'); // No RAM provider row.
  cancelJob(db, ordinary.id, 'alice', NOW);
  report(4096 * MIB);
  const large = submit({}, { hardware: 'high_mem' });
  check(large, null);
  check(large, 'cpu', NOW, { ...cfg, env: {} });
});

test('mixed ordinary work respects pressure, stale boots, RAM-only status and compute heartbeat', t => {
  const fixture = setup(t);
  const { db, id, token, submit, check } = fixture;
  const { report, store } = mixed(fixture);
  const job = submit();
  report(undefined); // Mixed M4 report has no effective host budget.
  check(job, null);
  report(1024 * MIB, { pressure: true, contributableBytes: 0 });
  check(job, null);
  report(512 * MIB - 1);
  check(job, null);
  report(512 * MIB);
  setWorkerStatus(db, id, token, cfg, 'paused', NOW);
  check(job, null);
  setWorkerStatus(db, id, token, cfg, 'online', NOW);
  check(job, null, NOW + 25_000);
  store.sweep(NOW + 25_000);
  check(job, null, NOW + 25_000);
  const later = NOW + 31_000;
  report(512 * MIB, { contributableBytes: 0 }, 'next', later);
  check(job, null, later); // A fresh provider poll cannot replace the compute heartbeat.
  heartbeat(db, id, token, cfg, later);
  check(job, 'cpu', later); // No free object slots, but safe local capacity.
});

test('the last byte cannot be leased twice in either order, including a rechecked delivery', t => {
  const fixture = setup(t);
  const { db, submit, check } = fixture;
  const { store, report, reserve } = mixed(fixture);
  report(768 * MIB);
  const job = submit({}, { units: 2 });
  const pending = reserve(256 * MIB + 1, 'first');
  assert.equal(reserve(256 * MIB + 1, 'first').waiting, pending.command.commandId);
  check(job, null);
  store.cancel(pending, 'TIMEOUT');
  check(job, 'cpu');
  check(job, null); // Still has slots, not bytes.
  assert.equal(reserve(256 * MIB + 1, 'over').outcome.code, 'CAPACITY');
  const fit = reserve(256 * MIB, 'exact');
  store.deliverable(fit, NOW);
  report(768 * MIB - 1);
  assert.throws(() => store.deliverable(fit, NOW), { code: 'CAPACITY' });
  store.cancel(fit, 'CAPACITY');
  cancelJob(db, job.id, 'alice', NOW);
  assert.ok(reserve(512 * MIB, 'free').command);
});

test('mixed host cap covers runner growth plus pending promises even if a poll already reflects them', t => {
  const fixture = setup(t);
  const { report, reserve } = mixed(fixture);
  const job = fixture.submit({ minRamBytes: 1 });
  report(2048 * MIB);
  reserve(128 * MIB, 'in-flight');
  const observed = { reservedBytes: 128 * MIB, contributableBytes: 0, runnerBytes: 640 * MIB };
  report(640 * MIB, { ...observed, maxRamBytes: 768 * MIB - 1 });
  fixture.check(job, null);
  report(640 * MIB, { ...observed, maxRamBytes: 768 * MIB });
  fixture.check(job, 'cpu');
});

test('quorum does not wait for a pending replica that only a pressured worker could take', t => {
  const fixture = setup(t);
  const { db, submit } = fixture;
  mixed(fixture).report(0, { pressure: true, contributableBytes: 0 });
  const job = submit({}, { replicas: 3 });
  for (let i = 0; i < 2; i++) {
    const { id, token } = registerWorker(db, { ramMb: 2048 }, cfg, NOW);
    const { task } = claimTask(db, id, token, cfg, NOW);
    completeTask(db, id, token, task.id, runOp(job.spec), cfg, NOW);
  }
  const done = getJob(db, job.id);
  assert.equal(done.status, 'completed');
  assert.equal(done.verifications[0].detail.verifiedReplicas, 2);
  assert.equal(balance(db, job.escrowAcct), 0);
});

test('live, staged and used bytes count once; retries release their charge and settle exactly once', t => {
  const fixture = setup(t, { gpuModel: 'board', vramMb: 2048 });
  const { db, id, token, submit, check } = fixture;
  const { store, report, reserve, sample } = mixed(fixture);
  report(1024 * MIB);
  const slot = reserve(512 * MIB, 'live');
  const { allocationId, bootId, workerId, bytes, expiresAt, leaseVersion, commandId } = slot.command;
  const counters = { reservedBytes: bytes, usedBytes: 200 * MIB, stagedBytes: 100 * MIB, contributableBytes: 0 };
  store.complete(slot, { bootId, commandId, ok: true, result: { allocationId, bootId, workerId, bytes, expiresAt, leaseVersion },
    telemetry: sample(512 * MIB, counters) }, 0, 'ok', NOW);
  const quote = quoteJob(db, { category: 'compute', hardware: 'gpu', replicas: 1 }, NOW);
  const job = submit({ minRamMb: 512 }, { hardware: 'gpu' });
  assert.equal(job.pricing.total, quote.total);
  report(1024 * MIB - 1); // A lower engine count cannot erase the live DB promise.
  check(job, null);
  report(512 * MIB, counters);
  const first = check(job, 'gpu');
  const later = NOW + 5001;
  sweep(db, later, cfg);
  const retry = check(job, 'gpu', later);
  assert.equal(first.task.id, retry.task.id);
  assert.equal(retry.task.attempts, 2);
  const complete = () => completeTask(db, id, token, retry.task.id, runOp(job.spec), cfg, later);
  assert.equal(complete().accepted, true);
  assert.throws(complete, { code: 'CONFLICT' });
  assert.equal(recoverSettlements(db, later, cfg).reconciliation.ok, true);
  assert.equal(getJob(db, job.id).verifications.length, 1);
  assert.equal(balance(db, `worker:${id}`), Math.floor(quote.total * 8500 / 10_000));
  assert.equal(balance(db, job.escrowAcct), 0);
});
