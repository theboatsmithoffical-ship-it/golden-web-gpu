import { createPublicKey, verify } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { verifyWorkerRequest, workerSignatureMessage } from '../network.mjs';

const MAX_SKEW_MS = 60_000;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const isId = (value) => typeof value === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(value);

function failure(status, code, message = code) {
  return Object.assign(new Error(message), { status, code });
}

function ed25519Spki(pem) {
  if (typeof pem !== 'string' || !pem.trim().startsWith('-----BEGIN PUBLIC KEY-----')) return null;
  try {
    const key = createPublicKey(pem);
    // createPublicKey also accepts private keys and can ignore trailing material.
    if (key.asymmetricKeyType !== 'ed25519' ||
        key.export({ type: 'spki', format: 'pem' }).trim() !== pem.trim().replaceAll('\r\n', '\n')) return null;
    return key;
  } catch { return null; }
}

function loadRequesters(path) {
  const invalid = () => failure(400, 'INVALID', 'Invalid GW_RAM_REQUESTERS configuration');
  if (typeof path !== 'string' || !path.trim()) throw invalid();
  let config;
  try { config = JSON.parse(readFileSync(path, 'utf8')); }
  catch { throw invalid(); }
  if (!config || typeof config !== 'object' || Array.isArray(config)) throw invalid();

  const requesters = new Map();
  for (const [keyId, entry] of Object.entries(config)) {
    if (!isId(keyId) || !isId(entry?.principal) || !Array.isArray(entry.jobIds) ||
        !entry.jobIds.length || !entry.jobIds.every(isId)) throw invalid();
    const publicKey = ed25519Spki(entry.publicKey);
    if (!publicKey) throw invalid();
    requesters.set(keyId, { principal: entry.principal, publicKey, jobIds: new Set(entry.jobIds) });
  }
  if (!requesters.size) throw invalid();
  return requesters;
}

function credentials(req, rawFrame, now) {
  if (req.socket?.encrypted !== true) throw failure(401, 'UNAUTHORIZED');
  if (req.method !== 'POST' || !Buffer.isBuffer(rawFrame)) throw failure(400, 'INVALID');
  const ts = req.headers?.['x-gw-ts'];
  const nonce = req.headers?.['x-gw-nonce'];
  const sig = req.headers?.['x-gw-sig'];
  const time = typeof ts === 'string' ? Number(ts) : NaN;
  if (!Number.isSafeInteger(time) || time < 0 || String(time) !== ts ||
      !Number.isSafeInteger(now) || Math.abs(now - time) > MAX_SKEW_MS ||
      typeof nonce !== 'string' || !UUID.test(nonce) || typeof sig !== 'string' || sig.length !== 88) {
    throw failure(401, 'UNAUTHORIZED');
  }
  // Buffer's base64 decoder alone accepts noncanonical encodings and ignores junk.
  const signature = Buffer.from(sig, 'base64');
  if (signature.length !== 64 || signature.toString('base64') !== sig) throw failure(401, 'UNAUTHORIZED');
  return { ts, nonce, sig, signature };
}

export function createRamAuthorization({ db, env }) {
  const requesters = loadRequesters(env?.GW_RAM_REQUESTERS);
  db.exec(`
    CREATE TABLE IF NOT EXISTS ram_requester_nonces (
      key_id TEXT NOT NULL,
      nonce TEXT NOT NULL COLLATE NOCASE,
      expires_at INTEGER NOT NULL,
      PRIMARY KEY (key_id, nonce)
    );
    CREATE INDEX IF NOT EXISTS idx_ram_requester_nonces_expires ON ram_requester_nonces(expires_at);
  `);
  const prune = db.prepare('DELETE FROM ram_requester_nonces WHERE expires_at < ?');
  const consume = db.prepare(`INSERT INTO ram_requester_nonces(key_id, nonce, expires_at)
    VALUES (?,?,?) ON CONFLICT(key_id, nonce) DO NOTHING`);

  function requester(req, keyId, rawFrame, jobId, now = Date.now()) {
    if (!isId(keyId) || !isId(jobId) || req?.url !== `/api/ram/v1/request/${keyId}`) throw failure(400, 'INVALID');
    const { ts, nonce, signature } = credentials(req, rawFrame, now);
    const entry = requesters.get(keyId);
    if (!entry) throw failure(401, 'UNAUTHORIZED');
    const message = workerSignatureMessage(req.method, req.url, ts, nonce, rawFrame);
    if (!verify(null, Buffer.from(message), entry.publicKey, signature)) throw failure(401, 'UNAUTHORIZED');
    if (!entry.jobIds.has(jobId)) throw failure(403, 'FORBIDDEN');

    // Keep the nonce through the last instant the signed timestamp is valid, even for a fast client clock.
    prune.run(now);
    if (!consume.run(keyId, nonce, Number(ts) + MAX_SKEW_MS).changes) throw failure(401, 'UNAUTHORIZED');
    return entry.principal;
  }

  function worker(req, workerId, rawFrame, now = Date.now()) {
    if (!isId(workerId) || !['hello', 'poll', 'result', 'bye', 'checkpoint'].some(
      (action) => req?.url === `/api/ram/v1/worker/${workerId}/${action}`
    )) throw failure(400, 'INVALID');
    const { ts, nonce, sig } = credentials(req, rawFrame, now);
    let row;
    try {
      row = verifyWorkerRequest(db, workerId, req.method, req.url, ts, nonce, rawFrame, sig, MAX_SKEW_MS, now);
    } catch { throw failure(401, 'UNAUTHORIZED'); }
    if (!ed25519Spki(row.public_key)) throw failure(401, 'UNAUTHORIZED');
    return row;
  }

  return { requester, worker };
}
