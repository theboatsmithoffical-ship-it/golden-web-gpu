// Single coordinator, synchronous transactions. Only control metadata, lengths
// and digests enter this module. The live relay owns the buffers and sockets.
import { randomUUID } from 'node:crypto';
import { withTx } from '../db.mjs';
import { validateTelemetry } from './commands.mjs';
import { check, confirm, isWrite, statusOf } from './confirmation.mjs';

const FRESH_MS = 25_000;
const RETENTION_MS = 24 * 60 * 60 * 1000;
const MAX_RECEIPTS = 262_144;
const MAX_PROVIDERS = 256;
const MAX_COMMANDS = 64;
const MAX_PER_PRINCIPAL = 128;
const MAX_PER_JOB = 64;

const schema = `
  CREATE TABLE IF NOT EXISTS ram_providers (
    worker_id TEXT PRIMARY KEY, boot_id TEXT NOT NULL, telemetry TEXT NOT NULL,
    last_seen INTEGER NOT NULL, fresh_until INTEGER NOT NULL, active INTEGER NOT NULL,
    last_command TEXT, last_digest TEXT
  );
  CREATE INDEX IF NOT EXISTS ram_fresh ON ram_providers(active, fresh_until);
  CREATE TABLE IF NOT EXISTS ram_retired_boots (
    worker_id TEXT NOT NULL, boot_id TEXT NOT NULL, PRIMARY KEY(worker_id, boot_id)
  );
  CREATE TABLE IF NOT EXISTS ram_allocations (
    allocation_id TEXT PRIMARY KEY, worker_id TEXT NOT NULL, boot_id TEXT NOT NULL,
    principal TEXT NOT NULL, job_id TEXT NOT NULL, lease_version INTEGER NOT NULL,
    bytes INTEGER NOT NULL, status TEXT NOT NULL, created_at INTEGER NOT NULL,
    expires_at INTEGER NOT NULL, operations INTEGER NOT NULL DEFAULT 0,
    written_bytes INTEGER NOT NULL DEFAULT 0, read_bytes INTEGER NOT NULL DEFAULT 0
  );
  CREATE INDEX IF NOT EXISTS ram_expiry ON ram_allocations(status, expires_at);
  CREATE INDEX IF NOT EXISTS ram_worker ON ram_allocations(worker_id, status);
  CREATE TABLE IF NOT EXISTS ram_objects (
    allocation_id TEXT NOT NULL REFERENCES ram_allocations(allocation_id) ON DELETE CASCADE,
    object_id TEXT NOT NULL, generation INTEGER NOT NULL, size_bytes INTEGER NOT NULL,
    object_sha256 TEXT,
    PRIMARY KEY(allocation_id, object_id)
  );
  CREATE TRIGGER IF NOT EXISTS ram_free_objects AFTER UPDATE OF status ON ram_allocations
    WHEN NEW.status != 'active' BEGIN
      DELETE FROM ram_objects WHERE allocation_id = NEW.allocation_id;
    END;
  CREATE TABLE IF NOT EXISTS ram_receipts (
    principal TEXT NOT NULL, job_id TEXT NOT NULL, request_id TEXT NOT NULL,
    digest TEXT NOT NULL, command_id TEXT, worker_id TEXT, pending_bytes INTEGER NOT NULL,
    created_at INTEGER NOT NULL, outcome TEXT, PRIMARY KEY(principal, job_id, request_id)
  );
  CREATE INDEX IF NOT EXISTS ram_receipt_age ON ram_receipts(created_at);
  CREATE UNIQUE INDEX IF NOT EXISTS ram_pending ON ram_receipts(worker_id) WHERE outcome IS NULL;
`;

// A delayed report is not a failed command confirmation. The coordinator can
// keep waiting for the current result without retiring the worker's boot.
export class ReportSequenceError extends Error {
  constructor(code) {
    super(code);
    this.code = code;
    this.status = statusOf(code);
  }
}

