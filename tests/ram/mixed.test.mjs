import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { readFileSync } from 'node:fs';
import { request } from 'node:https';
import { json } from 'node:stream/consumers';
import { test } from 'node:test';
import { runOp } from '../../src/jobs.mjs';
import { getJob } from '../../src/network.mjs';
import { startRamNetwork } from '../fixtures/ram-network.mjs';

async function post(net, path, body, status) {
  const req = request(net.coordinator + path, {
    method: 'POST', ca: readFileSync(net.caPath), rejectUnauthorized: true,
    headers: { 'content-type': 'application/json' }, signal: AbortSignal.timeout(10_000),
  });
  const response = once(req, 'response');
  req.end(JSON.stringify(body));
  const [res] = await response;
  const result = await json(res);
  assert.equal(res.statusCode, status);
  return result;
}

// Hold just the signed result POST at the HTTPS boundary. The CPU loop stays
// blocked regardless of task speed; the original handler still verifies the
// untouched request and settles the task when the test forwards it.
function holdComputeResult({ server, workerId }) {
  const held = Promise.withResolvers();
  const [route] = server.listeners('request');
  function gate(req, res) {
    if (req.url.startsWith(`/api/workers/${workerId}/tasks/`) && req.url.endsWith('/result')) {
      held.resolve({ path: req.url, forward: () => route.call(server, req, res) });
    } else return route.call(server, req, res);
  }
  server.off('request', route).on('request', gate);
  return async () => {
    const timer = setTimeout(() => held.reject(new Error('No CPU task result from the RAM provider')), 20_000);
    try { return await held.promise; }
    finally {
      clearTimeout(timer);
      server.off('request', gate).on('request', route);
    }
  };
}

test('mixed worker serves RAM and refreshes telemetry while its signed CPU result is pending', async t => {
  const net = await startRamNetwork({ mixed: true });
  t.after(net.close);
  const { client, db, workerId } = net;
  const lease = await client.reserve({ workerId, bytes: 16_384, ttlMs: 120_000 });
  const object = { ...lease, objectId: randomUUID() };
  const data = randomBytes(4096);
  await client.create({ ...object, generation: 0 }, data);
  const before = net.telemetry();

  await post(net, '/api/allowance/claim', {}, 200);
  const resultReady = holdComputeResult(net);
  const spec = { op: 'mandelbrot', width: 32, height: 32, iterations: 100 };
  const job = await post(net, '/api/jobs', { category: 'compute', hardware: 'cpu', units: 1, replicas: 1, spec }, 201);
  const result = await resultReady();
  const read = { ...object, generation: 2, offset: 0, length: data.length };
  try {
    assert.equal(result.path, `/api/workers/${workerId}/tasks/${job.tasks[0].id}/result`);
    const [task] = getJob(db, job.id).tasks;
    assert.equal(task.status, 'leased');
    assert.equal(task.workerId, lease.workerId);
    const patch = randomBytes(128);
    await client.patch({ ...object, generation: 1, offset: 17 }, patch);
    patch.copy(data, 17);
    assert.ok((await client.get(read)).equals(data));
    const during = net.telemetry();
    assert.ok(during.sampledAt > before.sampledAt);
    assert.equal(during.reservedBytes, lease.bytes);
    assert.equal(during.usedBytes, data.length);
    assert.equal(during.stagedBytes, 0);
    assert.equal(getJob(db, job.id).tasks[0].status, 'leased');
  } finally { await result.forward(); }

  const done = getJob(db, job.id);
  assert.equal(done.status, 'completed');
  assert.equal(done.tasks.length, 1);
  assert.equal(done.tasks[0].workerId, workerId);
  assert.equal(done.verifications[0].outcome, 'verified');
  assert.equal(done.verifications[0].canonicalHash, runOp(spec).hash);
  assert.equal(net.allocationStatus(lease.allocationId), 'active');
  assert.ok((await client.get(read)).equals(data));
  await client.release(lease);
  assert.equal(net.telemetry().reservedBytes, 0);
});
