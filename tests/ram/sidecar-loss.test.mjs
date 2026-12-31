import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { on } from 'node:events';
import { resolve } from 'node:path';
import { test } from 'node:test';
import { readRamOptions } from '../../src/ram/provider.mjs';
import { createWorker, registerWorkerAt } from '../../src/worker.mjs';
import { startRamNetwork } from '../fixtures/ram-network.mjs';

const stale = { code: 'STALE', status: 409 };
const exe = process.platform === 'win32' ? 'gw-ram-engine.exe' : 'gw-ram-engine';

test('RAM HTTPS: sidecar death alone withdraws a live lease and fences the object across boots',
  { timeout: 120_000 }, async t => {
  const net = await startRamNetwork();
  let worker, ready;
  t.after(async () => {
    try { if (worker?.state.running) await worker.stop(); }
    finally { await net.close(); }
  });

  // Keep the fixture's CLI provider as a control. Enroll a second real worker
  // in this process so only its own supervised engine PID is ever targeted.
  const { client, coordinator, db, server } = net;
  const ram = readRamOptions([
    '--ram', '--ram-only', '--ram-mb', '1', '--ram-min-free-mb', '1', '--ram-max-pressure-pct', '100',
    '--coordinator', coordinator, '--ca', net.caPath,
    '--ram-bin', process.env.GW_RAM_BIN || resolve(import.meta.dirname, '../../ram/target/debug', exe),
  ], {});
  const { id: workerId, privateKey } = await registerWorkerAt(coordinator, { name: 'sidecar-loss' }, ram.fetchImpl);
  worker = createWorker({ coordinator, workerId, privateKey, ram, onRamReady: id => ready.resolve(id) });
  async function boot() {
    ready = Promise.withResolvers();
    const done = worker.start();
    assert.equal(await Promise.race([ready.promise, done]), workerId);
    return { done };
  }

  async function signedPosts(...actions) {
    const signal = AbortSignal.timeout(7_500);
    for await (const [req] of on(server, 'request', { signal })) {
      if (req.url !== `/api/ram/v1/worker/${workerId}/${actions[0]}`) continue;
      assert.ok(req.headers['x-gw-sig']);
      actions.shift();
      if (!actions.length) return;
    }
  }

  function usage(reserved, used) {
    for (const sample of [worker.hostStatus().ram.telemetry, net.telemetry(workerId)]) {
      assert.equal(sample.reservedBytes, reserved);
      assert.equal(sample.usedBytes, used);
      assert.equal(sample.stagedBytes, 0);
    }
  }

  const objectId = randomUUID();
  const source = Buffer.alloc(4096, 0xa5);
  const objectSha256 = createHash('sha256').update(source).digest('hex');
  async function publish(lease) {
    const object = { ...lease, objectId };
    assert.deepEqual(await client.create(object, source), {
      published: true, objectId, generation: 1, sizeBytes: source.length, objectSha256,
    });
    return { ...object, generation: 1, offset: 0, length: source.length };
  }

  const provider = db.prepare('SELECT active, fresh_until FROM ram_providers WHERE worker_id=? AND boot_id=?');
  const objects = db.prepare('SELECT count(*) AS n FROM ram_objects WHERE allocation_id=?');
  const request = { workerId, bytes: 16_384, ttlMs: 120_000 };
  const first = await boot();
  const lease = await client.reserve(request);
  const read = await publish(lease);
  // Observe the poll *after* the get result so the kill cannot race stats IPC.
  const [, bytes] = await Promise.all([signedPosts('result', 'poll'), client.get(read)]);
  assert.ok(bytes.equals(source));
  assert.equal(net.allocationStatus(lease.allocationId), 'active');
  assert.equal(objects.get(lease.allocationId).n, 1);
  usage(lease.bytes, source.length);
  const before = provider.get(workerId, lease.bootId);
  assert.equal(before.active, 1);
  const { pid, bootId, running } = worker.hostStatus().ram;
  assert.equal(bootId, lease.bootId);
  assert.ok(running && Number.isSafeInteger(pid) && pid > 1 && pid !== process.pid);
  assert.ok(process.kill(pid, 'SIGKILL'));
  await Promise.all([signedPosts('bye'), assert.rejects(first.done, /RAM engine exited unexpectedly/)]);

  // No owner stop, replacement hello or expiry can account for this loss.
  const stopped = worker.hostStatus().ram;
  assert.equal(stopped.running, false);
  assert.equal(stopped.restartRequired, true);
  assert.equal(stopped.pid, null);
  assert.equal(stopped.telemetry, null);
  assert.ok(Date.now() < before.fresh_until && Date.now() < lease.expiresAt);
  assert.equal(provider.get(workerId, lease.bootId).active, 0);
  assert.equal(net.allocationStatus(lease.allocationId), 'lost');
  assert.equal(objects.get(lease.allocationId).n, 0);
  await assert.rejects(client.get(read), stale);
  await assert.rejects(client.renew({ ...lease, ttlMs: 240_000 }), stale);
  await assert.rejects(client.reserve(request), { code: 'UNAVAILABLE', status: 503 });
  const control = await client.reserve({ bytes: 1, ttlMs: request.ttlMs });
  assert.equal(control.workerId, net.workerId);
  await client.release(control);

  const second = await boot();
  usage(0, 0);
  const fresh = await client.reserve({ ...request, bytes: ram.capacityBytes });
  assert.equal(fresh.workerId, lease.workerId);
  assert.notEqual(fresh.bootId, lease.bootId);
  assert.notEqual(fresh.allocationId, lease.allocationId);
  await assert.rejects(client.metadata({ ...fresh, objectId }), { code: 'NOT_FOUND', status: 404 });
  const restored = await publish(fresh);
  await assert.rejects(client.get(read), stale);
  await assert.rejects(client.get({ ...restored, bootId: lease.bootId }), stale);
  await assert.rejects(client.release(lease), stale);
  assert.ok((await client.get(restored)).equals(source));
  usage(fresh.bytes, source.length);
  assert.deepEqual(await client.release(fresh), { released: true });
  assert.equal(net.allocationStatus(fresh.allocationId), 'released');
  assert.equal(net.allocationStatus(lease.allocationId), 'lost');
  usage(0, 0);
  await worker.stop();
  await second.done;
});
