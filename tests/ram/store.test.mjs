import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { openDb } from '../../src/db.mjs';
import { createRamStore } from '../../src/ram/store.mjs';

const now = 1_800_000_000_000;
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');
const reserve = { op: 'reserve', jobId: 'job', requestId: 'first', bytes: 80, ttlMs: 30_000 };

let nextReportSeq = 1;
function sample(reservedBytes = 0, overrides = {}) {
  return {
    reportSeq: nextReportSeq++,
    sampledAt: now, capacityBytes: 100, reservedBytes, usedBytes: 0, stagedBytes: 0,
    pressure: false, pressurePct: 20, contributableBytes: 100 - reservedBytes,
    hostUsedBytes: 200, availableBytes: 800, totalBytes: 1000, swapUsedBytes: null,
    platform: 'linux', arch: 'x86_64', ...overrides,
  };
}

function setup(t, maxRequesterBytes, maxJobBytes) {
  const db = openDb(':memory:');
  t.after(() => db.close());
  const store = createRamStore(db, { maxRequesterBytes, maxJobBytes });
  store.report('worker', 'boot', sample(), now, true);
  const busy = new Map();
  const begin = (header, principal = 'alice', bytes = 0) =>
    store.begin(principal, header, header.requestId, bytes, busy, now);
  const allocation = () => db.prepare('SELECT * FROM ram_allocations').get();
  const provider = () => db.prepare('SELECT * FROM ram_providers WHERE worker_id=?').get('worker');
  return { db, store, begin, busy, allocation, provider };
}

function leaseFor(slot) {
  const { allocationId, bootId, workerId, bytes, expiresAt, leaseVersion } = slot.command;
  return { allocationId, bootId, workerId, bytes, expiresAt, leaseVersion };
}

function complete(store, slot, result, telemetry = sample(80), bytes = Buffer.alloc(0)) {
  const { bootId, commandId } = slot.command;
  return store.complete(slot, { ok: true, commandId, bootId, result, telemetry }, bytes.length, 'reply', now,
    bytes.length ? sha256(bytes) : undefined);
}

test('pending bytes are exclusive, and only matching confirmations create leases and receipts', t => {
  const { db, store, begin, busy, allocation } = setup(t);
  const pending = begin(reserve);
  busy.set(pending.workerId, pending);
  assert.equal(allocation(), undefined);
  assert.equal(db.prepare('SELECT pending_bytes FROM ram_receipts').get().pending_bytes, 80);
  assert.equal(begin(reserve).waiting, pending.command.commandId);
  assert.equal(begin({ ...reserve, requestId: 'other' }).outcome.code, 'UNAVAILABLE');
  assert.throws(() => store.begin('alice', reserve, 'different', 0, busy, now), { code: 'CONFLICT' });
  const lease = leaseFor(pending);
  assert.throws(() => complete(store, pending, { ...lease, bytes: 81 }), { code: 'INVALID' });
  assert.throws(() => complete(store, pending, lease, sample()), { code: 'INVALID' });
  assert.equal(allocation(), undefined);
  const outcome = complete(store, pending, lease);
  busy.clear();
  assert.equal(allocation().status, 'active');
  assert.deepEqual(begin(reserve).outcome, outcome);
  assert.equal(store.acknowledged('worker', 'boot', pending.command.commandId, 'reply', now), true);
  assert.equal(store.acknowledged('worker', 'boot', pending.command.commandId, 'other', now), false);
  assert.equal(allocation().operations, 1);
  assert.equal(db.prepare('SELECT count(*) AS n FROM idempotency_keys').get().n, 0);
  assert.equal(begin({ ...reserve, requestId: 'third', bytes: 21 }).outcome.code, 'CAPACITY');
  assert.equal(begin({ ...reserve, requestId: 'last', bytes: 20 }).workerId, 'worker');
});

