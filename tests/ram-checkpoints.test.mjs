import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import { openDb } from '../src/db.mjs';
import { claimAllowance, ensureAccount } from '../src/ledger.mjs';
import { claimTask, registerWorker, submitJob } from '../src/network.mjs';
import { createRamCheckpoints } from '../src/ram/checkpoints.mjs';
import { createRamStore } from '../src/ram/store.mjs';

const empty = Buffer.alloc(0);
const hash = data => createHash('sha256').update(data).digest('hex');
const miss = { result: { loaded: false } };
const stale = { code: 'STALE' };
const forbidden = { code: 'FORBIDDEN' };
const invalid = { code: 'INVALID' };

function fixture(t) {
  const db = openDb(':memory:');
  t.after(() => db.close());
  const cfg = { workerTokenPepper: 'test', leaseSeconds: 30, maxAttempts: 5 };
  const [provider, a, b] = ['provider', 'a', 'b'].map(name => {
    const { id } = registerWorker(db, { name, ramMb: 8192 }, cfg);
    return db.prepare('SELECT * FROM workers WHERE id=?').get(id);
  });
  const store = createRamStore(db);
  const now = Date.now();
  const sample = (reportSeq, reservedBytes) => ({ reportSeq, sampledAt: now, reservedBytes,
    capacityBytes: 1024, contributableBytes: 1024 - reservedBytes, usedBytes: 0, stagedBytes: 0,
    pressure: false, pressurePct: 10, hostUsedBytes: 1000, availableBytes: 9000, totalBytes: 10000,
    swapUsedBytes: null, platform: 'linux', arch: 'x64' });
  store.report(provider.id, 'boot', sample(1, 0), now, true);
  const slot = store.begin('alice', { op: 'reserve', jobId: 'ram', requestId: 'r', ttlMs: 60000,
    bytes: 256, workerId: provider.id }, 'reserve', 0, new Map(), now);
  const { allocationId, bootId, leaseVersion, commandId, bytes, workerId, expiresAt } = slot.command;
  store.complete(slot, { ok: true, bootId, commandId, telemetry: sample(2, bytes),
    result: { allocationId, bootId, leaseVersion, bytes, workerId, expiresAt } }, 0, 'ack', now);

  ensureAccount(db, 'alice', 'user');
  claimAllowance(db, 'alice');
  const submit = () => submitJob(db, { requester: 'alice', category: 'compute', replicas: 1,
    spec: { op: 'sha256_iter', input: 'input', iterations: 10 } }, cfg);
  const job = submit();
  const ref = { op: 'bindCheckpoint', computeJobId: job.id, requestId: 'bind', jobId: 'ram',
    allocationId, bootId, leaseVersion };
  const claim = worker => claimTask(db, worker.id, '', cfg, Date.now(), {
    worker, signedRamTls: true, ramCheckpoints: true,
  });
  // Control the acknowledgement boundary without depending on Rust or wall-clock expiry.
  const calls = [];
  const bridge = createRamCheckpoints(db, (principal, command, data, guard) => {
    const { promise, resolve } = Promise.withResolvers();
    calls.push({ principal, command, data, guard, resolve });
    return promise;
  });
  const bind = (h = ref, principal = 'alice') => bridge.bind(principal, h, empty, hash(JSON.stringify(h)));
  const metadata = () => db.prepare('SELECT * FROM ram_checkpoint_bindings').get();
  const save = { op: 'checkpointSave', taskId: job.tasks[0].id, attempt: 1, progress: 1 };
  const load = { op: 'checkpointLoad', taskId: save.taskId, attempt: 2 };
  const expire = () => db.exec('UPDATE tasks SET lease_expires=0');
  return { db, provider, a, b, bind, claim, expire, submit, metadata, ref, save, load, calls, worker: bridge.worker };
}

function acknowledge({ command, data, resolve }, body, overrides) {
  const reading = command.op === 'get';
  const result = { objectId: command.objectId, generation: command.generation + (reading ? 0 : 1),
    sizeBytes: reading ? command.length : data.length,
    objectSha256: reading ? hash(body) : hash(data),
    ...reading ? { offset: 0, length: body.length, chunkSha256: hash(body) } : { published: true },
    ...overrides };
  resolve({ ok: true, result, bytes: body ?? empty });
}

test('checkpoint binding requires an unstarted job even after a lease expires', t => {
  const { bind, claim, a, expire } = fixture(t);
  claim(a);
  assert.throws(() => bind(), { code: 'CONFLICT' });
  expire();
  assert.throws(() => bind(), { code: 'CONFLICT' });
});

