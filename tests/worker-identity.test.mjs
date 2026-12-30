import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, sign } from 'node:crypto';
import { openDb } from '../src/db.mjs';
import { registerWorker, authWorker, heartbeat, verifyWorkerRequest, workerSignatureMessage } from '../src/network.mjs';

const CFG = { leaseSeconds: 45, maxAttempts: 3, sweepMs: 1000, workerTokenPepper: 'test', defaultUser: 'alice' };

test('worker identity: registration stores a public key and returns a private key once', () => {
  const db = openDb(':memory:');
  const w = registerWorker(db, { name: 'w', cpuCores: 2, ramMb: 1024, categories: ['compute'] }, CFG);
  assert.ok(w.token);
  assert.match(w.publicKey, /BEGIN PUBLIC KEY/);
  assert.match(w.privateKey, /BEGIN PRIVATE KEY/);
  const row = db.prepare('SELECT public_key FROM workers WHERE id = ?').get(w.id);
  assert.equal(row.public_key, w.publicKey);
});

test('worker identity: signed request verifies and bad or expired signature fails', () => {
  const db = openDb(':memory:');
  const w = registerWorker(db, { name: 'w', cpuCores: 2, ramMb: 1024, categories: ['compute'] }, CFG);
  const now = Date.now();
  const ts = String(now);
  const nonce = 'nonce-1';
  const body = JSON.stringify({ ok: true });
  const msg = workerSignatureMessage('POST', `/api/workers/${w.id}/heartbeat`, ts, nonce, body);
  const sig = sign(null, Buffer.from(msg), w.privateKey).toString('base64');
  const row = verifyWorkerRequest(db, w.id, 'POST', `/api/workers/${w.id}/heartbeat`, ts, nonce, body, sig, 300000, now);
  assert.equal(row.id, w.id);
  assert.throws(() => verifyWorkerRequest(db, w.id, 'POST', '/other', ts, 'nonce-2', body, sig, 300000, now), /Invalid worker signature/);
  assert.throws(() => verifyWorkerRequest(db, w.id, 'POST', `/api/workers/${w.id}/heartbeat`, ts, 'nonce-3', body, sig, 1, now + 10000), /expired/);
});

test('worker identity: replayed signed request is rejected', () => {
  const db = openDb(':memory:');
  const w = registerWorker(db, { name: 'w', cpuCores: 2, ramMb: 1024, categories: ['compute'] }, CFG);
  const now = Date.now();
  const ts = String(now);
  const nonce = 'nonce-replay';
  const body = '{}';
  const msg = workerSignatureMessage('POST', `/api/workers/${w.id}/claim`, ts, nonce, body);
  const sig = sign(null, Buffer.from(msg), w.privateKey).toString('base64');
  const first = verifyWorkerRequest(db, w.id, 'POST', `/api/workers/${w.id}/claim`, ts, nonce, body, sig, 300000, now);
  assert.equal(first.id, w.id);
  assert.throws(
    () => verifyWorkerRequest(db, w.id, 'POST', `/api/workers/${w.id}/claim`, ts, nonce, body, sig, 300000, now),
    /Replayed worker request/
  );
});

test('worker identity: requireSignedWorkers blocks token auth and allows signed auth', () => {
  const db = openDb(':memory:');
  const w = registerWorker(db, { name: 'w', cpuCores: 2, ramMb: 1024, categories: ['compute'] }, CFG);
  const strict = { ...CFG, requireSignedWorkers: true };
  const now = Date.now();
  assert.throws(() => heartbeat(db, w.id, w.token, strict, now), /Signed worker requests are required/);
  const row = db.prepare('SELECT * FROM workers WHERE id = ?').get(w.id);
  assert.equal(heartbeat(db, w.id, '', strict, now, { worker: row }).ok, true);
});

test('worker identity: token auth still works during migration and signed auth bypasses token', () => {
  const db = openDb(':memory:');
  const w = registerWorker(db, { name: 'w', cpuCores: 2, ramMb: 1024, categories: ['compute'] }, CFG);
  const now = Date.now();
  assert.equal(heartbeat(db, w.id, w.token, CFG, now).ok, true);
  const row = db.prepare('SELECT * FROM workers WHERE id = ?').get(w.id);
  assert.equal(heartbeat(db, w.id, '', CFG, now, { worker: row }).ok, true);
  assert.throws(() => authWorker(db, w.id, 'wrong', CFG), /Invalid worker token/);
});