test('lease ownership, renewal, stale-version rejection and idempotent release survive retries', t => {
  const { store, begin, allocation } = setup(t);
  const slot = begin(reserve);
  const lease = leaseFor(slot);
  complete(store, slot, lease);
  const ref = { jobId: 'job', allocationId: lease.allocationId, bootId: lease.bootId, leaseVersion: 1 };
  const release = { ...ref, requestId: 'release', op: 'release' };
  assert.equal(begin(release, 'mallory').outcome.code, 'FORBIDDEN');
  assert.equal(begin({ ...release, jobId: 'other' }).outcome.code, 'FORBIDDEN');
  const renew = begin({ ...ref, requestId: 'renew', op: 'renew', ttlMs: 45_000 });
  assert.equal(Object.hasOwn(renew.command, 'workerId'), false);
  assert.equal(allocation().lease_version, 1);
  complete(store, renew, { ...lease, expiresAt: now + 45_000, leaseVersion: 2 });
  assert.equal(begin(release).outcome.code, 'STALE');
  const current = begin({ ...release, requestId: 'current', leaseVersion: 2 });
  complete(store, current, { released: true }, sample());
  assert.equal(allocation().status, 'released');
  assert.deepEqual(begin({ ...release, requestId: 'again', leaseVersion: 2 }).outcome.result, { released: true });
  assert.equal(allocation().operations, 3);
});

test('object generations, read ranges and usage change only with validated worker replies', t => {
  const { db, store, begin, allocation } = setup(t);
  const slot = begin(reserve);
  complete(store, slot, leaseFor(slot));
  const ref = { jobId: 'job', allocationId: slot.command.allocationId, bootId: 'boot', leaseVersion: 1, objectId: 'o' };
  const data = Buffer.from('0123456789abcdef');
  const objectSha256 = sha256(data);
  const write = { ...ref, op: 'create', requestId: 'write', generation: 0, uploadId: 'u',
    totalBytes: 16, offset: 0, chunkOffset: 0, chunkSha256: objectSha256, uploadSha256: objectSha256 };
  const create = begin(write, 'alice', 16);
  const meta = { objectId: 'o', generation: 1, sizeBytes: 16, objectSha256 };
  const outcome = complete(store, create, { ...meta, published: true }, sample(80, { usedBytes: 16 }));
  assert.equal(db.prepare('SELECT object_sha256 FROM ram_objects').get().object_sha256, objectSha256);
  assert.deepEqual(begin(write, 'alice', 16).outcome, outcome);
  const get = { ...ref, op: 'get', requestId: 'read', generation: 1, offset: 7, length: 9 };
  assert.equal(begin({ ...get, generation: 2 }).outcome.code, 'STALE');
  assert.equal(begin({ ...get, offset: 8 }).outcome.code, 'INVALID');
  const read = begin(get);
  const bytes = data.subarray(get.offset);
  const result = { ...meta, offset: get.offset, length: get.length, chunkSha256: sha256(bytes) };
  assert.throws(() => complete(store, read, result, sample(80, { usedBytes: 16 }), bytes.subarray(1)), { code: 'INVALID' });
  assert.throws(() => complete(store, read, { ...result, offset: 0 }, sample(80, { usedBytes: 16 }), bytes), { code: 'INVALID' });
  assert.throws(() => complete(store, read, result, sample(80, { usedBytes: 16 }), Buffer.alloc(bytes.length)), { code: 'INVALID' });
  assert.equal(allocation().read_bytes, 0);
  complete(store, read, result, sample(80, { usedBytes: 16 }), bytes);
  assert.equal(allocation().written_bytes, 16);
  assert.equal(allocation().read_bytes, 9);
  const del = begin({ ...ref, op: 'delete', requestId: 'del', generation: 1 });
  complete(store, del, { deleted: true });
  assert.equal(begin(get).outcome.code, 'NOT_FOUND');
  assert.equal(begin({ ...write, requestId: 'reuse' }).outcome.code, 'CONFLICT');
});

test('placement uses fresh independent telemetry, honors a target and rechecks pressure on delivery', t => {
  const { store, begin } = setup(t);
  store.report('second', 'other', sample(), now, true);
  const pressure = sample(0, { pressure: true, contributableBytes: 0 });
  store.report('worker', 'boot', pressure, now);
  assert.equal(begin({ ...reserve, workerId: 'worker' }).outcome.code, 'PRESSURE');
  const placed = begin({ ...reserve, requestId: 'free' });
  assert.equal(placed.command.workerId, 'second');
  store.report('second', 'other', pressure, now);
  assert.throws(() => store.deliverable(placed, now), { code: 'PRESSURE' });
  store.cancel(placed, 'PRESSURE');
  assert.throws(() => store.report('worker', 'boot', sample(), now + 25_000), { code: 'STALE' });
  assert.throws(() => store.report('third', 'old', sample(), now + 25_000, true), { code: 'STALE' });
  assert.deepEqual(store.sweep(now + 25_000).sort(), ['second', 'worker']);
});