test('checkpoint binding is exclusive, owner-scoped and refused after staging', t => {
  const { db, ref, bind, metadata, submit, claim, a } = fixture(t);
  assert.throws(() => bind(ref, 'bob'), forbidden);
  assert.throws(() => bind({ ...ref, principal: 'alice' }), invalid);
  assert.throws(() => bind({ ...ref, jobId: 'other' }), forbidden);
  assert.throws(() => bind({ ...ref, leaseVersion: 2 }), stale);
  db.exec('UPDATE ram_allocations SET written_bytes=1');
  assert.throws(() => bind(), { code: 'CONFLICT' });
  assert.equal(metadata(), undefined);
  db.exec('UPDATE ram_allocations SET written_bytes=0');
  assert.deepEqual(bind(), { bound: true, computeJobId: ref.computeJobId });
  assert.deepEqual(bind(), bind({ ...ref, requestId: 'retry' }));
  assert.throws(() => bind({ ...ref, requestId: 'other', computeJobId: submit().id }), { code: 'CONFLICT' });
  assert.throws(() => bind({ ...ref, allocationId: 'other' }), { code: 'CONFLICT' });
  assert.equal(metadata().allocation_id, ref.allocationId);
  claim(a);
  assert.deepEqual(bind(), { bound: true, computeJobId: ref.computeJobId });
});

test('only acknowledged monotone publications restore; damaged or obsolete state is a miss', async t => {
  const { db, ref, bind, a, b, provider, claim, save, load, worker, calls, metadata, expire } = fixture(t);
  bind();
  claim(a);
  const first = createHash('sha256').update('input').digest();
  const next = createHash('sha256').update(first).digest();
  await assert.rejects(worker(b, save, first), forbidden);
  await assert.rejects(worker(provider, save, first), forbidden);
  await assert.rejects(worker(a, { ...save, allocationId: ref.allocationId }, first), invalid);
  await assert.rejects(worker(a, { ...save, progress: 10 }, first), invalid);
  await assert.rejects(worker(a, save, first.subarray(1)), invalid);
  assert.deepEqual(await worker(a, { ...load, attempt: 1 }, empty), miss);
  assert.equal(calls.length, 0);
  const pending = worker(a, save, first);
  const { principal, command, data } = calls[0];
  assert.equal(principal, 'alice');
  assert.equal(command.op, 'create');
  assert.equal(command.chunkSha256, hash(data));
  assert.equal(command.uploadSha256, hash(data));
  assert.equal(metadata().progress, 0);
  acknowledge(calls[0]);
  assert.deepEqual(await pending, { result: { saved: true, progress: 1 } });
  const put = worker(a, { ...save, progress: 2 }, next);
  assert.equal(calls[1].command.op, 'put');
  acknowledge(calls[1]);
  await put;
  assert.equal(metadata().generation, 2);
  assert.equal(JSON.stringify(metadata()).includes(next.toString('hex')), false);
  await assert.rejects(worker(a, save, first), stale);
  expire();
  claim(b);
  await assert.rejects(worker(a, save, first), stale);
  const read = async (body, overrides) => {
    const pending = worker(b, load, empty);
    assert.equal(calls.at(-1).command.generation, 2);
    acknowledge(calls.at(-1), body, overrides);
    return pending;
  };
  assert.deepEqual(await read(data), miss);
  assert.deepEqual(await read(calls[1].data, { generation: 1 }), miss);
  db.exec('UPDATE ram_checkpoint_bindings SET progress=3');
  assert.deepEqual(await read(calls[1].data), miss);
  assert.equal(metadata().restored_attempt, null);
  db.exec('UPDATE ram_checkpoint_bindings SET progress=2');
  assert.deepEqual(await read(calls[1].data), { result: { loaded: true, progress: 2 }, bytes: next });
  assert.equal(metadata().restored_attempt, 2);
  db.exec('UPDATE ram_allocations SET lease_version=2');
  assert.deepEqual(await worker(b, load, empty), miss);
});

test('lease loss before delivery or during save/load fences both references and returned bytes', async t => {
  const { bind, a, b, claim, save, load, worker, calls, metadata, expire } = fixture(t);
  bind();
  claim(a);
  const state = createHash('sha256').update('input').digest();
  const pending = worker(a, save, state);
  acknowledge(calls[0]);
  await pending;
  const writing = worker(a, { ...save, progress: 2 }, createHash('sha256').update(state).digest());
  expire();
  assert.throws(calls[1].guard, stale);
  acknowledge(calls[1]);
  await assert.rejects(writing, stale);
  assert.equal(metadata().generation, 1);
  claim(b);
  const reading = worker(b, load, empty);
  expire();
  acknowledge(calls[2], calls[0].data);
  await assert.rejects(reading, stale);
  assert.equal(metadata().restored_attempt, null);
});