function sample(t, now, previous) {
  // Only signed relay reports carry a sequence; raw engine stats do not.
  if (!Number.isSafeInteger(t?.reportSeq) || t.reportSeq <= 0) throw new ReportSequenceError('INVALID');
  if (previous && !(t.reportSeq > previous.reportSeq)) throw new ReportSequenceError('STALE');
  validateTelemetry(t);
  // Extensions are allowed on the wire, but are not part of persisted telemetry.
  const keys = ['capacityBytes', 'reservedBytes', 'usedBytes', 'stagedBytes', 'pressure',
    'totalBytes', 'availableBytes', 'hostUsedBytes', 'contributableBytes', 'swapUsedBytes',
    'platform', 'arch', 'sampledAt', 'pressurePct', 'reportSeq'];
  check(keys.every(key => Object.hasOwn(t, key)));
  if (previous) check(t.sampledAt >= previous.sampledAt, 'STALE');
  check(t.sampledAt > now - FRESH_MS && t.sampledAt <= now + 60_000, 'STALE');
  const stored = Object.fromEntries(keys.map(key => [key, t[key]]));
  if (Object.hasOwn(t, 'hostHeadroomBytes')) {
    stored.hostHeadroomBytes = t.pressure ? 0 : t.hostHeadroomBytes;
  }
  return JSON.stringify(stored);
}

function mutation(op) {
  return op !== 'get' && op !== 'metadata';
}

function byteLimit(name, value = Number.MAX_SAFE_INTEGER) {
  // Keep the original safe-integer ceiling unless the operator lowers it.
  const limit = typeof value === 'string' && /^[1-9]\d*$/.test(value) ? Number(value) : value;
  if (!Number.isSafeInteger(limit) || limit <= 0) {
    throw new Error(`${name} must be a positive safe integer in decimal bytes`);
  }
  return limit;
}

function checkBudget(charges, maxCount, remaining, requested) {
  check(charges.length < maxCount, 'CAPACITY');
  for (const { bytes } of charges) {
    check(bytes <= remaining, 'CAPACITY');
    remaining -= bytes;
  }
  check(requested <= remaining, 'CAPACITY');
}

