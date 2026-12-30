import { before, test } from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync, verify } from 'node:crypto';
import { once } from 'node:events';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer } from 'node:https';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { workerSignatureMessage } from '../../src/network.mjs';
import { createRamTransport } from '../../src/ram/transport.mjs';
import { encodeFrame, MAX_CHUNK, MAX_FRAME } from '../../src/ram/wire.mjs';
import { createRamTls } from '../fixtures/ram-tls.mjs';

const { publicKey, privateKey } = generateKeyPairSync('ed25519');
const path = '/api/ram/v1/request/alice-key';
const headers = { 'content-type': 'application/octet-stream' };
let tls, wrongCa;

before(() => {
  const dir = mkdtempSync(join(tmpdir(), 'gw-ram-transport-'));
  try {
    const { certPath, keyPath } = createRamTls(dir);
    tls = { cert: readFileSync(certPath), key: readFileSync(keyPath) };
    wrongCa = readFileSync(createRamTls(dir).caPath);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

async function loopback(t, respond, ca = tls.cert) {
  const server = createServer(tls, respond);
  let client;
  t.after(async () => {
    client?.close();
    const closed = once(server, 'close');
    server.close();
    server.closeAllConnections();
    await closed;
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const coordinator = `https://127.0.0.1:${server.address().port}`;
  client = createRamTransport({ coordinator, ca, privateKey });
  return client;
}

test('RAM HTTPS signs the exact binary frame with a fresh nonce on every POST', async (t) => {
  const header = { op: 'create', label: 'café' };
  const bytes = Buffer.alloc(MAX_CHUNK, Buffer.from([0, 255, 10, 128, 1]));
  const result = { sizeBytes: bytes.length };
  const requests = [];
  const client = await loopback(t, (req, res) => {
    const chunks = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => {
      requests.push({ req, raw: Buffer.concat(chunks) });
      res.writeHead(201, headers).end(encodeFrame({ ok: true, result }, bytes));
    });
  });

  for (let i = 0; i < 2; i++) {
    const reply = await client.post(path, header, bytes);
    assert.deepEqual(reply.result, result);
    assert.ok(reply.bytes.equals(bytes));
  }
  assert.equal(requests.length, 2);
  const nonces = new Set();
  for (const { req, raw } of requests) {
    assert.equal(req.method, 'POST');
    assert.equal(req.url, path);
    assert.equal(req.headers['content-type'], headers['content-type']);
    assert.ok(raw.equals(encodeFrame(header, bytes)));
    const { 'x-gw-ts': ts, 'x-gw-nonce': nonce, 'x-gw-sig': sig } = req.headers;
    assert.match(ts, /^\d{13}$/);
    assert.match(nonce, /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/);
    nonces.add(nonce);
    const message = workerSignatureMessage(req.method, req.url, ts, nonce, raw);
    assert.ok(verify(null, Buffer.from(message), publicKey, Buffer.from(sig, 'base64')));
  }
  assert.equal(nonces.size, 2);
});

test('RAM HTTPS rejects a different localhost certificate before sending HTTP', async (t) => {
  let requests = 0;
  const client = await loopback(t, (req, res) => {
    requests++;
    res.end();
  }, wrongCa);
  await assert.rejects(client.post(path, {}), { code: /SELF_SIGNED|UNABLE_TO_VERIFY|ISSUER/ });
  assert.equal(requests, 0);
});

test('RAM HTTPS does not forward signed requests even on a same-origin redirect', async (t) => {
  const visited = [];
  const client = await loopback(t, (req, res) => {
    visited.push(req.url);
    if (req.url === path) res.writeHead(307, { location: '/api/ram/v1/request/other' });
    res.end();
  });
  await assert.rejects(client.post(path, {}), { code: 'REDIRECT', status: 307 });
  assert.deepEqual(visited, [path]);
});

test('RAM HTTPS preserves framed errors and rejects oversized responses before EOF', { timeout: 10_000 }, async (t) => {
  const client = await loopback(t, (req, res) => {
    req.resume();
    if (req.url === path) {
      res.writeHead(409, headers).end(encodeFrame({ ok: false, code: 'STALE', error: 'stale generation' }));
    } else {
      res.writeHead(200, { ...headers, 'content-length': MAX_FRAME + 1 });
      res.flushHeaders(); // Deliberately never send the body.
    }
  });
  await assert.rejects(client.post(path, {}), { code: 'STALE', status: 409, message: 'stale generation' });
  await assert.rejects(client.post('/api/ram/v1/worker/w_1/poll', {}), { code: 'BAD_RESPONSE', status: 200 });
});

for (const action of ['abort', 'close']) {
  test(`RAM HTTPS ${action} cancels a partial response and releases its socket`, { timeout: 10_000 }, async (t) => {
    const started = Promise.withResolvers();
    const disconnected = Promise.withResolvers();
    const client = await loopback(t, (req, res) => {
      req.resume();
      res.once('close', disconnected.resolve);
      res.writeHead(200, headers);
      res.write(Buffer.alloc(4), started.resolve);
    });
    const controller = new AbortController();
    const pending = client.post(path, {}, undefined, { signal: controller.signal });
    await Promise.race([started.promise, pending]);
    if (action === 'abort') controller.abort();
    else client.close();
    await assert.rejects(pending, { code: action === 'abort' ? 'ABORT_ERR' : 'CLOSED' });
    await disconnected.promise;
    client.close();
    await assert.rejects(client.post(path, {}), { code: 'CLOSED' });
  });
}
