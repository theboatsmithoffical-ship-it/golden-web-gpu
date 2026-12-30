import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openDb } from '../../src/db.mjs';
import { createRamStore } from '../../src/ram/store.mjs';

const now = 1_800_000_000_000;
const reserve = { op: 'reserve', jobId: 'job', requestId: 'first', bytes: 80, ttlMs: 30_000 };

function sample(reservedBytes = 0, overrides = {}) {
  return {
    sampledAt: now, capacityBytes: 100, reservedBytes, usedBytes: 0, stagedBytes: 0,
    pressure: false, pressurePct: 20, contributableBytes: 100 - reservedBytes,
    hostUsedBytes: 200, availableBytes: 800, totalBytes: 1000, swapUsedBytes: null,
    platform: 'linux', arch: 'x86_64', ...overrides,
  };
}

function setup(t) {
  const db = openDb(':memory:');
  t.after(() => db.close());
  const store = createRamStore(db);
  store.report('worker', 'boot', sample(), now, true);
  const busy = new Map();
  const begin = (header, principal = 'alice', bytes = 0) =>
    store.begin(principal, header, header.requestId, bytes, busy, now);
  const allocation = () => db.prepare('SELECT * FROM ram_allocations').get();
  return { db, store, begin, busy, allocation };
}

function leaseFor(slot) {
  const { allocationId, bootId, workerId, bytes, expiresAt, leaseVersion } = slot.command;
  return { allocationId, bootId, workerId, bytes, expiresAt, leaseVersion };
}

function complete(store, slot, result, telemetry = sample(80), replySize = 0) {
  const { bootId, commandId } = slot.command;
  return store.complete(slot, { ok: true, commandId, bootId, result, telemetry }, replySize, 'reply', now);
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
  const { store, begin, allocation } = setup(t);
  const slot = begin(reserve);
  complete(store, slot, leaseFor(slot));
  const ref = { jobId: 'job', allocationId: slot.command.allocationId, bootId: 'boot', leaseVersion: 1, objectId: 'o' };
  const write = { ...ref, op: 'create', requestId: 'write', generation: 0, uploadId: 'u',
    totalBytes: 16, offset: 0, chunkOffset: 0 };
  const create = begin(write, 'alice', 16);
  const meta = { objectId: 'o', generation: 1, sizeBytes: 16 };
  const t1 = sample(80, { usedBytes: 16 });
  const outcome = complete(store, create, { ...meta, published: true }, t1);
  assert.deepEqual(begin(write, 'alice', 16).outcome, outcome);
  const get = { ...ref, op: 'get', requestId: 'read', generation: 1, offset: 7, length: 9 };
  assert.equal(begin({ ...get, generation: 2 }).outcome.code, 'STALE');
  assert.equal(begin({ ...get, offset: 8 }).outcome.code, 'INVALID');
  const read = begin(get);
  const result = { ...meta, offset: get.offset, length: get.length };
  assert.throws(() => complete(store, read, result, t1, 8), { code: 'INVALID' });
  assert.throws(() => complete(store, read, { ...result, offset: 0 }, t1, 9), { code: 'INVALID' });
  complete(store, read, result, t1, 9);
  assert.equal(allocation().written_bytes, 16);
  assert.equal(allocation().read_bytes, 9);
  const del = begin({ ...ref, op: 'delete', requestId: 'del', generation: 1 });
  complete(store, del, { deleted: true });
  assert.equal(begin(get).outcome.code, 'NOT_FOUND');
  assert.equal(begin({ ...write, requestId: 'reuse' }).outcome.code, 'CONFLICT');
});

test('placement uses fresh independent telemetry, honors a target and rechecks pressure on delivery', t => {
  const { store, begin } = setup(t);
  const pressure = sample(0, { pressure: true, contributableBytes: 0 });
  store.report('worker', 'boot', pressure, now);
  store.report('second', 'other', sample(), now, true);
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

test('a replacement boot and coordinator restart both fence pending and confirmed work', t => {
  const { db, store, begin, allocation } = setup(t);
  const slot = begin(reserve);
  complete(store, slot, leaseFor(slot));
  store.report('worker', 'new', sample(), now, true);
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
