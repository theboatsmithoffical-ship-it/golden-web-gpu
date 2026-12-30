import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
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
    { ...object, op: 'get', generation: 1, offset: 0, length: 1 },
  ]) {
    assert.equal(validateCommand(header), header);
    assert.throws(() => validateCommand(header, Buffer.alloc(1)), invalid);
    for (const key of ['chunkSha256', 'uploadSha256']) {
      assert.throws(() => validateCommand({ ...header, [key]: '0'.repeat(64) }), invalid);
    }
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

const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');
const payload = Buffer.from([0xff, 0, 0x80, 1]);
const tail = payload.subarray(2);
const put = {
  ...object, op: 'put', generation: 1, uploadId: 'u', totalBytes: payload.length, offset: 0,
  chunkOffset: 2, chunkSha256: sha256(tail), uploadSha256: sha256(payload),
};

test('RAM uploads require both lowercase SHA-256 digests and verify each chunk independently', () => {
  const head = payload.subarray(0, 2);
  const first = { ...put, requestId: 'first', chunkOffset: 0, chunkSha256: sha256(head) };
  assert.equal(validateCommand(first, head), first);
  assert.equal(validateCommand(put, tail), put);
  assert.throws(() => validateCommand(put, head), invalid);
  for (const key of ['chunkSha256', 'uploadSha256']) {
    const missing = { ...put };
    delete missing[key];
    assert.throws(() => validateCommand(missing, tail), invalid);
    for (const value of [null, [put[key]], put[key].toUpperCase(), 'g'.repeat(64), 'a'.repeat(63), 'a'.repeat(65)]) {
      assert.throws(() => validateCommand({ ...put, [key]: value }, tail), invalid);
    }
  }
});

test('RAM single-chunk writes verify the entire upload, including patches at nonzero offsets', () => {
  const single = { ...put, chunkOffset: 0, chunkSha256: put.uploadSha256 };
  for (const header of [single, { ...single, op: 'create', generation: 0 }, { ...single, op: 'patch', offset: 9 }]) {
    assert.equal(validateCommand(header, payload), header);
    assert.throws(() => validateCommand(header, Buffer.alloc(payload.length)), invalid);
    assert.throws(() => validateCommand({ ...header, uploadSha256: put.chunkSha256 }, payload), invalid);
  }
});

test('RAM upload chunks must fit the declared upload and destination object before digest checks', () => {
  const patch = { ...put, op: 'patch', offset: 67_108_860 };
  for (const header of [put, { ...put, op: 'create', generation: 0 }, patch]) {
    assert.equal(validateCommand(header, tail), header);
    assert.throws(() => validateCommand(header), invalid);
  }
  for (const changes of [
    { op: 'create' }, { generation: 0 }, { uploadId: '' }, { offset: 1 },
    { chunkOffset: 3 }, { chunkOffset: -1 }, { totalBytes: 3.5 },
  ]) assert.throws(() => validateCommand({ ...put, ...changes }, tail), invalid);
  assert.throws(() => validateCommand({ ...put, chunkOffset: 3, chunkSha256: null }, tail),
    { ...invalid, message: 'Chunk exceeds upload size' });
  assert.throws(() => validateCommand({ ...patch, offset: Number.MAX_SAFE_INTEGER }, tail), tooLarge);
  assert.throws(() => validateCommand({ ...put, totalBytes: 67_108_865, uploadSha256: null }, tail), tooLarge);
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

test('RAM host headroom is optional and may remain positive under pressure', () => {
  const pressured = { ...telemetry, pressure: true, contributableBytes: 0 };
  for (const hostHeadroomBytes of [0, telemetry.availableBytes]) {
    const sample = { ...pressured, hostHeadroomBytes };
    assert.equal(validateTelemetry(sample), sample);
  }
  for (const hostHeadroomBytes of [null, undefined, -1, 0.5, '1', telemetry.availableBytes + 1, Number.MAX_SAFE_INTEGER + 1]) {
    assert.throws(() => validateTelemetry({ ...telemetry, hostHeadroomBytes }), invalid);
  }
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