export function createRamStore(db, { maxRequesterBytes, maxJobBytes } = {}) {
  const requesterLimit = byteLimit('GW_RAM_MAX_REQUESTER_BYTES', maxRequesterBytes);
  const jobLimit = byteLimit('GW_RAM_MAX_JOB_BYTES', maxJobBytes);
  db.exec(schema);
  // Legacy objects have no trusted digest. Startup recovery below retires
  // their volatile leases; only a confirmed publication supplies a digest.
  if (!db.prepare('PRAGMA table_info(ram_objects)').all().some(col => col.name === 'object_sha256')) {
    db.exec('ALTER TABLE ram_objects ADD COLUMN object_sha256 TEXT');
  }
  const provider = db.prepare('SELECT * FROM ram_providers WHERE worker_id=?');
  const lease = db.prepare('SELECT * FROM ram_allocations WHERE allocation_id=?');
  const object = db.prepare('SELECT * FROM ram_objects WHERE allocation_id=? AND object_id=?');
  const receipt = db.prepare('SELECT * FROM ram_receipts WHERE principal=? AND job_id=? AND request_id=?');

  function session(workerId, bootId, now) {
    const row = provider.get(workerId);
    check(row?.active && row.boot_id === bootId && row.fresh_until > now, 'STALE');
    return row;
  }

  function retire(workerId, bootId, code = 'UNAVAILABLE') {
    const change = db.prepare(`UPDATE ram_providers SET active=0
      WHERE worker_id=? AND boot_id=? AND active=1`).run(workerId, bootId);
    check(change.changes, 'STALE');
    db.prepare('INSERT INTO ram_retired_boots VALUES (?,?)').run(workerId, bootId);
    db.prepare(`UPDATE ram_allocations SET status='lost'
      WHERE worker_id=? AND boot_id=? AND status='active'`).run(workerId, bootId);
    db.prepare(`UPDATE ram_receipts SET pending_bytes=0, outcome=? WHERE worker_id=? AND outcome IS NULL`)
      .run(JSON.stringify({ ok: false, code }), workerId);
  }

  function close() {
    withTx(db, () => {
      for (const row of db.prepare('SELECT * FROM ram_providers WHERE active=1').all()) {
        retire(row.worker_id, row.boot_id);
      }
    });
  }
  close(); // Crash recovery: no command or volatile allocation survives startup.

  function sweep(now) {
    return withTx(db, () => {
      db.prepare(`UPDATE ram_allocations SET status='expired' WHERE status='active' AND expires_at<=?`).run(now);
      const lost = db.prepare('SELECT * FROM ram_providers WHERE active=1 AND fresh_until<=?').all(now);
      for (const row of lost) retire(row.worker_id, row.boot_id);
      db.prepare(`DELETE FROM ram_allocations WHERE status!='active' AND expires_at<?`).run(now - RETENTION_MS);
      db.prepare('DELETE FROM ram_receipts WHERE outcome IS NOT NULL AND created_at<?').run(now - RETENTION_MS);
      return lost.map(row => row.worker_id);
    });
  }

  function updateSample(row, telemetry, now) {
    const json = sample(telemetry, now, JSON.parse(row.telemetry));
    db.prepare(`UPDATE ram_providers SET telemetry=?,last_seen=?,fresh_until=? WHERE worker_id=?`)
      .run(json, now, Math.min(now, telemetry.sampledAt) + FRESH_MS, row.worker_id);
  }

  function report(workerId, bootId, telemetry, now, hello = false) {
    return withTx(db, () => {
      const prior = provider.get(workerId);
      if (!hello || prior?.boot_id === bootId) {
        updateSample(session(workerId, bootId, now), telemetry, now);
        return false;
      }
      check(!db.prepare('SELECT 1 FROM ram_retired_boots WHERE worker_id=? AND boot_id=?')
        .get(workerId, bootId), 'STALE');
      const json = sample(telemetry, now);
      if (prior?.active) retire(workerId, prior.boot_id);
      check(db.prepare('SELECT count(*) AS n FROM ram_providers WHERE active=1').get().n < MAX_PROVIDERS, 'CAPACITY');
      db.prepare(`INSERT OR REPLACE INTO ram_providers(worker_id,boot_id,telemetry,last_seen,fresh_until,active)
        VALUES (?,?,?,?,?,1)`).run(workerId, bootId, json, now, Math.min(now, telemetry.sampledAt) + FRESH_MS);
      return true;
    });
  }

  function bye(workerId, bootId) {
    withTx(db, () => retire(workerId, bootId));
  }

  // One pending command exclusively owns a provider. An offer is already net
  // of engine reservations, so cap by the confirmed balance rather than
  // subtracting those same reservations twice from contributableBytes.
  function offer(workerId, t, now) {
    const { used } = db.prepare(`SELECT coalesce(sum(bytes),0) AS used FROM ram_allocations
      WHERE worker_id=? AND status='active' AND expires_at>?`).get(workerId, now);
    return Math.min(t.contributableBytes, t.capacityBytes - used);
  }

  function choose(c, busy, now) {
    const rows = db.prepare(`SELECT * FROM ram_providers WHERE active=1 AND fresh_until>?
      AND (? IS NULL OR worker_id=?) ORDER BY last_seen DESC`).all(now, c.workerId ?? null, c.workerId ?? null);
    let problem = 'UNAVAILABLE';
    for (const row of rows) {
      if (busy.has(row.worker_id)) continue;
      const t = JSON.parse(row.telemetry);
      if (t.pressure) { problem = 'PRESSURE'; continue; }
      if (offer(row.worker_id, t, now) >= c.bytes) return row;
      problem = 'CAPACITY';
    }
    check(false, problem);
  }

  function budget(principal, c, now) {
    const charges = db.prepare(`SELECT job_id,bytes FROM ram_allocations
      WHERE principal=? AND status='active' AND expires_at>?
      UNION ALL SELECT job_id,pending_bytes FROM ram_receipts
      WHERE principal=? AND outcome IS NULL AND pending_bytes>0`).all(principal, now, principal);
    // begin() already resolved retries. Check the remaining bytes before
    // inserting a new pending charge in this same write transaction.
    checkBudget(charges, MAX_PER_PRINCIPAL, requesterLimit, c.bytes);
    checkBudget(charges.filter(row => row.job_id === c.jobId), MAX_PER_JOB, jobLimit, c.bytes);
  }

  function owned(c) {
    const row = lease.get(c.allocationId);
    check(row, 'NOT_FOUND');
    check(row.principal === c.principal && row.job_id === c.jobId, 'FORBIDDEN');
    check(row.boot_id === c.bootId && row.lease_version === c.leaseVersion, 'STALE');
    return row;
  }

  function plan(c, busy, now) {
    if (c.op === 'reserve') {
      budget(c.principal, c, now);
      const row = choose(c, busy, now);
      Object.assign(c, { workerId: row.worker_id, bootId: row.boot_id, allocationId: randomUUID(),
        leaseVersion: 1, expiresAt: now + c.ttlMs });
      return { workerId: c.workerId, reservedBytes: c.bytes, expiresAt: c.expiresAt };
    }
    const a = owned(c);
    if (c.op === 'release' && a.status === 'released') return { outcome: { ok: true, result: { released: true } } };
    check(a.status === 'active' && a.expires_at > now, 'STALE');
    const row = session(a.worker_id, c.bootId, now);
    check(!busy.has(a.worker_id), 'UNAVAILABLE');
    if (c.op === 'renew') {
      c.newExpiresAt = now + c.ttlMs;
      check(c.newExpiresAt > a.expires_at);
    }
    if (isWrite(c.op)) {
      check(!JSON.parse(row.telemetry).pressure, 'PRESSURE');
      check(c.totalBytes <= a.bytes, 'CAPACITY');
    }
    const slot = { workerId: a.worker_id, reservedBytes: a.bytes, expiresAt: a.expires_at };
    if (!c.objectId) return slot;
    const o = object.get(c.allocationId, c.objectId);
    if (c.op === 'create') {
      check(!o, 'CONFLICT');
    } else {
      check(o?.size_bytes, 'NOT_FOUND');
      if (c.op !== 'metadata') check(c.generation === o.generation, 'STALE');
      if (c.op === 'get') check(c.length <= o.size_bytes - c.offset);
      if (c.op === 'patch') check(c.totalBytes <= o.size_bytes - c.offset);
      slot.objectSize = o.size_bytes;
      slot.generation = o.generation;
      slot.objectSha256 = o.object_sha256;
    }
    return slot;
  }

  function begin(principal, header, digest, payloadSize, busy, now) {
    return withTx(db, () => {
      const key = [principal, header.jobId, header.requestId];
      const prior = receipt.get(...key);
      if (prior) {
        check(prior.digest === digest, 'CONFLICT');
        if (prior.outcome) return { outcome: JSON.parse(prior.outcome) };
        return { workerId: prior.worker_id, waiting: prior.command_id };
      }
      check(busy.size < MAX_COMMANDS, 'UNAVAILABLE');
      const command = { ...header, principal, commandId: randomUUID() };
      let slot;
      try { slot = plan(command, busy, now); }
      catch (err) {
        if (!statusOf(err.code)) throw err;
        slot = { outcome: { ok: false, code: err.code } };
      }
      if (mutation(command.op)) {
        // Backpressure rather than silently evicting a still-retryable receipt.
        check(db.prepare('SELECT count(*) AS n FROM ram_receipts').get().n < MAX_RECEIPTS, 'UNAVAILABLE');
        const pending = !slot.outcome && command.op === 'reserve' ? command.bytes : 0;
        db.prepare(`INSERT INTO ram_receipts(principal,job_id,request_id,digest,command_id,worker_id,
          pending_bytes,created_at,outcome) VALUES (?,?,?,?,?,?,?,?,?)`).run(...key, digest, command.commandId,
          slot.workerId ?? null, pending, now, slot.outcome ? JSON.stringify(slot.outcome) : null);
      }
      return { ...slot, command, payloadSize };
    });
  }

  // Recheck safety on *first* delivery if a newer poll arrived after placement.
  function deliverable(slot, now) {
    const c = slot.command;
    const row = session(slot.workerId, c.bootId, now);
    check(slot.expiresAt > now, 'STALE');
    const t = JSON.parse(row.telemetry);
    if (c.op === 'reserve' || isWrite(c.op)) check(!t.pressure, 'PRESSURE');
    if (c.op === 'reserve') check(offer(slot.workerId, t, now) >= c.bytes, 'CAPACITY');
  }

  function record(c, outcome) {
    if (!mutation(c.op)) return;
    const result = db.prepare(`UPDATE ram_receipts SET pending_bytes=0,outcome=?
      WHERE principal=? AND job_id=? AND request_id=? AND command_id=? AND outcome IS NULL`)
      .run(JSON.stringify(outcome), c.principal, c.jobId, c.requestId, c.commandId);
    check(result.changes === 1, 'STALE');
  }

  function apply(slot, result, replySize, now) {
    const { command: c, workerId } = slot;
    if (c.op === 'reserve') {
      db.prepare(`INSERT INTO ram_allocations(allocation_id,worker_id,boot_id,principal,job_id,
        lease_version,bytes,status,created_at,expires_at) VALUES (?,?,?,?,?,1,?,'active',?,?)`)
        .run(c.allocationId, workerId, c.bootId, c.principal, c.jobId, c.bytes, now, c.expiresAt);
    } else if (c.op === 'renew') {
      db.prepare('UPDATE ram_allocations SET lease_version=?,expires_at=? WHERE allocation_id=?')
        .run(result.leaseVersion, result.expiresAt, c.allocationId);
    } else if (c.op === 'release') {
      db.prepare(`UPDATE ram_allocations SET status='released' WHERE allocation_id=?`).run(c.allocationId);
    } else if (result.published) {
      db.prepare(`INSERT OR REPLACE INTO ram_objects(allocation_id,object_id,generation,size_bytes,object_sha256)
        VALUES (?,?,?,?,?)`).run(c.allocationId, c.objectId, result.generation, result.sizeBytes, result.objectSha256);
    } else if (c.op === 'delete') {
      // Zero-length objects are forbidden; retain a tombstone until lease end.
      db.prepare('UPDATE ram_objects SET size_bytes=0,object_sha256=NULL WHERE allocation_id=? AND object_id=?')
        .run(c.allocationId, c.objectId);
    }
    // Fixed-size usage counters per lease, in the same transaction as its receipt.
    db.prepare(`UPDATE ram_allocations SET operations=operations+1,written_bytes=written_bytes+?,
      read_bytes=read_bytes+? WHERE allocation_id=?`).run(slot.payloadSize, replySize, c.allocationId);
  }

  function complete(slot, header, replySize, digest, now, replySha256) {
    return withTx(db, () => {
      const { command: c, workerId } = slot;
      const row = session(workerId, c.bootId, now);
      check(slot.expiresAt > now, 'STALE');
      if (c.op !== 'reserve') {
        const a = owned(c);
        check(a.status === 'active' && a.worker_id === workerId && a.expires_at > now, 'STALE');
      }
      const outcome = confirm(slot, header, replySize, replySha256);
      updateSample(row, header.telemetry, now);
      record(c, outcome);
      if (outcome.ok) apply(slot, outcome.result, replySize, now);
      db.prepare('UPDATE ram_providers SET last_command=?,last_digest=? WHERE worker_id=?')
        .run(c.commandId, digest, workerId);
      return outcome;
    });
  }

  function acknowledged(workerId, bootId, commandId, digest, now) {
    const row = session(workerId, bootId, now);
    return row.last_command === commandId && row.last_digest === digest;
  }

  function cancel(slot, code) {
    withTx(db, () => {
      if (slot.delivered) retire(slot.workerId, slot.command.bootId, code);
      else record(slot.command, { ok: false, code });
    });
  }

  return { report, bye, begin, deliverable, complete, acknowledged, cancel, sweep, close };
}
