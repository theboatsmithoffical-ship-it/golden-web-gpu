import assert from 'node:assert/strict';
import { hash } from 'node:crypto';
import { once } from 'node:events';
import { readFileSync } from 'node:fs';
import { request } from 'node:https';
import { json } from 'node:stream/consumers';
import { test } from 'node:test';
import { runOp } from '../../src/jobs.mjs';
import { TREASURY } from '../../src/ledger.mjs';
import { getJob, reconcileSettlements } from '../../src/network.mjs';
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
  assert.equal(res.statusCode, status, path);
  return result;
}

// Hold only the signed result. The CPU child has exited; the coordinator's
// compute lease and byte charge stay live until the real handler settles it.
async function duringLease(net, spec, churn) {
  const { server, workerId, db } = net;
  const [route] = server.listeners('request');
  const held = Promise.withResolvers();
  let forward;
  function gate(req, res) {
    if (req.url.startsWith(`/api/workers/${workerId}/tasks/`) && req.url.endsWith('/result')) {
      forward = () => route.call(server, req, res);
      held.resolve(req);
    } else return route.call(server, req, res);
  }
  server.off('request', route).on('request', gate);
  const timer = setTimeout(() => held.reject(new Error('Missing CPU result')), 20_000);
  try {
    const [job, req] = await Promise.all([
      post(net, '/api/jobs', { category: 'compute', hardware: 'cpu', units: 1, replicas: 1, spec }, 201),
      held.promise,
    ]);
    assert.equal(req.url, `/api/workers/${workerId}/tasks/${job.tasks[0].id}/result`);
    assert.ok(req.headers['x-gw-sig']);
    const leased = db.prepare(`SELECT id FROM tasks WHERE worker_id=? AND status='leased' AND lease_expires>?`);
    assert.equal(leased.get(workerId, Date.now())?.id, job.tasks[0].id);
    await churn();
    assert.equal(leased.get(workerId, Date.now())?.id, job.tasks[0].id);
    return job;
  } finally {
    clearTimeout(timer);
    server.off('request', gate).on('request', route);
    await forward?.();
  }
}

test('M7: one signed mixed worker cycles CPU leases and RAM generations on one boot', async t => {
  const net = await startRamNetwork({ mixed: true, memoryMb: 64, maxRamMb: 80 });
  t.after(net.close);
  const { db, client, workerId } = net;
  const { boot_id } = db.prepare('SELECT boot_id FROM ram_providers WHERE worker_id=? AND active=1').get(workerId);
  let seq = 0, minHeadroom = Infinity;
  function sample(reserved, used = 0) {
    const s = net.telemetry();
    assert.ok(s.reportSeq > seq);
    seq = s.reportSeq;
    assert.equal(s.pressure, false);
    assert.equal(s.runnerBytes, 64 * 1024 ** 2);
    assert.equal(s.maxRamBytes, 80 * 1024 ** 2);
    assert.ok(s.runnerBytes + reserved <= s.maxRamBytes);
    assert.ok(s.runnerBytes <= s.hostHeadroomBytes && s.hostHeadroomBytes <= s.availableBytes);
    minHeadroom = Math.min(minHeadroom, s.hostHeadroomBytes);
    assert.deepEqual([s.reservedBytes, s.usedBytes, s.stagedBytes], [reserved, used, 0]);
  }

  sample(0);
  await post(net, '/api/allowance/claim', {}, 200);
  for (let i = 1; i <= 3; i++) {
    const lease = await client.reserve({ workerId, bytes: 16_384, ttlMs: 120_000 });
    assert.equal(lease.workerId, workerId);
    assert.equal(lease.bootId, boot_id);
    sample(lease.bytes);
    const object = { ...lease, objectId: 'mixed' };
    const initial = Buffer.alloc(4096, i), next = Buffer.alloc(8192, i + 10);
    const created = await client.create(object, initial);
    assert.equal(created.objectSha256, hash('sha256', initial));
    sample(lease.bytes, initial.length);

    const spec = { op: 'mandelbrot', width: 32 + i, height: 32, iterations: 100 };
    const job = await duringLease(net, spec, async () => {
      assert.equal(net.allocationStatus(lease.allocationId), 'active');
      assert.ok((await client.get({ ...object, generation: 1, offset: 0, length: initial.length })).equals(initial));
      sample(lease.bytes, initial.length);
      const updated = await client.put({ ...object, generation: 1 }, next);
      assert.equal(updated.objectSha256, hash('sha256', next));
      sample(lease.bytes, next.length);
      assert.ok((await client.get({ ...object, generation: 2, offset: 0, length: next.length })).equals(next));
      sample(lease.bytes, next.length);
    });

    const done = getJob(db, job.id), expected = runOp(spec).hash;
    assert.equal(done.status, 'completed');
    assert.deepEqual(done.tasks.map(a => [a.workerId, a.attempts, a.resultHash]), [[workerId, 1, expected]]);
    assert.deepEqual(done.verifications.map(v => [v.outcome, v.canonicalHash]), [['verified', expected]]);
    const payouts = db.prepare(`SELECT kind, to_acct, amount FROM ledger_entries WHERE from_acct=? ORDER BY kind`)
      .all(job.escrowAcct);
    const reward = Math.floor(job.quote.total * 0.85);
    assert.deepEqual(payouts.map(p => [p.kind, p.to_acct, p.amount]), [
      ['network_fee', TREASURY, job.quote.total - reward], ['worker_reward', `worker:${workerId}`, reward],
    ]);

    await client.delete({ ...object, generation: 2 });
    sample(lease.bytes);
    await client.release(lease);
    sample(0);
    assert.equal(net.allocationStatus(lease.allocationId), 'released');
    assert.equal(db.prepare('SELECT count(*) AS n FROM ram_objects').get().n, 0);
    assert.equal(db.prepare('SELECT count(*) AS n FROM ram_receipts WHERE outcome IS NULL OR pending_bytes!=0').get().n, 0);
  }
  assert.ok(reconcileSettlements(db).ok);
  const start = performance.now();
  await net.withdrawWorker();
  assert.equal(db.prepare('SELECT active FROM ram_providers WHERE worker_id=?').get(workerId).active, 0);
  t.diagnostic(`Minimum sampled host headroom ${minHeadroom} bytes; withdrawal to exit ${Math.round(performance.now() - start)} ms`);
});
