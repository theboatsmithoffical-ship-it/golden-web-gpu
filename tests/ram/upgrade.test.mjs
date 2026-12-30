import { test } from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync, randomUUID, sign } from 'node:crypto';
import { once } from 'node:events';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { request } from 'node:https';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { json } from 'node:stream/consumers';
import { loadConfig } from '../../src/config.mjs';
import { openDb } from '../../src/db.mjs';
import { claimAllowance } from '../../src/ledger.mjs';
import { registerWorker, submitJob, workerSignatureMessage } from '../../src/network.mjs';
import { createRamClient } from '../../src/ram/client.mjs';
import { createRamTransport } from '../../src/ram/transport.mjs';
import { createServer } from '../../src/server.mjs';
import { createRamTls } from '../fixtures/ram-tls.mjs';

function computeState(db) {
  const state = {};
  for (const table of ['accounts', 'ledger_entries', 'workers', 'jobs', 'tasks']) {
    state[table] = db.prepare(`SELECT * FROM ${table} ORDER BY id`).all();
  }
  return state;
}

async function signedHeartbeat(coordinator, ca, worker) {
  const path = `/api/workers/${worker.id}/heartbeat`;
  const body = JSON.stringify({ ramMb: 8192 });
  const ts = String(Date.now()), nonce = randomUUID();
  const message = workerSignatureMessage('POST', path, ts, nonce, body);
  const headers = {
    'content-type': 'application/json', 'x-gw-ts': ts, 'x-gw-nonce': nonce,
    'x-gw-sig': sign(null, Buffer.from(message), worker.privateKey).toString('base64'),
  };
  const req = request(coordinator + path, { method: 'POST', ca, headers, agent: false, signal: AbortSignal.timeout(5000) });
  const [res] = await once(req.end(body), 'response');
  const reply = await json(res);
  assert.equal(res.statusCode, 200);
  assert.equal(reply.ok, true);
  return reply.serverTime;
}

test('RAM opt-in preserves an existing compute database without treating ramMb as an offer', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'gw-ram-upgrade-'));
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5 }));
  const { certPath, keyPath, caPath } = createRamTls(dir);
  const ca = readFileSync(caPath);
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const keyId = 'alice-key', jobId = 'ram-job';
  const requesters = join(dir, 'requesters.json');
  writeFileSync(requesters, JSON.stringify({
    [keyId]: { principal: 'alice', jobIds: [jobId], publicKey: publicKey.export({ type: 'spki', format: 'pem' }) },
  }));

  async function boot(flag, check) {
    const env = {
      GW_DB_PATH: join(dir, 'compute.db'), GW_USER: 'alice', GW_REQUIRE_SIGNED_WORKERS: '1',
      GW_TLS_CERT: certPath, GW_TLS_KEY: keyPath, GW_RAM_ENABLED: flag, GW_RAM_REQUESTERS: requesters,
    };
    const cfg = loadConfig(env);
    const db = openDb(cfg.dbPath);
    let server, client;
    try {
      server = createServer({ db, cfg, env });
      await once(server.listen(0, '127.0.0.1'), 'listening');
      const coordinator = `https://127.0.0.1:${server.address().port}`;
      client = createRamClient({ coordinator, ca, keyId, privateKey, jobId });
      await check({ db, cfg, coordinator, client });
    } finally {
      client?.close();
      if (server) await new Promise(resolve => server.close(resolve));
      db.close();
    }
  }

  let worker, before;
  const reserve = client => client.reserve({ workerId: worker.id, bytes: 1, ttlMs: 30_000 });
  async function disabled({ client, coordinator }) {
    await assert.rejects(reserve(client), { status: 404 });
    const peer = createRamTransport({ coordinator, ca, privateKey: worker.privateKey });
    try {
      await assert.rejects(peer.post(`/api/ram/v1/worker/${worker.id}/bye`, { bootId: 'unused' }), { status: 404 });
    } finally { peer.close(); }
  }

  await boot(undefined, async net => {
    const { db, cfg } = net;
    claimAllowance(db, 'alice');
    worker = registerWorker(db, { name: 'legacy', categories: ['compute'], ramMb: 8192 }, cfg, Date.now(), 'alice');
    submitJob(db, { requester: 'alice', category: 'compute', spec: { op: 'mandelbrot' } }, cfg);
    before = computeState(db);
    await disabled(net);
    assert.deepEqual(db.prepare("SELECT name FROM sqlite_schema WHERE type='table' AND name GLOB 'ram_*'").all(), []);
  });

  function noSharing(db) {
    assert.equal(db.prepare('SELECT 1 FROM ram_providers').get(), undefined);
    assert.equal(db.prepare('SELECT 1 FROM ram_allocations').get(), undefined);
    // Only the enabled probe should have reached admission, with no bytes charged.
    assert.deepEqual(db.prepare('SELECT pending_bytes FROM ram_receipts').all().map(r => r.pending_bytes), [0]);
    assert.deepEqual(computeState(db), before);
  }

  await boot('1', async ({ db, coordinator, client }) => {
    assert.deepEqual(computeState(db), before);
    before.workers[0].last_seen = await signedHeartbeat(coordinator, ca, worker);
    await assert.rejects(reserve(client), { status: 503, code: 'UNAVAILABLE' });
    noSharing(db);
  });

  await boot('0', async net => {
    await disabled(net);
    noSharing(net.db);
  });
});
