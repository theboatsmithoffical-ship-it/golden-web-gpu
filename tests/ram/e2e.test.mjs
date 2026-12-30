// Opt in with node --test tests/ram/*.test.mjs (Rust + OpenSSL required).
import assert from 'node:assert/strict';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { startRamNetwork } from '../fixtures/ram-network.mjs';

const CHUNK = 256 * 1024;
const ttlMs = 120_000;
const stale = { code: 'STALE', status: 409 };
const conflict = { code: 'CONFLICT', status: 409 };
const missing = { code: 'NOT_FOUND', status: 404 };
const forbidden = { code: 'FORBIDDEN', status: 403 };
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');

async function network(t) {
  const net = await startRamNetwork();
  t.after(net.close);
  usage(net, 0);
  return net;
}

function usage(net, reserved, used = 0, staged = 0) {
  const sample = net.telemetry();
  assert.equal(sample.capacityBytes, net.capacityBytes);
  assert.equal(sample.reservedBytes, reserved, 'reserved bytes');
  assert.equal(sample.usedBytes, used, 'committed bytes');
  assert.equal(sample.stagedBytes, staged, 'staged bytes');
  assert.ok(sample.contributableBytes <= sample.capacityBytes - reserved);
}

async function verify(client, object, generation, expected) {
  assert.deepEqual(await client.metadata(object), {
    objectId: object.objectId, generation, sizeBytes: expected.length,
  });
  const bytes = await client.get({ ...object, generation, offset: 0, length: expected.length });
  assert.ok(Buffer.isBuffer(bytes));
  assert.equal(bytes.length, expected.length);
  assert.equal(sha256(bytes), sha256(expected));
  assert.ok(bytes.equals(expected));
}

test('RAM HTTPS: multi-chunk create, cross-boundary patch, replacement and deletion', async t => {
  const net = await network(t);
  const { client, workerId } = net;
  const bytes = 2 * 1024 ** 2;
  const lease = await client.reserve({ bytes, ttlMs });
  assert.equal(lease.workerId, workerId);
  assert.equal(lease.leaseVersion, 1);
  assert.equal(lease.bytes, bytes);
  assert.equal(net.allocationStatus(lease.allocationId), 'active');
  usage(net, bytes);

  const objectId = randomUUID();
  const object = { ...lease, objectId };
  const input = randomBytes(600 * 1024);
  assert.deepEqual(await client.create({ ...object, generation: 0 }, input), {
    published: true, objectId, generation: 1, sizeBytes: input.length,
  });
  usage(net, bytes, input.length);
  await verify(client, object, 1, input);

  const patch = randomBytes(CHUNK + 17);
  const offset = CHUNK - 7;
  const expected = Buffer.from(input);
  patch.copy(expected, offset);
  assert.deepEqual(await client.patch({ ...object, generation: 1, offset }, patch), {
    published: true, objectId, generation: 2, sizeBytes: input.length,
  });
  usage(net, bytes, input.length);
  await assert.rejects(client.get({ ...object, generation: 1, offset, length: 1 }), stale);
  await assert.rejects(client.put({ ...object, generation: 1 }, patch), stale);
  await assert.rejects(client.patch({ ...object, generation: 2, offset: input.length - 1 }, Buffer.alloc(2)),
    { code: 'INVALID', status: 400 });
  await verify(client, object, 2, expected);
  const range = await client.get({ ...object, generation: 2, offset, length: patch.length });
  assert.equal(sha256(range), sha256(patch));

  const replacement = randomBytes(CHUNK + 37);
  assert.deepEqual(await client.put({ ...object, generation: 2 }, replacement), {
    published: true, objectId, generation: 3, sizeBytes: replacement.length,
  });
  usage(net, bytes, replacement.length);
  await assert.rejects(client.delete({ ...object, generation: 2 }), stale);
  await verify(client, object, 3, replacement);
  assert.deepEqual(await client.delete({ ...object, generation: 3 }), { deleted: true });
  usage(net, bytes);
  await assert.rejects(client.metadata(object), missing);
  await assert.rejects(client.create({ ...object, generation: 0 }, Buffer.alloc(1)), conflict);
  assert.deepEqual(await client.release(lease), { released: true });
  assert.equal(net.allocationStatus(lease.allocationId), 'released');
  usage(net, 0);
});

test('RAM HTTPS: requester, job and renewed lease fences restrict live objects', async t => {
  const net = await network(t);
  const { client, workerId } = net;
  const reserve = { bytes: 4096, ttlMs, workerId, requestId: randomUUID() };
  const unlisted = net.clientFor({ jobId: 'job_denied' });
  await assert.rejects(unlisted.reserve(reserve), forbidden);
  const lease = await client.reserve(reserve);
  const object = { ...lease, objectId: randomUUID() };
  const data = randomBytes(100);
  await client.create({ ...object, generation: 0 }, data);

  // Both identities can reserve under the same request ID in their own scope.
  for (const other of [net.clientFor({ keyId: net.otherKeyId }), net.clientFor({ jobId: net.otherJobId })]) {
    const independent = await other.reserve(reserve);
    assert.notEqual(independent.allocationId, lease.allocationId);
    await assert.rejects(other.get({ ...object, generation: 1, offset: 0, length: 1 }), forbidden);
    await assert.rejects(other.release(lease), forbidden);
    await other.release(independent);
  }
  const renewed = await client.renew({ ...lease, ttlMs: 240_000 });
  assert.equal(renewed.leaseVersion, lease.leaseVersion + 1);
  assert.equal(renewed.allocationId, lease.allocationId);
  assert.equal(renewed.bootId, lease.bootId);
  assert.ok(renewed.expiresAt > lease.expiresAt);
  await assert.rejects(client.renew({ ...lease, ttlMs: 300_000 }), stale);
  await assert.rejects(client.metadata(object), stale);
  await assert.rejects(client.release(lease), stale);
  usage(net, lease.bytes, data.length);
  await verify(client, { ...renewed, objectId: object.objectId }, 1, data);
  await client.release(renewed);
  usage(net, 0);
});

