import assert from 'node:assert/strict';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { startRamNetwork } from '../fixtures/ram-network.mjs';

const stale = { code: 'STALE', status: 409 };
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');

async function waitFor(description, condition, timeoutMs) {
  const deadline = performance.now() + timeoutMs;
  while (!condition()) {
    if (performance.now() >= deadline) assert.fail(`Timed out waiting for ${description}`);
    await delay(100);
  }
}

// A ready worker or an allocated row alone is not a successful write. Require
// the publication ACK, matching engine counters and readback before any fault.
async function published(t, ttlMs = 120_000) {
  const net = await startRamNetwork();
  t.after(net.close);
  const { client, workerId } = net;
  const lease = await client.reserve({ workerId, bytes: 16_384, ttlMs });
  const { allocationId, bootId, leaseVersion } = lease;
  const object = { allocationId, bootId, leaseVersion, objectId: randomUUID() };
  const data = randomBytes(4096);
  const digest = sha256(data);
  const write = {
    op: 'create', ...object, generation: 0, requestId: randomUUID(),
    uploadId: randomUUID(), offset: 0, chunkOffset: 0, totalBytes: data.length,
    uploadSha256: digest, chunkSha256: digest,
  };
  const ack = await client.call(write, data);
  assert.deepEqual(ack.result, {
    published: true, objectId: object.objectId, generation: 1, sizeBytes: data.length, objectSha256: digest,
  });
  const read = { ...object, generation: 1, offset: 0, length: data.length };
  assert.ok((await client.get(read)).equals(data));
  assert.equal(net.allocationStatus(allocationId), 'active');
  assert.equal(net.telemetry().reservedBytes, lease.bytes);
  assert.equal(net.telemetry().usedBytes, data.length);
  return { net, lease, object, data, write, ack, read };
}

test('RAM coordinator restart retains the write receipt but fences the acknowledged object', async t => {
  const { net, lease, write, data, ack, read } = await published(t);
  const previous = net.db;
  await net.restartCoordinator();
  assert.notEqual(net.db, previous);
  assert.equal(net.allocationStatus(lease.allocationId), 'lost');
  const { client } = net;
  assert.deepEqual(await client.call(write, data), ack);
  const altered = Buffer.from(data);
  altered[0] ^= 1;
  const digest = sha256(altered);
  await assert.rejects(client.call({ ...write, uploadSha256: digest, chunkSha256: digest }, altered),
    { code: 'CONFLICT', status: 409 });
  await assert.rejects(client.get(read), stale);
  await assert.rejects(client.renew({ ...lease, ttlMs: 240_000 }), stale);
  await assert.rejects(client.release(lease), stale);
  await assert.rejects(client.reserve({ workerId: net.workerId, bytes: 1, ttlMs: 60_000 }),
    { code: 'UNAVAILABLE', status: 503 });
  assert.equal(net.allocationStatus(lease.allocationId), 'lost');
});

test('RAM owner stop sends signed bye and retires a live allocation before heartbeat expiry', async t => {
  const { net, lease, read } = await published(t, 120_000);
  const { db, workerId, client } = net;
  const provider = db.prepare('SELECT active, fresh_until FROM ram_providers WHERE worker_id=? AND boot_id=?');
  const before = provider.get(workerId, lease.bootId);
  assert.equal(before.active, 1);

  const start = performance.now();
  await net.withdrawWorker();
  // Check immediately after clean exit, while the coordinator is still serving
  // and the last pre-stop heartbeat would still qualify the worker for placement.
  assert.equal(net.allocationStatus(lease.allocationId), 'lost');
  assert.equal(provider.get(workerId, lease.bootId).active, 0);
  assert.ok(db.prepare('SELECT 1 FROM ram_retired_boots WHERE worker_id=? AND boot_id=?').get(workerId, lease.bootId));
  assert.ok(performance.now() - start < 10_000, 'withdrawal must not wait for the 25s heartbeat timeout');
  assert.ok(Date.now() < before.fresh_until && Date.now() < lease.expiresAt);
  await assert.rejects(client.get(read), stale);
  await assert.rejects(client.reserve({ workerId, bytes: 1, ttlMs: 60_000 }),
    { code: 'UNAVAILABLE', status: 503 });
});

test('RAM worker killed after ACK reconnects with the same ID but an empty, fenced boot', async t => {
  const { net, lease, object, read } = await published(t);
  const { client, workerId } = net;
  await net.crashWorker();
  // A new hello on the original credentials retires the old boot immediately.
  await net.startWorker();
  assert.equal(net.allocationStatus(lease.allocationId), 'lost');
  assert.equal(net.telemetry().reservedBytes, 0);
  assert.equal(net.telemetry().usedBytes, 0);
  const fresh = await client.reserve({ workerId, bytes: lease.bytes, ttlMs: 120_000 });
  assert.equal(fresh.workerId, lease.workerId);
  assert.notEqual(fresh.bootId, lease.bootId);
  assert.notEqual(fresh.allocationId, lease.allocationId);
  const replacement = { ...fresh, objectId: object.objectId };
  await assert.rejects(client.metadata(replacement), { code: 'NOT_FOUND', status: 404 });
  const data = randomBytes(read.length);
  await client.create({ ...replacement, generation: 0 }, data);
  const current = { ...replacement, generation: 1, offset: 0, length: data.length };
  await assert.rejects(client.get(read), stale);
  await assert.rejects(client.get({ ...current, bootId: lease.bootId }), stale);
  await assert.rejects(client.release(lease), stale);
  assert.ok((await client.get(current)).equals(data));
  assert.deepEqual(await client.release(fresh), { released: true });
  assert.equal(net.telemetry().reservedBytes, 0);
});

test('RAM TTL expires the live lease, committed bytes and unfinished upload on the same boot', async t => {
  const { net, lease, object, data, read } = await published(t, 5_000);
  const { client, workerId } = net;
  const { result } = await client.call({
    op: 'put', ...object, generation: 1, uploadId: randomUUID(),
    totalBytes: 2 * data.length, offset: 0, chunkOffset: 0,
    uploadSha256: sha256(Buffer.concat([data, data])), chunkSha256: sha256(data),
  }, data);
  assert.equal(result.published, false);
  assert.equal(net.telemetry().stagedBytes, data.length);

  await waitFor('lease expiry', () => net.allocationStatus(lease.allocationId) === 'expired', 15_000);
  assert.ok(Date.now() >= lease.expiresAt, 'lease expired early');
  await assert.rejects(client.get(read), stale);
  await assert.rejects(client.renew({ ...lease, ttlMs: 60_000 }), stale);
  // The idle poll can span the deadline. Observe a new report without forcing
  // an engine mutation, then prove the provider can lend the bytes again.
  await waitFor('post-expiry engine accounting', () => {
    const sample = net.telemetry();
    return sample.sampledAt >= lease.expiresAt && sample.reservedBytes === 0 &&
      sample.usedBytes === 0 && sample.stagedBytes === 0;
  }, 25_000);
  const next = await client.reserve({ workerId, bytes: net.capacityBytes, ttlMs: 60_000 });
  assert.equal(next.bootId, lease.bootId);
  assert.notEqual(next.allocationId, lease.allocationId);
  await client.release(next);
  assert.equal(net.allocationStatus(lease.allocationId), 'expired');
});
