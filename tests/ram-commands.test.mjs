import { test } from 'node:test';
import assert from 'node:assert/strict';
import { validId, validateCommand, validateTelemetry } from '../src/ram/commands.mjs';

const invalid = { name: 'Error', code: 'INVALID', status: 400 };
const tooLarge = { name: 'Error', code: 'TOO_LARGE', status: 413 };
const request = { requestId: 'r', jobId: 'j' };
const lease = { ...request, allocationId: 'a', bootId: 'b', leaseVersion: 1 };
const object = { ...lease, objectId: 'o' };
const reserve = { ...request, op: 'reserve', bytes: 1, ttlMs: 1000 };

test('RAM IDs are validated independently and may match across namespaces', () => {
  assert.equal(validId('Az_-09'.padEnd(64, 'x')), true);
  for (const id of ['', 'x'.repeat(65), 'a/b', 'a\n', 5, ['a']]) assert.equal(validId(id), false);
  const metadata = { ...object, op: 'metadata', objectId: request.jobId, requestId: request.jobId };
  assert.equal(validateCommand(metadata), metadata);
  for (const key of ['requestId', 'jobId', 'allocationId', 'bootId', 'objectId']) {
    assert.throws(() => validateCommand({ ...metadata, [key]: 'bad/id' }), invalid);
  }
  for (const header of [
    { ...request, op: 'release' }, { ...reserve, workerId: null },
    { ...reserve, jobId: ['j', 'j'] }, { ...reserve, op: 'constructor' }, { ...reserve, extra: true },
  ]) assert.throws(() => validateCommand(header), invalid);
});

test('RAM non-upload commands reject payloads and enforce lease and generation bounds', () => {
  for (const header of [
    reserve, { ...reserve, workerId: 'worker' }, { ...lease, op: 'renew', ttlMs: 300_000 },
    { ...lease, op: 'release' }, { ...object, op: 'metadata' }, { ...object, op: 'delete', generation: 1 },
  ]) {
    assert.equal(validateCommand(header), header);
    assert.throws(() => validateCommand(header, Buffer.alloc(1)), invalid);
  }
  for (const header of [
    { ...reserve, bytes: 0 }, { ...reserve, ttlMs: 999 }, { ...lease, op: 'renew', ttlMs: 300_001 },
    { ...lease, op: 'release', leaseVersion: 0 }, { ...object, op: 'delete', generation: 0 },
  ]) assert.throws(() => validateCommand(header), invalid);
});

test('RAM reads fit both the chunk limit and the remaining object space', () => {
  const get = { ...object, op: 'get', generation: 1, offset: 67_108_864 - 262_144, length: 262_144 };
  assert.equal(validateCommand(get), get);
  assert.throws(() => validateCommand({ ...get, offset: get.offset + 1 }), tooLarge);
  assert.throws(() => validateCommand({ ...get, offset: 0, length: 262_145 }), tooLarge);
  assert.throws(() => validateCommand({ ...get, offset: Number.MAX_SAFE_INTEGER + 1 }), invalid);
  assert.throws(() => validateCommand({ ...get, length: 0 }), invalid);
});

test('RAM upload chunks must fit the declared upload and destination object', () => {
  const put = { ...object, op: 'put', generation: 1, uploadId: 'u', totalBytes: 4, offset: 0, chunkOffset: 2 };
  const patch = { ...put, op: 'patch', offset: 67_108_860 };
  const bytes = Buffer.alloc(2);
  for (const header of [put, { ...put, op: 'create', generation: 0 }, patch]) {
    assert.equal(validateCommand(header, bytes), header);
    assert.throws(() => validateCommand(header), invalid);
  }
  for (const changes of [
    { op: 'create' }, { generation: 0 }, { uploadId: '' }, { offset: 1 },
    { chunkOffset: 3 }, { chunkOffset: -1 }, { totalBytes: 3.5 },
  ]) assert.throws(() => validateCommand({ ...put, ...changes }, bytes), invalid);
  assert.throws(() => validateCommand({ ...patch, offset: Number.MAX_SAFE_INTEGER }, bytes), tooLarge);
  assert.throws(() => validateCommand({ ...put, totalBytes: 67_108_865 }, bytes), tooLarge);
  assert.throws(() => validateCommand({ ...put, totalBytes: 67_108_864 }, Buffer.alloc(262_145)), tooLarge);
});

const telemetry = {
  capacityBytes: 10, reservedBytes: 7, usedBytes: 5, stagedBytes: 2, contributableBytes: 3, pressure: false,
  totalBytes: 100, availableBytes: 60, hostUsedBytes: 40, swapUsedBytes: 0, pressurePct: 40,
  platform: 'linux', arch: 'x64', sampledAt: 1_700_000_000_000,
};

test('RAM telemetry requires a complete, consistent sample and allows nullable swap and extensions', () => {
  const t = telemetry;
  assert.equal(validateTelemetry(t), t);
  const host = { ...t, platform: 'windows', pressure: true, contributableBytes: 0, pressurePct: 95, swapUsedBytes: null, extra: 1 };
  assert.equal(validateTelemetry(host), host);
  for (const key of Object.keys(t)) {
    const partial = { ...t };
    delete partial[key];
    assert.throws(() => validateTelemetry(partial), invalid, `missing ${key}`);
  }
  for (const changes of [
    { stagedBytes: 3 }, { contributableBytes: 4 }, { pressure: true }, { pressure: 0 },
    { usedBytes: -1 }, { pressurePct: 101 }, { swapUsedBytes: -1 }, { platform: '' }, { arch: 64 },
    { totalBytes: null }, { availableBytes: -1 }, { hostUsedBytes: 1.5 },
    { sampledAt: 'now' }, { sampledAt: -1 }, { sampledAt: 0.5 }, { sampledAt: Number.MAX_SAFE_INTEGER + 1 },
  ]) assert.throws(() => validateTelemetry({ ...t, ...changes }), invalid);
});

test('RAM probe loss preserves live reservations for cleanup but blocks new contributions', () => {
  const lost = {
    ...telemetry, capacityBytes: 0, totalBytes: 0, availableBytes: 0, hostUsedBytes: 0, swapUsedBytes: null,
    pressure: true, pressurePct: 100, contributableBytes: 0,
  };
  const released = { ...lost, reservedBytes: 0, usedBytes: 0, stagedBytes: 0 };
  assert.equal(validateTelemetry(lost), lost);
  assert.equal(validateTelemetry(released), released);
  for (const changes of [
    { pressure: false }, { contributableBytes: 1 }, { stagedBytes: 3 },
    { reservedBytes: Number.MAX_SAFE_INTEGER, usedBytes: Number.MAX_SAFE_INTEGER },
  ]) assert.throws(() => validateTelemetry({ ...lost, ...changes }), invalid);
});

test('RAM telemetry rejects impossible physical counters and overcommitted normal reports', () => {
  const reduced = { ...telemetry, capacityBytes: 6, pressure: true, contributableBytes: 0 };
  assert.equal(validateTelemetry(reduced), reduced);
  assert.throws(() => validateTelemetry({ ...reduced, pressure: false }), invalid);
  for (const changes of [
    { availableBytes: 101, hostUsedBytes: 0 }, { hostUsedBytes: 101, availableBytes: 0 },
    { hostUsedBytes: 39 }, { hostUsedBytes: 41 }, { capacityBytes: 101 },
    { availableBytes: 2, hostUsedBytes: 98, pressurePct: 98 },
  ]) assert.throws(() => validateTelemetry({ ...telemetry, ...changes }), invalid);
});