test('RAM HTTPS: staged writes are invisible, quota-bound and idempotent through release', async t => {
  const net = await network(t);
  const { client, workerId } = net;
  const data = randomBytes(CHUNK + 9);
  const bytes = data.length + 64;
  const reserve = { op: 'reserve', bytes, workerId, ttlMs, requestId: randomUUID() };
  const { result: lease } = await client.call(reserve);
  assert.deepEqual((await client.call(reserve)).result, lease);
  await assert.rejects(client.call({ ...reserve, bytes: bytes + 1 }), conflict);
  const { allocationId, bootId, leaseVersion } = lease;
  const fence = { allocationId, bootId, leaseVersion };
  const object = { ...fence, objectId: randomUUID() };
  const create = {
    op: 'create', ...object, generation: 0, offset: 0, totalBytes: data.length,
    uploadId: randomUUID(), chunkOffset: 0, requestId: randomUUID(),
  };
  const first = data.subarray(0, CHUNK);
  const pending = await client.call(create, first);
  assert.deepEqual(pending.result, { published: false, uploadId: create.uploadId, nextOffset: CHUNK });
  assert.deepEqual(await client.call(create, first), pending);
  usage(net, bytes, 0, CHUNK);
  await assert.rejects(client.metadata(object), missing);
  await assert.rejects(client.get({ ...object, generation: 1, offset: 0, length: 1 }), missing);

  const finish = { ...create, chunkOffset: CHUNK, requestId: randomUUID() };
  const last = data.subarray(CHUNK);
  const published = await client.call(finish, last);
  assert.deepEqual(published.result, { published: true, objectId: object.objectId, generation: 1, sizeBytes: data.length });
  assert.deepEqual(await client.call(finish, last), published);
  const changed = Buffer.from(last);
  changed[0] ^= 1;
  await assert.rejects(client.call(finish, changed), conflict);
  usage(net, bytes, data.length);

  const put = { op: 'put', ...object, generation: 1, offset: 0, totalBytes: 64, uploadId: randomUUID() };
  const next = randomBytes(64);
  const staged = await client.call({ ...put, chunkOffset: 0 }, next.subarray(0, 40));
  assert.deepEqual(staged.result, { published: false, uploadId: put.uploadId, nextOffset: 40 });
  usage(net, bytes, data.length, 40);
  // Only 24 bytes remain: the 40 staged bytes count alongside the old version.
  await assert.rejects(client.create({ ...fence, objectId: randomUUID(), generation: 0 }, Buffer.alloc(25)),
    { code: 'CAPACITY', status: 503 });
  await assert.rejects(client.put({ ...object, generation: 1 }, Buffer.alloc(1)), conflict);
  await verify(client, object, 1, data);
  usage(net, bytes, data.length, 40);
  await client.call({ ...put, chunkOffset: 40 }, next.subarray(40));
  usage(net, bytes, next.length);
  await verify(client, object, 2, next);

  // Release with another incomplete upload, retry the exact frame, then verify reclamation.
  await client.call({ ...put, generation: 2, uploadId: randomUUID(), chunkOffset: 0 }, first.subarray(0, 8));
  usage(net, bytes, next.length, 8);
  const release = { op: 'release', ...fence, requestId: randomUUID() };
  const ack = await client.call(release);
  assert.deepEqual(ack.result, { released: true });
  assert.deepEqual(await client.call(release), ack);
  assert.equal(net.allocationStatus(allocationId), 'released');
  usage(net, 0);
});

test('RAM HTTPS: two jobs racing for the last byte cannot overcommit a provider', async t => {
  const net = await network(t);
  const { client, capacityBytes, workerId } = net;
  const large = await client.reserve({ workerId, ttlMs, bytes: capacityBytes - 1 });
  const contenders = [client, net.clientFor({ jobId: net.otherJobId })];
  const lastByte = { workerId, ttlMs, bytes: 1 };
  const results = await Promise.allSettled(contenders.map(c => c.reserve(lastByte)));
  assert.equal(results.filter(r => r.status === 'fulfilled').length, 1);
  const winner = results.findIndex(r => r.status === 'fulfilled');
  const loser = results[1 - winner].reason;
  assert.equal(loser.status, 503);
  assert.match(loser.code, /^(CAPACITY|UNAVAILABLE)$/);
  usage(net, capacityBytes);
  await assert.rejects(client.reserve(lastByte), { status: 503, code: /^(CAPACITY|UNAVAILABLE)$/ });
  await contenders[winner].release(results[winner].value);
  usage(net, capacityBytes - 1);
  await client.release(large);
  usage(net, 0);
});