test('optional host headroom is independent of the owner cap and zero under pressure', t => {
  const { store, provider, begin } = setup(t);
  const stored = () => JSON.parse(provider().telemetry);
  assert.equal(Object.hasOwn(stored(), 'hostHeadroomBytes'), false);
  const hello = sample(0, { hostHeadroomBytes: 600, extra: 'discard' });
  store.report('worker', 'new', hello, now, true);
  assert.equal(stored().hostHeadroomBytes, 600);
  assert.equal(Object.hasOwn(stored(), 'extra'), false);
  store.report('worker', 'new', sample(0, { hostHeadroomBytes: 0 }), now);
  assert.equal(stored().hostHeadroomBytes, 0);
  const slot = begin(reserve);
  const pressure = sample(80, { pressure: true, contributableBytes: 0, hostHeadroomBytes: 500 });
  complete(store, slot, leaseFor(slot), pressure);
  assert.equal(stored().hostHeadroomBytes, 0);
  store.report('worker', 'new', sample(80), now);
  assert.equal(Object.hasOwn(stored(), 'hostHeadroomBytes'), false);
});

test('a missing or invalid report sequence cannot refresh or replace a boot', t => {
  const { store, provider } = setup(t);
  const before = provider();
  for (const reportSeq of [undefined, null, false, '2', 0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1]) {
    const telemetry = sample(0, { reportSeq });
    if (reportSeq === undefined) delete telemetry.reportSeq;
    assert.throws(() => store.report('worker', 'boot', telemetry, now + 1), { code: 'INVALID' });
    assert.throws(() => store.report('worker', 'new', telemetry, now + 1, true), { code: 'INVALID' });
  }
  assert.deepEqual(provider(), before);
});

test('hello and poll share a strict sequence even when samples share a millisecond', t => {
  const { store, provider } = setup(t);
  const hello = JSON.parse(provider().telemetry);
  assert.ok(Number.isSafeInteger(hello.reportSeq));
  const poll = sample(0, { reportSeq: hello.reportSeq + 2 });
  assert.equal(store.report('worker', 'boot', poll, now + 1), false);
  const accepted = provider();
  assert.equal(JSON.parse(accepted.telemetry).reportSeq, poll.reportSeq);
  assert.equal(accepted.last_seen, now + 1);
  assert.equal(accepted.fresh_until, now + 25_000);

  const next = { ...poll, reportSeq: poll.reportSeq + 1 };
  for (const telemetry of [poll, { ...poll, reportSeq: poll.reportSeq - 1 }, { ...poll, sampledAt: now + 2 },
    { ...next, sampledAt: now - 1 }, { ...next, sampledAt: now + 60_003 }]) {
    for (const hello of [false, true]) {
      assert.throws(() => store.report('worker', 'boot', telemetry, now + 2, hello), { code: 'STALE' });
    }
  }
  assert.deepEqual(provider(), accepted);
  assert.equal(store.report('worker', 'boot', next, now + 3, true), false);
  assert.equal(JSON.parse(provider().telemetry).reportSeq, next.reportSeq);
});

test('a result must advance the poll sequence; an exact ACK retry never updates telemetry or usage', t => {
  const { store, provider, begin, allocation } = setup(t);
  const slot = begin(reserve);
  const { bootId, commandId } = slot.command;
  const poll = sample();
  store.report('worker', bootId, poll, now + 1);
  const pending = provider();
  const result = leaseFor(slot);
  const reply = telemetry => store.complete(slot, { bootId, commandId, ok: true, result, telemetry },
    0, 'digest', now + 2);
  assert.throws(() => reply(sample(80, { reportSeq: 0 })), { code: 'INVALID' });
  for (const reportSeq of [poll.reportSeq - 1, poll.reportSeq]) {
    assert.throws(() => reply(sample(80, { reportSeq })), { code: 'STALE' });
  }
  assert.deepEqual(provider(), pending);
  assert.equal(begin(reserve).waiting, commandId);
  assert.equal(allocation(), undefined);

  const telemetry = sample(80);
  assert.deepEqual(reply(telemetry), { ok: true, result });
  const confirmed = provider();
  assert.equal(JSON.parse(confirmed.telemetry).reportSeq, telemetry.reportSeq);
  assert.throws(() => store.report('worker', bootId, telemetry, now + 3), { code: 'STALE' });
  const ack = (digest, time) => store.acknowledged('worker', bootId, commandId, digest, time);
  assert.equal(ack('digest', now + 1000), true);
  assert.equal(ack('different', now + 1000), false);
  assert.deepEqual(provider(), confirmed);
  assert.equal(allocation().operations, 1);
  assert.throws(() => ack('digest', confirmed.fresh_until), { code: 'STALE' });
});

