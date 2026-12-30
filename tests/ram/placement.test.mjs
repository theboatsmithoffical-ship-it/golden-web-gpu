import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { startRamNetwork } from '../fixtures/ram-network.mjs';

test('RAM placement: two pinned providers isolate the same object name and reclaim independently', async t => {
  const net = await startRamNetwork();
  t.after(net.close);
  const { client, workerId: first } = net;
  const second = await net.addProvider();
  assert.notEqual(first, second);

  function usage(workerId, reservedBytes, usedBytes) {
    const sample = net.telemetry(workerId);
    assert.equal(sample.capacityBytes, net.capacityBytes);
    assert.equal(sample.reservedBytes, reservedBytes);
    assert.equal(sample.usedBytes, usedBytes);
    assert.equal(sample.stagedBytes, 0);
  }

  // An unknown pin must not silently fall back to one of the two live workers.
  const ttlMs = 120_000;
  await assert.rejects(client.reserve({ workerId: 'w_missing', bytes: 1, ttlMs }),
    { code: 'UNAVAILABLE', status: 503 });
  const [a, b] = await Promise.all([
    client.reserve({ workerId: first, bytes: 16_384, ttlMs }),
    client.reserve({ workerId: second, bytes: 32_768, ttlMs }),
  ]);
  assert.equal(a.workerId, first);
  assert.equal(b.workerId, second);
  assert.notEqual(a.allocationId, b.allocationId);
  assert.notEqual(a.bootId, b.bootId);

  const objectId = randomUUID();
  const left = randomBytes(4096), right = randomBytes(8192);
  await Promise.all([
    client.create({ ...a, objectId, generation: 0 }, left),
    client.create({ ...b, objectId, generation: 0 }, right),
  ]);
  usage(first, a.bytes, left.length);
  usage(second, b.bytes, right.length);
  const readA = { ...a, objectId, generation: 1, offset: 0, length: left.length };
  const readB = { ...b, objectId, generation: 1, offset: 0, length: right.length };
  const [fromA, fromB] = await Promise.all([client.get(readA), client.get(readB)]);
  assert.ok(fromA.equals(left));
  assert.ok(fromB.equals(right));
  await assert.rejects(client.get({ ...readA, bootId: b.bootId }), { code: 'STALE', status: 409 });
  const otherJob = net.clientFor({ jobId: net.otherJobId });
  await assert.rejects(otherJob.get(readB), { code: 'FORBIDDEN', status: 403 });

  await client.release(a);
  assert.equal(net.allocationStatus(a.allocationId), 'released');
  assert.equal(net.allocationStatus(b.allocationId), 'active');
  await assert.rejects(client.get(readA), { code: 'STALE', status: 409 });
  assert.ok((await client.get(readB)).equals(right));
  usage(first, 0, 0);
  usage(second, b.bytes, right.length);
  await client.release(b);
  assert.equal(net.allocationStatus(b.allocationId), 'released');
  usage(second, 0, 0);
});
