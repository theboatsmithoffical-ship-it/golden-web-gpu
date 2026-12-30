import assert from 'node:assert/strict';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { on, once } from 'node:events';
import { readFileSync } from 'node:fs';
import { request } from 'node:https';
import { json } from 'node:stream/consumers';
import { test } from 'node:test';
import { runOp } from '../../src/jobs.mjs';
import { getJob } from '../../src/network.mjs';
import { startRamNetwork } from '../fixtures/ram-network.mjs';

const MIB = 1024 ** 2;
const remaining = (80 - 64) * MIB;
const ttlMs = 120_000;
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');
// No job minimum: admission must account for the configured runner itself.
const spec = { op: 'mandelbrot', width: 32, height: 32, iterations: 100 };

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

function submitCpu(net) {
  return post(net, '/api/jobs', { category: 'compute', hardware: 'cpu', units: 1, replicas: 1, spec }, 201);
}

// Observe a completed, authenticated claim that started after job submission.
// A pending task before the worker has polled is not evidence of refusal.
async function waitForClaim({ server, workerId }) {
  const signal = AbortSignal.timeout(20_000);
  for await (const [req, res] of on(server, 'request', { signal })) {
    if (req.method !== 'POST' || req.url !== `/api/workers/${workerId}/claim`) continue;
    assert.ok(req.headers['x-gw-sig']);
    if (!res.writableFinished) await once(res, 'finish', { signal });
    assert.equal(res.statusCode, 200);
    return;
  }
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

// The sandbox has exited by the time the POST arrives. This holds the real
// compute lease and its byte charge, not a live child or a particular RSS.
async function verifyCompute({ db, workerId }, job, resultReady, whileLeased) {
  const result = await resultReady();
  try {
    assert.equal(result.path, `/api/workers/${workerId}/tasks/${job.tasks[0].id}/result`);
    const [task] = getJob(db, job.id).tasks;
    assert.equal(task.status, 'leased');
    assert.equal(task.workerId, workerId);
    assert.equal(task.attempts, 1);
    await whileLeased();
    assert.equal(getJob(db, job.id).tasks[0].status, 'leased');
  } finally { await result.forward(); }

  const done = getJob(db, job.id);
  assert.equal(done.status, 'completed');
  assert.equal(done.tasks.length, 1);
  assert.equal(done.tasks[0].workerId, workerId);
  assert.equal(done.verifications[0].outcome, 'verified');
  assert.equal(done.verifications[0].canonicalHash, runOp(spec).hash);
}

test('mixed worker serves RAM and refreshes telemetry while its signed CPU result is pending', async t => {
  const net = await startRamNetwork({ mixed: true });
  t.after(net.close);
  const { client, workerId } = net;
  const lease = await client.reserve({ workerId, bytes: 16_384, ttlMs });
  const object = { ...lease, objectId: randomUUID() };
  const data = randomBytes(4096);
  await client.create({ ...object, generation: 0 }, data);
  const before = net.telemetry();

  await post(net, '/api/allowance/claim', {}, 200);
  const resultReady = holdComputeResult(net);
  const job = await submitCpu(net);
  const read = { ...object, generation: 2, offset: 0, length: data.length };
  await verifyCompute(net, job, resultReady, async () => {
    assert.equal(lease.workerId, workerId);
    const patch = randomBytes(128);
    await client.patch({ ...object, generation: 1, offset: 17 }, patch);
    patch.copy(data, 17);
    assert.ok((await client.get(read)).equals(data));
    const during = net.telemetry();
    assert.ok(during.sampledAt > before.sampledAt);
    assert.equal(during.reservedBytes, lease.bytes);
    assert.equal(during.usedBytes, data.length);
    assert.equal(during.stagedBytes, 0);
  });

  assert.equal(net.allocationStatus(lease.allocationId), 'active');
  assert.ok((await client.get(read)).equals(data));
  await client.release(lease);
  assert.equal(net.telemetry().reservedBytes, 0);
});

function usage(net, reserved, used = 0, staged = 0) {
  const sample = net.telemetry();
  assert.equal(sample.runnerBytes, 64 * MIB);
  assert.equal(sample.maxRamBytes, 80 * MIB);
  assert.equal(sample.capacityBytes, 32 * MIB);
  assert.equal(sample.pressure, false);
  assert.equal(sample.reservedBytes, reserved);
  assert.equal(sample.usedBytes, used);
  assert.equal(sample.stagedBytes, staged);
}

async function cappedNetwork(t) {
  const net = await startRamNetwork({ mixed: true, memoryMb: 64, maxRamMb: 80 });
  t.after(net.close);
  usage(net, 0);
  assert.ok(net.telemetry().hostHeadroomBytes >= 80 * MIB, 'requires 80 MiB of real host headroom');
  await post(net, '/api/allowance/claim', {}, 200);
  return net;
}

test('M5 compute first: a signed CPU lease leaves exactly 16 MiB for RAM until settlement', async t => {
  const net = await cappedNetwork(t);
  const { client, workerId } = net;
  const reserve = bytes => client.reserve({ workerId, bytes, ttlMs });
  const resultReady = holdComputeResult(net);
  const job = await submitCpu(net);
  let exact;
  await verifyCompute(net, job, resultReady, async () => {
    await assert.rejects(reserve(remaining + 1), { code: 'CAPACITY', status: 503 });
    usage(net, 0);
    exact = await reserve(remaining);
    await assert.rejects(reserve(1), { code: 'CAPACITY', status: 503 });
    usage(net, remaining);
  });

  // Keep the exact-fit allocation. Only the compute charge has gone away.
  // A fresh request ID retries admission instead of replaying the refusal.
  const extra = await reserve(1);
  assert.equal(extra.bootId, exact.bootId);
  usage(net, remaining + 1);
  await client.release(extra);
  await client.release(exact);
  usage(net, 0);
});

test('M5 RAM first: releasing one byte admits the queued CPU task alongside a staged replacement', async t => {
  const net = await cappedNetwork(t);
  const { client, workerId } = net;
  const lease = await client.reserve({ workerId, bytes: remaining, ttlMs });
  const extra = await client.reserve({ workerId, bytes: 1, ttlMs });
  const { allocationId, bootId, leaseVersion } = lease;
  const object = { allocationId, bootId, leaseVersion, objectId: randomUUID() };
  const original = randomBytes(1024), replacement = randomBytes(4096);
  await client.create({ ...object, generation: 0 }, original);
  const put = {
    op: 'put', ...object, generation: 1, offset: 0, uploadId: randomUUID(),
    totalBytes: replacement.length, uploadSha256: sha256(replacement),
  };
  const write = (chunkOffset, bytes) => client.call({ ...put, chunkOffset, chunkSha256: sha256(bytes) }, bytes);
  const first = replacement.subarray(0, 2048);
  const pending = await write(0, first);
  assert.deepEqual(pending.result, { published: false, uploadId: put.uploadId, nextOffset: first.length });
  usage(net, remaining + 1, original.length, first.length);

  const job = await submitCpu(net);
  await waitForClaim(net);
  const [task] = getJob(net.db, job.id).tasks;
  assert.equal(task.status, 'pending');
  assert.equal(task.workerId, null);
  assert.equal(task.attempts, 0);

  const resultReady = holdComputeResult(net);
  await client.release(extra);
  await verifyCompute(net, job, resultReady, async () => {
    // Both committed and staged bytes are inside the remaining reservation.
    usage(net, remaining, original.length, first.length);
    const read = { ...object, generation: 1, offset: 0, length: original.length };
    assert.ok((await client.get(read)).equals(original));
    await assert.rejects(client.reserve({ workerId, bytes: 1, ttlMs }), { code: 'CAPACITY', status: 503 });
    const finish = await write(first.length, replacement.subarray(first.length));
    assert.equal(finish.result.published, true);
    assert.equal(finish.result.objectSha256, put.uploadSha256);
    usage(net, remaining, replacement.length);
  });
  assert.ok((await client.get({ ...object, generation: 2, offset: 0, length: replacement.length })).equals(replacement));
  await client.release(lease);
  usage(net, 0);
});
