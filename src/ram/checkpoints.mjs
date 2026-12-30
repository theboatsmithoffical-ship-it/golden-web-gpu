// An explicit delegation to the current compute attempt, never an object handle
// for that worker. Only the existing RAM relay and provider see the envelope.
import { createHash, randomUUID } from 'node:crypto';
import { withTx } from '../db.mjs';
import { validId } from './commands.mjs';
import { check, fields } from './confirmation.mjs';

const VERSION = 1;
const STATE_BYTES = 32;
const SIZE = 1 + 32 + STATE_BYTES; // format, scope hash, binary iteration state
const MISS = { result: { loaded: false } };
const positive = n => Number.isSafeInteger(n) && n > 0;
const sha256 = value => createHash('sha256').update(value).digest('hex');

// Hash the whole envelope for M4 and SQLite. A raw iteration digest is itself
// resumable state and must never be stored as checkpoint metadata.
function envelope(b, generation, progress, attempt, state) {
  const scope = JSON.stringify(['sha256_iter', b.job_id, b.task_id, b.unit, b.replica, b.category,
    b.input_hash, b.principal, b.ram_job_id, b.worker_id, b.allocation_id, b.boot_id, b.lease_version,
    b.object_id, generation, progress, attempt]);
  return Buffer.concat([Buffer.from([VERSION]), createHash('sha256').update(scope).digest(), state]);
}

