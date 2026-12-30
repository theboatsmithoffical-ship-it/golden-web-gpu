import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync, randomUUID, sign } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDb } from '../src/db.mjs';
import { registerWorker } from '../src/network.mjs';
import { createRamAuthorization } from '../src/ram/authorization.mjs';

const NOW = 1_800_000_000_000;
const REQUEST_URL = '/api/ram/v1/request/alice-key';
const FRAME = Buffer.from([0x00, 0xff, 0x61, 0x00]);
const DAMAGED = Buffer.from([0x00, 0xfe, 0x61, 0x00]); // Same UTF-8 text, different bytes.
const INVALID = { code: 'INVALID', status: 400 };
const UNAUTHORIZED = { code: 'UNAUTHORIZED', status: 401 };
const FORBIDDEN = { code: 'FORBIDDEN', status: 403 };

function fixture(t) {
  const db = openDb(':memory:');
  t.after(() => db.close());
  const dir = mkdtempSync(join(tmpdir(), 'gw-ram-auth-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const env = { GW_RAM_REQUESTERS: join(dir, 'requesters.json') };
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  const entry = { principal: 'alice', publicKey: publicKey.export({ type: 'spki', format: 'pem' }), jobIds: ['job_123'] };
  writeFileSync(env.GW_RAM_REQUESTERS, JSON.stringify({ 'alice-key': entry }));
  return { db, env, entry, privateKey, ...createRamAuthorization({ db, env }) };
}

function signed(key, url = REQUEST_URL, { ts = String(NOW), nonce = randomUUID(), method = 'POST' } = {}) {
  const hash = createHash('sha256').update(FRAME).digest('hex');
  const message = Buffer.from(`${method}\n${url}\n${ts}\n${nonce}\n${hash}`);
  const signature = sign(null, message, key).toString('base64');
  return {
    socket: { encrypted: true }, method, url,
    headers: { 'x-gw-ts': ts, 'x-gw-nonce': nonce, 'x-gw-sig': signature },
  };
}

test('RAM startup requires a nonempty file of Ed25519 requester keys with explicit job grants', (t) => {
  const { db, env, entry } = fixture(t);
  assert.throws(() => createRamAuthorization({ db, env: {} }), INVALID);
  const otherKey = generateKeyPairSync('x25519').publicKey.export({ type: 'spki', format: 'pem' });
  for (const config of [
    null, [], {}, { 'bad key': entry }, { key: null }, { key: { ...entry, principal: 'x'.repeat(65) } },
    { key: { ...entry, jobIds: [] } }, { key: { ...entry, jobIds: ['job_123', '*'] } },
    { key: { ...entry, jobIds: 'job_123' } }, { key: { ...entry, publicKey: otherKey } },
    { good: entry, bad: { ...entry, publicKey: 'bad key' } },
  ]) {
    writeFileSync(env.GW_RAM_REQUESTERS, JSON.stringify(config));
    assert.throws(() => createRamAuthorization({ db, env }), INVALID);
  }
  writeFileSync(env.GW_RAM_REQUESTERS, '{');
  assert.throws(() => createRamAuthorization({ db, env }), INVALID);
});

test('RAM requester identity and job access come from the verified key', (t) => {
  const { requester, privateKey } = fixture(t);
  const req = signed(privateKey);
  req.headers['x-gw-user'] = 'mallory';
  assert.equal(requester(req, 'alice-key', FRAME, 'job_123', NOW), 'alice');
  assert.throws(() => requester(signed(privateKey), 'alice-key', FRAME, 'job_1234', NOW), FORBIDDEN);
  const other = generateKeyPairSync('ed25519');
  assert.throws(() => requester(signed(other.privateKey), 'alice-key', FRAME, 'job_1234', NOW), UNAUTHORIZED);
  const unknown = signed(privateKey, '/api/ram/v1/request/constructor');
  assert.throws(() => requester(unknown, 'constructor', FRAME, 'job_123', NOW), UNAUTHORIZED);
  const unsigned = { ...req, headers: { 'x-gw-user': 'alice' } };
  assert.throws(() => requester(unsigned, 'alice-key', FRAME, 'job_123', NOW), UNAUTHORIZED);
});

test('RAM requester verifies binary bytes before consuming a persistent nonce through the full skew window', (t) => {
  const { db, env, requester, privateKey } = fixture(t);
  const nonce = randomUUID();
  const req = signed(privateKey, REQUEST_URL, { ts: String(NOW + 60_000), nonce });
  assert.throws(() => requester(req, 'alice-key', DAMAGED, 'job_123', NOW), UNAUTHORIZED);
  assert.equal(requester(req, 'alice-key', FRAME, 'job_123', NOW), 'alice');
  const restarted = createRamAuthorization({ db, env });
  assert.throws(() => restarted.requester(req, 'alice-key', FRAME, 'job_123', NOW + 120_000), UNAUTHORIZED);
  const later = signed(privateKey, REQUEST_URL, { ts: String(NOW + 120_001), nonce });
  assert.equal(restarted.requester(later, 'alice-key', FRAME, 'job_123', NOW + 120_001), 'alice');
});

test('RAM requester requires an exact HTTPS POST path, valid IDs and a Buffer', (t) => {
  const { requester, privateKey } = fixture(t);
  const check = (req, body = FRAME, job = 'job_123') => requester(req, 'alice-key', body, job, NOW);
  const req = signed(privateKey);
  assert.throws(() => check({ ...req, socket: { encrypted: false } }), UNAUTHORIZED);
  assert.throws(() => check(signed(privateKey, REQUEST_URL, { method: 'GET' })), INVALID);
  for (const suffix of ['/', '?q=1', '#fragment', '-other']) {
    assert.throws(() => check(signed(privateKey, REQUEST_URL + suffix)), INVALID);
  }
  assert.throws(() => check(req, new Uint8Array(FRAME)), INVALID);
  assert.throws(() => check(req, FRAME, 'job/123'), INVALID);
  assert.throws(() => requester(req, ['alice-key'], FRAME, 'job_123', NOW), INVALID);
});

test('RAM checks canonical timestamps, UUIDs and padded base64 even on signed requests', (t) => {
  const { requester, privateKey } = fixture(t);
  const check = (req) => requester(req, 'alice-key', FRAME, 'job_123', NOW);
  for (const ts of [String(NOW - 60_001), String(NOW + 60_001), `0${NOW}`, `${NOW}.0`, `${NOW}e0`]) {
    assert.throws(() => check(signed(privateKey, REQUEST_URL, { ts })), UNAUTHORIZED);
  }
  assert.throws(() => check(signed(privateKey, REQUEST_URL, { nonce: 'nonce' })), UNAUTHORIZED);
  const req = signed(privateKey);
  req.headers['x-gw-sig'] = req.headers['x-gw-sig'].slice(0, -2);
  assert.throws(() => check(req), UNAUTHORIZED);
  assert.equal(check(signed(privateKey, REQUEST_URL, { ts: String(NOW - 60_000) })), 'alice');
});

test('RAM worker verifies each operation and returns its registered row, rejecting replays', (t) => {
  const { db, worker } = fixture(t);
  const w = registerWorker(db, {}, { workerTokenPepper: 'test' }, NOW);
  const row = db.prepare('SELECT * FROM workers WHERE id = ?').get(w.id);
  const base = `/api/ram/v1/worker/${w.id}`;
  for (const action of ['hello', 'poll', 'result']) {
    const req = signed(w.privateKey, `${base}/${action}`);
    assert.deepEqual(worker(req, w.id, FRAME, NOW), row);
    assert.throws(() => worker(req, w.id, FRAME, NOW), UNAUTHORIZED);
  }
  for (const action of ['heartbeat', 'hello/', 'poll?query', 'result#fragment']) {
    assert.throws(() => worker(signed(w.privateKey, `${base}/${action}`), w.id, FRAME, NOW), INVALID);
  }
});

test('RAM worker withdrawal requires a signature for bye and accepts it only once', (t) => {
  const { db, worker } = fixture(t);
  const w = registerWorker(db, {}, { workerTokenPepper: 'test' }, NOW);
  const base = `/api/ram/v1/worker/${w.id}`;
  const bye = signed(w.privateKey, `${base}/bye`);
  const poll = signed(w.privateKey, `${base}/poll`);
  assert.throws(() => worker({ ...poll, url: bye.url }, w.id, FRAME, NOW), UNAUTHORIZED);
  assert.equal(worker(bye, w.id, FRAME, NOW).id, w.id);
  assert.throws(() => worker(bye, w.id, FRAME, NOW), UNAUTHORIZED);
});

test('RAM worker binds HTTPS, operation, bytes and clock with no fallback to a valid bearer token', (t) => {
  const { db, worker } = fixture(t);
  const w = registerWorker(db, {}, { workerTokenPepper: 'test' }, NOW);
  const base = `/api/ram/v1/worker/${w.id}`;
  const req = signed(w.privateKey, `${base}/poll`);
  const authorization = `Bearer ${w.token}`;
  req.headers.authorization = authorization;
  const check = (request, body = FRAME) => worker(request, w.id, body, NOW);
  assert.throws(() => check({ ...req, headers: { authorization } }), UNAUTHORIZED);
  assert.throws(() => check({ ...req, socket: {} }), UNAUTHORIZED);
  assert.throws(() => check({ ...req, url: `${base}/result` }), UNAUTHORIZED);
  assert.throws(() => check(req, DAMAGED), UNAUTHORIZED);
  assert.throws(() => check(signed(w.privateKey, req.url, { ts: String(NOW - 60_001) })), UNAUTHORIZED);
  assert.equal(check(req).id, w.id);
});