test('a replacement boot and coordinator restart both fence pending and confirmed work', t => {
  const { db, store, begin, allocation, provider } = setup(t);
  const slot = begin(reserve);
  complete(store, slot, leaseFor(slot));
  const reset = sample(0, { reportSeq: 1 });
  assert.equal(store.report('worker', 'new', reset, now, true), true);
  assert.equal(JSON.parse(provider().telemetry).reportSeq, 1);
  assert.throws(() => store.report('worker', 'new', reset, now + 1, true), { code: 'STALE' });
  assert.equal(allocation().status, 'lost');
  assert.throws(() => store.report('worker', 'boot', sample(), now, true), { code: 'STALE' });
  const next = { ...reserve, requestId: 'next' };
  const pending = begin(next);
  const restarted = createRamStore(db);
  assert.throws(() => complete(restarted, pending, leaseFor(pending)), { code: 'STALE' });
  assert.throws(() => restarted.report('worker', 'new', sample(), now, true), { code: 'STALE' });
  assert.equal(restarted.begin('alice', next, 'next', 0, new Map(), now).outcome.code, 'UNAVAILABLE');
});

test('expiry cannot be undone by a late renewal even before a sweep', t => {
  const { store, begin, allocation } = setup(t);
  const slot = begin({ ...reserve, ttlMs: 1000 });
  const ref = leaseFor(slot);
  complete(store, slot, ref);
  const renew = begin({ op: 'renew', jobId: 'job', requestId: 'renew', allocationId: ref.allocationId,
    bootId: ref.bootId, leaseVersion: 1, ttlMs: 5000 });
  const late = { bootId: ref.bootId, commandId: renew.command.commandId, ok: true,
    telemetry: sample(80), result: { ...ref, expiresAt: now + 5000, leaseVersion: 2 } };
  assert.throws(() => store.complete(renew, late, 0, 'reply', now + 1000), { code: 'STALE' });
  store.sweep(now + 1000);
  assert.equal(allocation().status, 'expired');
  assert.equal(allocation().lease_version, 1);
});

test('requester and job byte limits accept only positive safe decimal integers', t => {
  const db = openDb(':memory:');
  t.after(() => db.close());
  for (const value of ['', '0', '1.5', '-1', ' 2', '1e3', '0xff', '9007199254740992']) {
    assert.throws(() => createRamStore(db, { maxRequesterBytes: value }), /GW_RAM_MAX_REQUESTER_BYTES/);
    assert.throws(() => createRamStore(db, { maxJobBytes: value }), /GW_RAM_MAX_JOB_BYTES/);
  }
  createRamStore(db, { maxRequesterBytes: String(Number.MAX_SAFE_INTEGER), maxJobBytes: '1' }).close();
});

test('one principal shares an atomic byte limit across workers and jobs, including pending reservations', t => {
  const { db, store, begin, busy, allocation } = setup(t, '100');
  store.report('second', 'boot2', sample(), now, true);
  store.report('third', 'boot3', sample(), now, true);
  const pendingBytes = () => db.prepare(`SELECT sum(pending_bytes) AS n FROM ram_receipts
    WHERE principal='alice'`).get().n;
  const first = { ...reserve, workerId: 'worker' };
  const second = { ...reserve, workerId: 'second', jobId: 'other', bytes: 20 };
  const slot = begin(first);
  busy.set(slot.workerId, slot);
  assert.equal(begin(first).waiting, slot.command.commandId);
  assert.equal(begin({ ...second, requestId: 'over', bytes: 21 }).outcome.code, 'CAPACITY');
  assert.equal(pendingBytes(), 80);
  const pending = begin(second);
  busy.set(pending.workerId, pending);
  assert.equal(pendingBytes(), 100);
  assert.equal(allocation(), undefined);

  const accepted = complete(store, slot, leaseFor(slot));
  busy.delete(slot.workerId);
  assert.deepEqual(begin(first).outcome, accepted);
  assert.equal(allocation().status, 'active');
  assert.equal(pendingBytes(), 20);
  const extra = { ...reserve, workerId: 'third', requestId: 'extra', bytes: 1 };
  assert.equal(begin(extra).outcome.code, 'CAPACITY');
  const other = begin(extra, 'bob');
  assert.equal(other.workerId, 'third');
  store.cancel(other, 'TIMEOUT');

  const refusal = store.complete(pending, { commandId: pending.command.commandId, bootId: 'boot2',
    ok: false, code: 'CAPACITY', error: 'full', telemetry: sample() }, 0, 'refused', now);
  busy.delete(pending.workerId);
  assert.deepEqual(begin(second).outcome, refusal);
  assert.equal(pendingBytes(), 0);
  assert.equal(db.prepare('SELECT count(*) AS n FROM ram_allocations').get().n, 1);
  const retry = begin({ ...second, requestId: 'new' });
  assert.equal(retry.workerId, 'second');
  store.cancel(retry, 'TIMEOUT');
  assert.equal(pendingBytes(), 0);

  const release = begin({ op: 'release', requestId: 'release', jobId: 'job',
    allocationId: slot.command.allocationId, bootId: 'boot', leaseVersion: 1 });
  assert.equal(begin({ ...second, requestId: 'early', bytes: 100 }).outcome.code, 'CAPACITY');
  complete(store, release, { released: true }, sample());
  assert.equal(allocation().status, 'released');
  assert.equal(begin({ ...second, requestId: 'after', bytes: 100 }).workerId, 'second');
});