export function createRamCheckpoints(db, dispatch) {
  // Keep the opt-in and provider exclusion even after the volatile lease is
  // lost. M4 may independently expire and prune its allocation and objects.
  db.exec(`CREATE TABLE IF NOT EXISTS ram_checkpoint_bindings (
    job_id TEXT PRIMARY KEY, task_id TEXT NOT NULL UNIQUE, unit INTEGER NOT NULL,
    replica INTEGER NOT NULL, category TEXT NOT NULL, input_hash TEXT NOT NULL,
    principal TEXT NOT NULL, ram_job_id TEXT NOT NULL, worker_id TEXT NOT NULL,
    allocation_id TEXT NOT NULL UNIQUE, boot_id TEXT NOT NULL, lease_version INTEGER NOT NULL,
    object_id TEXT NOT NULL, format_version INTEGER NOT NULL, generation INTEGER NOT NULL DEFAULT 0,
    size_bytes INTEGER NOT NULL DEFAULT 0, digest TEXT, progress INTEGER NOT NULL DEFAULT 0,
    source_attempt INTEGER, restored_attempt INTEGER, restored_progress INTEGER
  )`);
  const byTask = db.prepare('SELECT * FROM ram_checkpoint_bindings WHERE task_id=?');
  const byAllocation = db.prepare('SELECT 1 FROM ram_checkpoint_bindings WHERE allocation_id=?');
  const lease = db.prepare(`SELECT a.*, p.active, p.fresh_until, p.telemetry FROM ram_allocations a
    JOIN ram_providers p ON p.worker_id=a.worker_id AND p.boot_id=a.boot_id WHERE a.allocation_id=?`);
  const tasks = db.prepare(`SELECT j.requester, j.units, j.replicas, j.spec, j.spec_hash,
    j.status AS job_status, j.category AS job_category, t.id, t.unit, t.replica, t.tiebreak,
    t.category, t.input, t.input_hash, t.worker_id, t.status, t.attempts, t.lease_expires, t.deadline,
    w.public_key, w.status AS worker_status FROM jobs j JOIN tasks t ON t.job_id=j.id
    LEFT JOIN workers w ON w.id=t.worker_id WHERE j.id=? LIMIT 2`);

  function dedicated(allocationId) {
    return !!byAllocation.get(allocationId);
  }

  function scope(jobId, principal, now) {
    const [t, extra] = tasks.all(jobId);
    check(t && t.requester === principal, 'FORBIDDEN');
    check(!extra && t.units === 1 && t.replicas === 1 && t.unit === 0 && t.replica === 0 &&
      !t.tiebreak && t.category === t.job_category && ['compute', 'hash'].includes(t.category));
    check(t.deadline === null || t.deadline > now, 'STALE');
    check(t.input === t.spec && t.input_hash === t.spec_hash && t.input_hash === sha256(t.input), 'STALE');
    const { op, input = 'golden-web', iterations = 1000 } = JSON.parse(t.input);
    check(op === 'sha256_iter' && typeof input === 'string' && positive(iterations) &&
      iterations >= 2 && iterations <= 5_000_000);
    return { t, iterations };
  }

  function live(a, now) {
    return a?.status === 'active' && a.expires_at > now && a.active === 1 && a.fresh_until > now &&
      JSON.parse(a.telemetry).pressure === false;
  }

  function bind(principal, h, bytes, requestDigest) {
    fields(h, 'op', 'jobId', 'requestId', 'computeJobId', 'allocationId', 'bootId', 'leaseVersion');
    const { jobId, requestId, computeJobId, allocationId, bootId, leaseVersion } = h;
    check(h.op === 'bindCheckpoint' && !bytes.length && positive(leaseVersion) &&
      [jobId, requestId, computeJobId, allocationId, bootId].every(validId));
    return withTx(db, () => {
      const now = Date.now();
      const { t } = scope(computeJobId, principal, now);
      const key = [principal, jobId, requestId];
      const prior = db.prepare(`SELECT digest FROM ram_receipts
        WHERE principal=? AND job_id=? AND request_id=?`).get(...key);
      check(!prior || prior.digest === requestDigest, 'CONFLICT');
      const existing = db.prepare('SELECT * FROM ram_checkpoint_bindings WHERE job_id=?').get(computeJobId);
      const result = { bound: true, computeJobId };
      if (existing) {
        check(existing.principal === principal && existing.ram_job_id === jobId && existing.task_id === t.id &&
          existing.input_hash === t.input_hash && existing.allocation_id === allocationId &&
          existing.boot_id === bootId && existing.lease_version === leaseVersion, 'CONFLICT');
        if (prior) return result; // Replay the receipt; never reset progress or rebind.
      }
      const a = lease.get(allocationId);
      check(a && a.principal === principal && a.job_id === jobId, 'FORBIDDEN');
      check(live(a, now) && a.boot_id === bootId && a.lease_version === leaseVersion, 'STALE');
      check(a.bytes >= 256, 'CAPACITY');
      if (!existing) {
        check(t.job_status === 'queued' && t.status === 'pending' && t.attempts === 0 &&
          t.worker_id === null && t.lease_expires === null, 'CONFLICT');
        // Reject even staged writes (no ram_objects row yet) and commands
        // admitted before binding that could still publish after this commit.
        check(!dedicated(allocationId) && a.written_bytes === 0 &&
          !db.prepare('SELECT 1 FROM ram_objects WHERE allocation_id=?').get(allocationId), 'CONFLICT');
        check(!db.prepare('SELECT 1 FROM ram_receipts WHERE worker_id=? AND outcome IS NULL')
          .get(a.worker_id), 'UNAVAILABLE');
        db.prepare(`INSERT INTO ram_checkpoint_bindings(job_id,task_id,unit,replica,category,input_hash,
          principal,ram_job_id,worker_id,allocation_id,boot_id,lease_version,object_id,format_version)
          VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(computeJobId, t.id, t.unit, t.replica, t.category,
          t.input_hash, principal, jobId, a.worker_id, allocationId, bootId, leaseVersion, randomUUID(), VERSION);
      }
      // Share M4's bounded mutation receipt namespace, including request-ID conflicts.
      check(db.prepare('SELECT count(*) AS n FROM ram_receipts').get().n < 262_144, 'UNAVAILABLE');
      db.prepare(`INSERT INTO ram_receipts(principal,job_id,request_id,digest,pending_bytes,created_at,outcome)
        VALUES (?,?,?,?,0,?,?)`).run(...key, requestDigest, now, JSON.stringify({ ok: true, result }));
      return result;
    });
  }

  function authorize(worker, h) {
    const now = Date.now();
    const b = byTask.get(h.taskId);
    check(b && worker.id !== b.worker_id, 'FORBIDDEN');
    const { t, iterations } = scope(b.job_id, b.principal, now);
    check(t.id === h.taskId && t.unit === b.unit && t.replica === b.replica &&
      t.category === b.category && t.input_hash === b.input_hash, 'STALE');
    check(t.job_status === 'running' && t.status === 'leased' && t.attempts === h.attempt &&
      t.lease_expires > now, 'STALE');
    check(t.worker_id === worker.id && t.worker_status === 'online' &&
      t.public_key === worker.public_key, 'FORBIDDEN');
    return { b, iterations };
  }

  function available(b) {
    const a = lease.get(b.allocation_id);
    return live(a, Date.now()) && a.bytes >= 256 && a.principal === b.principal &&
      a.job_id === b.ram_job_id && a.worker_id === b.worker_id && a.boot_id === b.boot_id &&
      a.lease_version === b.lease_version && b.format_version === VERSION;
  }

  async function worker(identity, h, bytes) {
    const save = h.op === 'checkpointSave';
    fields(h, 'op', 'taskId', 'attempt', ...(save ? ['progress'] : []));
    check((save || h.op === 'checkpointLoad') && validId(h.taskId) && positive(h.attempt));
    check(save ? positive(h.progress) && bytes.length === STATE_BYTES : !bytes.length);
    const { b, iterations } = authorize(identity, h);
    if (save) {
      check(h.progress < iterations);
      check(h.progress > b.progress && b.source_attempt <= h.attempt && available(b), 'STALE');
    } else if (!positive(b.generation) || !positive(b.source_attempt) || b.source_attempt >= h.attempt ||
        !positive(b.progress) || b.progress >= iterations || !b.digest || b.size_bytes !== SIZE || !available(b)) {
      return MISS;
    }

    const generation = b.generation + (save ? 1 : 0);
    const data = save ? envelope(b, generation, h.progress, h.attempt, bytes) : Buffer.alloc(0);
    const digest = save ? sha256(data) : b.digest;
    const command = {
      requestId: randomUUID(), jobId: b.ram_job_id, allocationId: b.allocation_id, bootId: b.boot_id,
      leaseVersion: b.lease_version, objectId: b.object_id, generation: b.generation, offset: 0,
      ...save ? { op: b.generation ? 'put' : 'create', uploadId: randomUUID(), chunkOffset: 0,
        totalBytes: SIZE, chunkSha256: digest, uploadSha256: digest } : { op: 'get', length: SIZE },
    };

    // The relay may wait for a poll or redeliver. Check at delivery and again
    // after the ACK, including on errors: a superseded attempt never gets a reply
    // containing state and can never advance the confirmed generation.
    function current() {
      const { b: fresh } = authorize(identity, h);
      return Object.keys(b).every(k => b[k] === fresh[k]) && available(b);
    }
    let reply;
    try { reply = await dispatch(b.principal, command, data, () => check(current(), 'STALE')); }
    catch (err) { reply = { ok: false, code: err.code }; }

    return withTx(db, () => {
      const valid = current();
      const { result: r, bytes: body } = reply;
      const pinned = valid && reply.ok && r?.objectId === b.object_id && r.generation === generation &&
        r.sizeBytes === SIZE && r.objectSha256 === digest;
      if (save) {
        check(valid, 'STALE');
        check(reply.ok, reply.code || 'UNAVAILABLE');
        check(pinned && r.published === true && body?.length === 0, 'UNAVAILABLE');
        db.prepare(`UPDATE ram_checkpoint_bindings SET generation=?,size_bytes=?,digest=?,progress=?,
          source_attempt=? WHERE job_id=?`).run(generation, SIZE, digest, h.progress, h.attempt, b.job_id);
        return { result: { saved: true, progress: h.progress } };
      }
      if (!pinned || r.offset !== 0 || r.length !== SIZE || r.chunkSha256 !== digest ||
          body?.length !== SIZE || sha256(body) !== digest) return MISS;
      const state = body.subarray(-STATE_BYTES);
      if (!body.equals(envelope(b, generation, b.progress, b.source_attempt, state))) return MISS;
      db.prepare(`UPDATE ram_checkpoint_bindings SET restored_attempt=?,restored_progress=? WHERE job_id=?`)
        .run(h.attempt, b.progress, b.job_id);
      return { result: { loaded: true, progress: b.progress }, bytes: state };
    });
  }

  return { bind, worker, dedicated };
}