test('a job shares its byte cap across workers but not across principals or sibling jobs', t => {
  const { store, begin, busy } = setup(t, '200', '100');
  for (const id of ['second', 'third', 'fourth']) store.report(id, `boot_${id}`, sample(), now, true);
  const first = { ...reserve, workerId: 'worker' };
  const active = begin(first);
  const accepted = complete(store, active, leaseFor(active));
  assert.deepEqual(begin(first).outcome, accepted);
  const last = { ...reserve, workerId: 'second', requestId: 'last', bytes: 20 };
  const pending = begin(last);
  busy.set(pending.workerId, pending);
  assert.equal(begin(last).waiting, pending.command.commandId);
  const over = { ...reserve, workerId: 'third', requestId: 'over', bytes: 1 };
  assert.equal(begin(over).outcome.code, 'CAPACITY');

  const sibling = begin({ ...over, jobId: 'other', bytes: 100 });
  assert.equal(sibling.workerId, 'third');
  busy.set(sibling.workerId, sibling);
  const differentOwner = begin({ ...over, workerId: 'fourth', bytes: 100 }, 'bob');
  assert.equal(differentOwner.workerId, 'fourth');
  busy.set(differentOwner.workerId, differentOwner);

  const refusal = store.complete(pending, { commandId: pending.command.commandId, bootId: 'boot_second',
    ok: false, code: 'CAPACITY', error: 'full', telemetry: sample() }, 0, 'refused', now);
  busy.delete(pending.workerId);
  assert.deepEqual(begin(last).outcome, refusal);
  const replacement = begin({ ...last, requestId: 'replacement' });
  assert.equal(replacement.workerId, 'second');
  store.cancel(replacement, 'TIMEOUT');
  assert.equal(begin({ ...last, requestId: 'after-timeout' }).workerId, 'second');
});

test('failed probes preserve active reservations under pressure while allowing confirmed cleanup', t => {
  const { store, begin, allocation } = setup(t);
  const slot = begin(reserve);
  complete(store, slot, leaseFor(slot));
  const failed = sample(80, { pressure: true, capacityBytes: 0, contributableBytes: 0,
    availableBytes: 0, hostUsedBytes: 0, totalBytes: 0, pressurePct: 100 });
  for (const invalid of [{ pressure: false }, { contributableBytes: 1 }]) {
    assert.throws(() => store.report('worker', 'boot', { ...failed, ...invalid }, now), { code: 'INVALID' });
  }
  store.report('worker', 'boot', failed, now);
  const ref = { jobId: 'job', allocationId: slot.command.allocationId, bootId: 'boot', leaseVersion: 1 };
  assert.equal(begin({ ...reserve, requestId: 'more' }).outcome.code, 'PRESSURE');
  const write = { ...ref, op: 'create', requestId: 'write', objectId: 'o', generation: 0,
    uploadId: 'u', totalBytes: 1, offset: 0, chunkOffset: 0 };
  assert.equal(begin(write, 'alice', 1).outcome.code, 'PRESSURE');
  const release = begin({ ...ref, op: 'release', requestId: 'cleanup' });
  store.deliverable(release, now);
  assert.equal(allocation().status, 'active');
  complete(store, release, { released: true }, { ...failed, reservedBytes: 0, reportSeq: failed.reportSeq + 1 });
  assert.equal(allocation().status, 'released');
});
