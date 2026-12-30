// Golden Web Network: worker registry, demand, job submission, scheduling,
// lease handling, verification and settlement.
import { randomUUID, randomBytes, createHash, timingSafeEqual, generateKeyPairSync, verify as verifySignature } from 'node:crypto';
import { withTx } from './db.mjs';
import {
  ensureAccount, balance, postEntry, TREASURY, formatCredits,
  getIdempotencyKey, beginIdempotencyKey, completeIdempotencyKey, reconcileLedger,
} from './ledger.mjs';
import { CATEGORY_BASE, quote, demandFromRatio, HARDWARE_FACTOR, PRIORITY_FACTOR, REWARD_POOL_SHARE, rewardShares } from './pricing.mjs';
import { runOp, resultHash } from './jobs.mjs';
import { logAudit } from './audit.mjs';

export const CATEGORY_OPS = {
  compute: ['sha256_iter', 'mandelbrot'],
  hash: ['sha256_iter'],
  embedding: ['text_stats'],
  inference: null, // handled by the worker's model runtime, not a pure op
};

export const WORKER_CATEGORIES = ['compute', 'hash', 'embedding', 'inference'];
const WORKER_TTL_MS = 30_000;

const hashToken = (token, cfg) => createHash('sha256').update(`${cfg.workerTokenPepper}:${token}`).digest('hex');

function bad(message, code = 'BAD_REQUEST') {
  const err = new Error(message);
  err.code = code;
  return err;
}

// ---------------------------------------------------------------------------
// Workers
// ---------------------------------------------------------------------------

export function registerWorker(db, input, cfg, now = Date.now(), owner = null) {
  const name = String(input?.name || 'worker').slice(0, 60);
  const cpuCores = Math.floor(Number(input?.cpuCores ?? 1));
  if (!(cpuCores >= 1 && cpuCores <= 256)) throw bad('cpuCores must be 1..256');
  const vramMb = Math.floor(Number(input?.vramMb ?? 0));
  if (!(vramMb >= 0 && vramMb <= 1_000_000)) throw bad('vramMb must be 0..1000000');
  const ramMb = Math.floor(Number(input?.ramMb ?? 0));
  if (!(ramMb >= 0)) throw bad('ramMb must be >= 0');
  const maxCpuPct = Math.floor(Number(input?.maxCpuPct ?? 50));
  if (!(maxCpuPct >= 5 && maxCpuPct <= 100)) throw bad('maxCpuPct must be 5..100');
  const maxConcurrent = Math.floor(Number(input?.maxConcurrent ?? 1));
  if (!(maxConcurrent >= 1 && maxConcurrent <= 16)) throw bad('maxConcurrent must be 1..16');
  const categories = [...new Set((input?.categories || ['compute', 'hash']).filter((c) => WORKER_CATEGORIES.includes(c)))];
  if (categories.length === 0) throw bad('At least one supported category is required');
  const gpuModel = input?.gpuModel ? String(input.gpuModel).slice(0, 80) : null;
  const gpus = Array.isArray(input?.gpus) ? input.gpus : null;

  const id = 'w_' + randomBytes(6).toString('hex');
  const token = randomBytes(24).toString('hex');
  const tokenTtlMs = Math.max(0, Number(cfg?.workerTokenTtlSeconds ?? 30 * 24 * 60 * 60) * 1000);
  const tokenExpiresAt = tokenTtlMs > 0 ? now + tokenTtlMs : null;
  // Cryptographic worker identity: an Ed25519 keypair is made once at registration.
  // The public key stays on the server. The private key is returned once to the worker.
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const publicPem = publicKey.export({ type: 'spki', format: 'pem' });
  const privatePem = privateKey.export({ type: 'pkcs8', format: 'pem' });
  ensureAccount(db, `worker:${id}`, 'worker', name);
  db.prepare(
    `INSERT INTO workers(id, name, token_hash, token_expires_at, cpu_cores, gpu_model, vram_mb, ram_mb, categories,
       max_cpu_pct, max_concurrent, bandwidth_kbps, allow_on_battery, status, last_seen, created_at, owner_id, gpus, public_key)
     VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?, 'online', ?, ?, ?, ?, ?)`
  ).run(id, name, hashToken(token, cfg), tokenExpiresAt, cpuCores, gpuModel, vramMb, ramMb, JSON.stringify(categories),
    maxCpuPct, maxConcurrent, Math.max(0, Math.floor(Number(input?.bandwidthKbps ?? 0))),
    input?.allowOnBattery ? 1 : 0, now, now, owner ? String(owner).slice(0, 64) : null,
    gpus ? JSON.stringify(gpus).slice(0, 4000) : null, publicPem);
  logAudit(db, { actor: owner || 'worker', action: 'worker.register', subject: id, detail: { name, categories }, now });
  return { id, token, name, publicKey: publicPem, privateKey: privatePem, tokenExpiresAt };
}

// Canonical string a worker signs for each request.
export function workerSignatureMessage(method, path, timestamp, nonce, body) {
  const bodyHash = createHash('sha256').update(body ?? '').digest('hex');
  return `${String(method || '').toUpperCase()}\n${path}\n${timestamp}\n${nonce}\n${bodyHash}`;
}

// Verify a signed worker request and consume its nonce so it cannot be replayed.
export function verifyWorkerRequest(db, workerId, method, path, timestamp, nonce, body, signature, maxSkewMs = 5 * 60 * 1000, now = Date.now()) {
  if (!workerId || !timestamp || !nonce || !signature) throw bad('Missing worker signature headers', 'UNAUTHORIZED');
  const ts = Number(timestamp);
  if (!Number.isFinite(ts) || Math.abs(now - ts) > maxSkewMs) throw bad('Worker signature is expired or invalid', 'UNAUTHORIZED');
  const row = db.prepare('SELECT * FROM workers WHERE id = ?').get(workerId);
  if (!row) throw bad('Unknown worker', 'UNAUTHORIZED');
  if (!row.public_key) throw bad('Worker has no registered public key', 'UNAUTHORIZED');
  const message = workerSignatureMessage(method, path, timestamp, nonce, body);
  let ok = false;
  try {
    ok = verifySignature(null, Buffer.from(message), row.public_key, Buffer.from(String(signature), 'base64'));
  } catch { ok = false; }
  if (!ok) throw bad('Invalid worker signature', 'UNAUTHORIZED');
  // Only store the nonce after the signature is valid, so bad requests cannot fill the table.
  db.prepare('DELETE FROM worker_nonces WHERE expires_at < ?').run(now);
  const inserted = db.prepare(
    'INSERT OR IGNORE INTO worker_nonces(worker_id, nonce, expires_at, created_at) VALUES (?,?,?,?)'
  ).run(workerId, String(nonce), ts + maxSkewMs, now);
  if (Number(inserted.changes) === 0) throw bad('Replayed worker request', 'UNAUTHORIZED');
  return row;
}

export function authWorker(db, workerId, token, cfg, opts = {}, now = Date.now()) {
  // A verified signed request passes its worker row here.
  if (opts.worker) return opts.worker;
  if (cfg?.requireSignedWorkers) throw bad('Signed worker requests are required', 'UNAUTHORIZED');
  if (!workerId || !token) throw bad('Missing worker credentials', 'UNAUTHORIZED');
  const row = db.prepare('SELECT * FROM workers WHERE id = ?').get(workerId);
  if (!row) throw bad('Unknown worker', 'UNAUTHORIZED');
  const given = Buffer.from(hashToken(token, cfg), 'hex');
  const stored = Buffer.from(row.token_hash, 'hex');
  if (given.length !== stored.length || !timingSafeEqual(given, stored)) {
    throw bad('Invalid worker token', 'UNAUTHORIZED');
  }
  if (row.token_expires_at !== null && row.token_expires_at !== undefined && Number(row.token_expires_at) <= now) {
    throw bad('Worker token expired', 'UNAUTHORIZED');
  }
  return row;
}

// Issue a new token for an authenticated worker. Signed requests can rotate even an expired token.
export function rotateWorkerToken(db, workerId, token, cfg, now = Date.now(), opts = {}) {
  authWorker(db, workerId, token, cfg, opts, now);
  const nextToken = randomBytes(24).toString('hex');
  const ttlMs = Math.max(0, Number(cfg?.workerTokenTtlSeconds ?? 30 * 24 * 60 * 60) * 1000);
  const expiresAt = ttlMs > 0 ? now + ttlMs : null;
  db.prepare('UPDATE workers SET token_hash = ?, token_expires_at = ? WHERE id = ?')
    .run(hashToken(nextToken, cfg), expiresAt, workerId);
  logAudit(db, { actor: `worker:${workerId}`, action: 'worker.token_rotate', subject: workerId, detail: { expiresAt }, now });
  return { token: nextToken, tokenExpiresAt: expiresAt };
}

export function heartbeat(db, workerId, token, cfg, now = Date.now(), opts = {}) {
  authWorker(db, workerId, token, cfg, opts, now);
  db.prepare('UPDATE workers SET last_seen = ? WHERE id = ?').run(now, workerId);
  return { ok: true, serverTime: now };
}

// Worker-driven pause/resume (the emergency stop is local and takes no server round trip).
export function setWorkerStatus(db, workerId, token, cfg, status, now = Date.now(), opts = {}) {
  authWorker(db, workerId, token, cfg, opts, now);
  if (!['online', 'paused', 'stopped'].includes(status)) throw bad('status must be online, paused or stopped');
  db.prepare('UPDATE workers SET status = ?, last_seen = ? WHERE id = ?').run(status, now, workerId);
  return { ok: true, status };
}

export function listWorkers(db, now = Date.now()) {
  const rows = db.prepare('SELECT * FROM workers ORDER BY created_at ASC').all();
  return rows.map((w) => sanitizeWorker(db, w, now));
}

function sanitizeWorker(db, w, now) {
  const active = db.prepare(`SELECT COUNT(*) AS c FROM tasks WHERE worker_id = ? AND status = 'leased'`).get(w.id).c;
  return {
    id: w.id,
    name: w.name,
    ownerId: w.owner_id || null,
    cpuCores: w.cpu_cores,
    gpuModel: w.gpu_model,
    gpus: w.gpus ? JSON.parse(w.gpus) : (w.gpu_model ? [{ vendor: 'unknown', model: w.gpu_model, vramMb: w.vram_mb, backend: 'unknown' }] : []),
    vramMb: w.vram_mb,
    ramMb: w.ram_mb,
    categories: JSON.parse(w.categories),
    maxCpuPct: w.max_cpu_pct,
    maxConcurrent: w.max_concurrent,
    reliability: Number(w.reliability.toFixed(3)),
    unitsDone: w.units_done,
    unitsFailed: w.units_failed,
    status: w.status,
    online: w.status === 'online' && now - w.last_seen <= WORKER_TTL_MS,
    lastSeen: w.last_seen,
    activeTasks: Number(active),
    createdAt: w.created_at,
  };
}

// ---------------------------------------------------------------------------
// Demand and pricing
// ---------------------------------------------------------------------------

export function demandSnapshot(db, now = Date.now()) {
  const workers = db.prepare('SELECT * FROM workers').all();
  let capacityUnits = 0;
  for (const w of workers) {
    if (w.status === 'online' && now - w.last_seen <= WORKER_TTL_MS) capacityUnits += w.max_concurrent;
  }
  const pending = db
    .prepare(`SELECT COUNT(*) AS c FROM tasks t JOIN jobs j ON j.id = t.job_id
              WHERE t.status = 'pending' AND j.status IN ('queued','running')`).get().c;
  return demandFromRatio(Number(pending), capacityUnits);
}

export function quoteJob(db, req, now = Date.now()) {
  const category = req?.category;
  const base = CATEGORY_BASE[category];
  if (!base) throw bad(`Unknown job category: ${category}`);
  const units = req?.units ?? 1;
  if (!Number.isInteger(units) || units < 1 || units > 100) throw bad('units must be an integer 1..100');
  const replicas = base.verifiable === 'exact' ? (req?.replicas ?? base.replicas) : 1;
  const demand = demandSnapshot(db, now);
  const q = quote({
    category,
    units,
    replicas,
    hardware: req?.hardware ?? base.hardware,
    priority: req?.priority ?? 'normal',
    complexity: req?.complexity ?? 1,
    demand,
  });
  return q;
}

function validateSpec(category, spec) {
  if (!spec || typeof spec !== 'object') throw bad('spec is required');
  if (category === 'inference') {
    if (typeof spec.prompt !== 'string' || !spec.prompt.trim()) throw bad('inference spec requires a prompt');
    if (spec.prompt.length > 8000) throw bad('prompt too long (max 8000 chars)');
    return;
  }
  const allowed = CATEGORY_OPS[category] || [];
  if (!allowed.includes(spec.op)) throw bad(`spec.op for ${category} must be one of: ${allowed.join(', ')}`);
}

// ---------------------------------------------------------------------------
// Jobs
// ---------------------------------------------------------------------------

export function submitJob(db, req, cfg, now = Date.now()) {
  const requester = req?.requester;
  if (!requester) throw bad('requester is required');
  const category = req?.category;
  if (!CATEGORY_BASE[category]) throw bad(`Unknown job category: ${category}`);
  validateSpec(category, req?.spec);
  const q = quoteJob(db, req, now);
  const specHash = createHash('sha256').update(JSON.stringify(req.spec)).digest('hex');
  const id = 'job_' + randomBytes(6).toString('hex');
  const escrow = `job:${id}`;
  const priority = req?.priority ?? 'normal';
  if (!(priority in PRIORITY_FACTOR)) throw bad('priority must be normal or high');
  const submitKey = req?.idempotencyKey ? `submit:${requester}:${String(req.idempotencyKey).slice(0, 128)}` : null;

  return withTx(db, () => {
    if (submitKey) {
      const prior = getIdempotencyKey(db, submitKey);
      if (prior?.result) {
        const saved = JSON.parse(prior.result);
        const existing = getJob(db, saved.jobId);
        if (existing) return { ...existing, quote: saved.quote };
      }
      beginIdempotencyKey(db, submitKey, `requester:${requester}`, now);
    }
    ensureAccount(db, requester, 'user');
    ensureAccount(db, escrow, 'escrow', `Escrow for ${id}`);
    if (balance(db, requester) < q.total) {
      throw bad(`Insufficient credits: need ${formatCredits(q.total)}, have ${formatCredits(balance(db, requester))}`, 'INSUFFICIENT_FUNDS');
    }
    postEntry(db, { from: requester, to: escrow, amount: q.total, kind: 'job_escrow', memo: `Escrow for ${id}`, now });
    db.prepare(
      `INSERT INTO jobs(id, requester, category, units, replicas, spec, spec_hash, priority, hardware, status,
         unit_price, cost_per_unit, reward_per_replica, fee_per_unit, quoted_cost, escrow_acct, created_at)
       VALUES (?,?,?,?,?,?,?,?,?,'queued', ?,?,?,?,?,?,?)`
    ).run(id, requester, category, q.units, q.replicas, JSON.stringify(req.spec), specHash, priority, q.hardware,
      q.unitPrice, q.costPerUnit, q.rewardPerReplica, q.feePerUnit, q.total, escrow, now);

    const deadline = now + 24 * 60 * 60 * 1000; // 24h work buffer
    const insertTask = db.prepare(
      `INSERT INTO tasks(id, job_id, unit, replica, tiebreak, category, status, input, input_hash, reward, created_at, deadline)
       VALUES (?,?,?,?,0,?, 'pending', ?, ?, ?, ?, ?)`
    );
    for (let unit = 0; unit < q.units; unit++) {
      for (let replica = 0; replica < q.replicas; replica++) {
        insertTask.run('task_' + randomBytes(6).toString('hex'), id, unit, replica, category, JSON.stringify(req.spec), specHash, q.rewardPerReplica, now, deadline);
      }
    }
    if (submitKey) completeIdempotencyKey(db, submitKey, { jobId: id, quote: q }, now);
    logAudit(db, { actor: requester, action: 'job.submit', subject: id, detail: { category, units: q.units, replicas: q.replicas, idempotencyKey: req?.idempotencyKey || null }, now });
    return { ...getJob(db, id), quote: q };
  });
}

export function getJob(db, jobId) {
  const job = db.prepare('SELECT * FROM jobs WHERE id = ?').get(jobId);
  if (!job) return null;
  const tasks = db.prepare('SELECT * FROM tasks WHERE job_id = ? ORDER BY unit, replica, created_at').all(jobId);
  const verifications = db.prepare('SELECT * FROM verifications WHERE job_id = ? ORDER BY unit').all(jobId);
  return {
    id: job.id,
    requester: job.requester,
    category: job.category,
    units: job.units,
    replicas: job.replicas,
    spec: JSON.parse(job.spec),
    priority: job.priority,
    hardware: job.hardware,
    status: job.status,
    pricing: {
      unitPrice: job.unit_price,
      costPerUnit: job.cost_per_unit,
      rewardPoolPerUnit: job.cost_per_unit - job.fee_per_unit,
      networkAllocationPerUnit: job.fee_per_unit,
      rewardPerReplica: job.reward_per_replica,
      feePerUnit: job.fee_per_unit,
      total: job.quoted_cost,
    },
    escrowAcct: job.escrow_acct,
    createdAt: job.created_at,
    completedAt: job.completed_at,
    error: job.error,
    tasks: tasks.map((t) => ({
      id: t.id, unit: t.unit, replica: t.replica, tiebreak: !!t.tiebreak, status: t.status,
      workerId: t.worker_id, attempts: t.attempts, reward: t.reward,
      resultHash: t.result_hash, result: t.result ? JSON.parse(t.result) : null,
      completedAt: t.completed_at,
    })),
    verifications: verifications.map((v) => ({
      unit: v.unit, outcome: v.outcome, canonicalHash: v.canonical_hash,
      detail: v.detail ? JSON.parse(v.detail) : null, createdAt: v.created_at,
    })),
  };
}

export function listJobs(db, { requester, limit = 50 } = {}) {
  const rows = requester
    ? db.prepare('SELECT * FROM jobs WHERE requester = ? ORDER BY created_at DESC LIMIT ?').all(requester, limit)
    : db.prepare('SELECT * FROM jobs ORDER BY created_at DESC LIMIT ?').all(limit);
  return rows.map((j) => ({
    id: j.id, requester: j.requester, category: j.category, units: j.units, replicas: j.replicas,
    status: j.status, total: j.quoted_cost, priority: j.priority, createdAt: j.created_at,
    completedAt: j.completed_at, error: j.error,
  }));
}

// ---------------------------------------------------------------------------
// Scheduling and leases
// ---------------------------------------------------------------------------

function workerHasCapacity(db, worker, now) {
  if (worker.status !== 'online') return false;
  if (now - worker.last_seen > WORKER_TTL_MS) return false;
  const active = db.prepare(`SELECT COUNT(*) AS c FROM tasks WHERE worker_id = ? AND status = 'leased'`).get(worker.id).c;
  return Number(active) < worker.max_concurrent;
}

function workerFits(worker, job, spec) {
  const cats = JSON.parse(worker.categories);
  if (!cats.includes(job.category)) return false;
  if (worker.cpu_cores < Number(spec?.minCpuCores ?? 1)) return false;
  if (job.hardware === 'gpu' && worker.vram_mb < Number(spec?.minVramMb ?? 1024)) return false;
  if (job.hardware === 'high_mem' && worker.ram_mb < Number(spec?.minRamMb ?? 8192)) return false;
  if (job.category === 'inference' && !worker.gpu_model && spec?.requireGpu) return false;
  return true;
}

// Claim the best available unit for this worker. Returns null when there is no work.
export function claimTask(db, workerId, token, cfg, now = Date.now(), opts = {}) {
  const worker = authWorker(db, workerId, token, cfg, opts, now);
  sweep(db, now, cfg); // expire stale leases and resolve finished units first
  if (!workerHasCapacity(db, worker, now)) return null;

  return withTx(db, () => {
    const fresh = db.prepare('SELECT * FROM workers WHERE id = ?').get(workerId);
    const candidates = db
      .prepare(
        `SELECT t.*, j.spec AS job_spec, j.hardware AS job_hardware, j.priority AS job_priority,
                j.status AS job_status, j.requester AS job_requester
         FROM tasks t JOIN jobs j ON j.id = t.job_id
         WHERE t.status = 'pending' AND j.status IN ('queued','running')
         ORDER BY (j.priority = 'high') DESC, j.created_at ASC, t.created_at ASC`
      )
      .all();
    const active = Number(db.prepare(`SELECT COUNT(*) AS c FROM tasks WHERE worker_id = ? AND status = 'leased'`).get(workerId).c);
    const bindings = checkpointBindings(db);
    let chosen = null;
    let binding;
    for (const t of candidates) {
      const job = { category: t.category, hardware: t.job_hardware };
      if (!workerFits(fresh, job, JSON.parse(t.job_spec))) continue;
      // Redundancy rule: a worker with a live or successful replica of the unit must not take another one.
      // A worker whose task failed a verification check may be used again for a replacement.
      const sameUnit = db.prepare(
        `SELECT 1 FROM tasks WHERE job_id = ? AND unit = ? AND worker_id = ? AND status IN ('leased','completed')`
      ).get(t.job_id, t.unit, workerId);
      if (sameUnit) continue;
      binding = bindings?.get(t.job_id);
      if (binding && (opts.ramCheckpoints !== true || !checkpointWorker(binding, workerId, opts))) continue;
      chosen = t;
      break;
    }
    if (!chosen) return null;

    const { attempts } = db.prepare(
      `UPDATE tasks SET status = 'leased', worker_id = ?, attempts = attempts + 1, lease_expires = ? WHERE id = ? RETURNING attempts`
    ).get(workerId, now + cfg.leaseSeconds * 1000, chosen.id);
    db.prepare(`UPDATE jobs SET status = 'running' WHERE id = ? AND status = 'queued'`).run(chosen.job_id);
    db.prepare('UPDATE workers SET last_seen = ? WHERE id = ?').run(now, workerId);
    return {
      task: {
        id: chosen.id,
        jobId: chosen.job_id,
        unit: chosen.unit,
        replica: chosen.replica,
        tiebreak: !!chosen.tiebreak,
        category: chosen.category,
        attempts,
        ...(binding && { ramCheckpoint: true, attempt: attempts }),
      },
      job: {
        category: chosen.category,
        hardware: chosen.job_hardware,
        priority: chosen.job_priority,
        spec: JSON.parse(chosen.job_spec),
      },
      leaseSeconds: cfg.leaseSeconds,
      activeOnWorker: active + 1,
    };
  });
}

// ---------------------------------------------------------------------------
// Results, failures, verification, settlement
// ---------------------------------------------------------------------------

// The optional binding, not a still-live allocation, opts the job into fenced
// compute. A replacement can recompute even when the provider has lost state.
function checkpointBindings(db) {
  if (!db.prepare(`SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'ram_checkpoint_bindings'`).get()) return null;
  return db.prepare('SELECT worker_id FROM ram_checkpoint_bindings WHERE job_id = ?');
}

function checkpointWorker(binding, workerId, opts) {
  return opts.signedRamTls === true && opts.worker?.id === workerId && workerId !== binding.worker_id;
}

function taskForReport(db, workerId, taskId, now, opts, completion) {
  const task = db.prepare('SELECT * FROM tasks WHERE id = ?').get(taskId);
  if (!task) throw bad('Unknown task', 'NOT_FOUND');
  if (task.worker_id !== workerId) throw bad('Task is not leased to this worker', 'CONFLICT');
  const binding = checkpointBindings(db)?.get(task.job_id);
  if (binding) {
    if (!checkpointWorker(binding, workerId, opts)) throw bad('Signed HTTPS worker required', 'UNAUTHORIZED');
    if (!Number.isSafeInteger(opts.attempt) || opts.attempt !== task.attempts || !(task.lease_expires > now)) {
      throw bad('Task attempt is stale or expired', 'CONFLICT');
    }
    // A fresh signed retry after a lost response may only acknowledge the same result.
    if (task.status === 'completed' && completion?.result !== undefined &&
        (completion.hash === undefined || completion.hash === task.result_hash) &&
        resultHash(completion.result) === task.result_hash) return task;
  }
  if (task.status !== 'leased') throw bad('Task is not leased to this worker', 'CONFLICT');
  return task;
}

// Server-side oracle: for deterministic built-in ops the coordinator recomputes
// the result itself. A worker cannot pass by returning a wrong value.
function verifyDeterministic(category, spec, submitted) {
  if (!submitted || typeof submitted !== 'object') return { ok: false, reason: 'Missing result payload' };
  const expected = runOp(spec);
  if (!submitted.hash || submitted.hash !== expected.hash) {
    const actualHash = submitted.result !== undefined ? resultHash(submitted.result) : null;
    if (actualHash && actualHash === expected.hash) return { ok: true, hash: expected.hash, result: submitted.result };
    return { ok: false, reason: 'Result does not match the coordinator oracle' };
  }
  // Hash claims to be right: check the payload it describes is the expected one.
  const actualHash = submitted.result !== undefined ? resultHash(submitted.result) : null;
  if (actualHash !== expected.hash) return { ok: false, reason: 'Result hash does not match result payload' };
  return { ok: true, hash: expected.hash, result: submitted.result };
}

export function completeTask(db, workerId, token, taskId, payload, cfg, now = Date.now(), opts = {}) {
  authWorker(db, workerId, token, cfg, opts, now);
  return withTx(db, () => {
    const task = taskForReport(db, workerId, taskId, now, opts, payload);
    if (task.status === 'completed') return { accepted: true, hash: task.result_hash };
    // Task integrity: the input must match the hash recorded at submission.
    const computedHash = createHash('sha256').update(task.input).digest('hex');
    if (task.input_hash && computedHash !== task.input_hash) throw bad('Task input integrity check failed', 'CONFLICT');
    const job = db.prepare('SELECT * FROM jobs WHERE id = ?').get(task.job_id);
    if (job?.spec_hash && task.input_hash && task.input_hash !== job.spec_hash) throw bad('Task input does not match job specification', 'CONFLICT');
    const spec = JSON.parse(task.input);

    let accepted;
    if (job.category === 'inference') {
      const text = String(payload?.result?.text ?? '');
      if (!text) throw bad('Inference result has no text');
      accepted = { ok: true, hash: resultHash({ unit: task.unit, text }), result: payload.result };
    } else {
      accepted = verifyDeterministic(job.category, spec, payload);
    }

    if (!accepted.ok) {
      // Invalid result: burn one attempt, count as a failed attempt for this worker.
      db.prepare(`UPDATE tasks SET status = 'failed', error = ?, completed_at = ? WHERE id = ?`).run(accepted.reason, now, taskId);
      penalizeWorker(db, workerId, 0.8);
      evaluateUnit(db, job, task.unit, cfg, now);
      return { accepted: false, reason: accepted.reason };
    }

    db.prepare(
      `UPDATE tasks SET status = 'completed', result = ?, result_hash = ?, completed_at = ? WHERE id = ?`
    ).run(JSON.stringify(accepted.result), accepted.hash, now, taskId);
    evaluateUnit(db, job, task.unit, cfg, now);
    return { accepted: true, hash: accepted.hash };
  });
}

export function failTask(db, workerId, token, taskId, reason, cfg, now = Date.now(), opts = {}) {
  authWorker(db, workerId, token, cfg, opts, now);
  return withTx(db, () => {
    const task = taskForReport(db, workerId, taskId, now, opts);
    db.prepare(`UPDATE tasks SET status = 'failed', error = ?, completed_at = ? WHERE id = ?`)
      .run(String(reason || 'Worker reported failure').slice(0, 300), now, taskId);
    penalizeWorker(db, workerId, 0.9);
    const job = db.prepare('SELECT * FROM jobs WHERE id = ?').get(task.job_id);
    evaluateUnit(db, job, task.unit, cfg, now);
    return { ok: true };
  });
}

function penalizeWorker(db, workerId, factor) {
  db.prepare(
    `UPDATE workers SET reliability = MAX(0.1, reliability * ?), units_failed = units_failed + 1 WHERE id = ?`
  ).run(factor, workerId);
}

function praiseWorker(db, workerId) {
  db.prepare(
    `UPDATE workers SET reliability = MIN(1.0, reliability * 0.95 + 0.05), units_done = units_done + 1 WHERE id = ?`
  ).run(workerId);
}

// Spawn a replacement/tie-break replica for a unit when quorum is missing.
function spawnReplica(db, job, unit, now, tiebreak) {
  const unitHash = db.prepare('SELECT input_hash FROM tasks WHERE job_id = ? AND unit = ? AND input_hash IS NOT NULL LIMIT 1').get(job.id, unit)?.input_hash;
  const inputHash = unitHash || job.spec_hash || createHash('sha256').update(job.spec).digest('hex');
  db.prepare(
    `INSERT INTO tasks(id, job_id, unit, replica, tiebreak, category, status, input, input_hash, reward, created_at)
     SELECT ?, ?, ?, COALESCE(MAX(replica) + 1, 0), ?, ?, 'pending', ?, ?, ?, ?
     FROM tasks WHERE job_id = ?`
  ).run('task_' + randomBytes(6).toString('hex'), job.id, unit, tiebreak ? 1 : 0, job.category, job.spec, inputHash, job.reward_per_replica, now, job.id);
}

// True when at least one online worker can still claim a pending replica of this unit.
// Used before finalizing a verified unit so in-flight/claimable base replicas are not skipped.
function hasEligibleWorker(db, job, unit, now) {
  const spec = JSON.parse(job.spec);
  const workers = db.prepare('SELECT * FROM workers').all();
  for (const w of workers) {
    if (!workerHasCapacity(db, w, now)) continue;
    if (!workerFits(w, job, spec)) continue;
    const sameUnit = db.prepare(
      `SELECT 1 FROM tasks WHERE job_id = ? AND unit = ? AND worker_id = ? AND status IN ('leased','completed')`
    ).get(job.id, unit, w.id);
    if (sameUnit) continue;
    return true;
  }
  return false;
}

// Resolve one unit: compare replicas, pay every verified replica equally from the 85% reward pool,
// pay the 15% network allocation, refund or penalise. Idempotent.
function evaluateUnit(db, job, unit, cfg, now) {
  const already = db.prepare('SELECT 1 FROM verifications WHERE job_id = ? AND unit = ?').get(job.id, unit);
  if (already) return;
  const base = CATEGORY_BASE[job.category];
  const tasks = db.prepare('SELECT * FROM tasks WHERE job_id = ? AND unit = ? ORDER BY replica, created_at').all(job.id, unit);
  const completed = tasks.filter((t) => t.status === 'completed');
  const active = tasks.filter((t) => t.status === 'pending' || t.status === 'leased');
  const failed = tasks.filter((t) => t.status === 'failed');
  const escrow = job.escrow_acct;
  const txId = 'tx_' + randomUUID();

  const settleKey = `settle:${job.id}:${unit}`;
  const settleUnit = (outcome, canonicalHash, winners, detail) => {
    // Effectively-once guard: the verification row and idempotency key are written in the
    // same transaction as the ledger entries. A repeat call returns without paying again.
    if (getIdempotencyKey(db, settleKey)) return;
    beginIdempotencyKey(db, settleKey, `job:${job.id}`, now);
    db.prepare('INSERT OR IGNORE INTO verifications(job_id, unit, outcome, canonical_hash, detail, created_at) VALUES (?,?,?,?,?,?)')
      .run(job.id, unit, outcome, canonicalHash, JSON.stringify(detail), now);
    const leg = (part) => `${settleKey}:${part}`;
    if (outcome === 'verified' || outcome === 'single_verified') {
      // The 85% reward pool is fixed for this unit. Every verified replica receives an equal
      // share; one-micro-credit rounding remainders go to the first verified replicas in task order.
      const rewardPool = job.cost_per_unit - job.fee_per_unit;
      const shares = rewardShares(rewardPool, winners.length);
      winners.forEach((w, i) => {
        const acct = `worker:${w.worker_id}`;
        ensureAccount(db, acct, 'worker');
        if (shares[i] > 0) {
          postEntry(db, { txId, from: escrow, to: acct, amount: shares[i], kind: 'worker_reward', memo: `Unit ${unit} of ${job.id}`, idempotencyKey: leg(`reward:${w.worker_id}`), now });
        }
        praiseWorker(db, w.worker_id);
      });
      if (job.fee_per_unit > 0) {
        postEntry(db, { txId, from: escrow, to: TREASURY, amount: job.fee_per_unit, kind: 'network_fee', memo: `Network allocation ${job.id}#${unit}`, idempotencyKey: leg('fee'), now });
      }
      // Surplus pending/leased replicas are no longer needed after this unit is verified.
      db.prepare(
        `UPDATE tasks SET status = 'cancelled', error = ?, completed_at = ? WHERE job_id = ? AND unit = ? AND status IN ('pending','leased')`
      ).run('Not needed after unit settled', now, job.id, unit);
    } else if (outcome === 'failed' || outcome === 'disputed') {
      postEntry(db, { txId, from: escrow, to: job.requester, amount: job.cost_per_unit, kind: 'job_refund', memo: `Refund ${outcome} unit ${unit} of ${job.id}`, idempotencyKey: leg('refund'), now });
    }
    completeIdempotencyKey(db, settleKey, { outcome, canonicalHash, winners: winners.map((w) => w.worker_id) }, now);
    logAudit(db, { actor: 'system', action: 'settlement.apply', subject: `${job.id}#${unit}`, detail: { outcome, winners: winners.map((w) => w.worker_id) }, now });
    finalizeJob(db, job.id, cfg, now);
  };

  // Non-deterministic categories (inference): one replica, spot-checked by reputation only.
  if (base.verifiable === 'single') {
    if (completed.length === 1) {
      return settleUnit('single_verified', completed[0].result_hash, completed, { replicas: 1, mode: 'single' });
    }
    if (completed.length === 0 && active.length === 0) {
      return settleUnit('failed', null, [], { reason: 'no replica completed', failed: failed.length });
    }
    return;
  }

  const quorum = Math.floor(job.replicas / 2) + 1;
  const counts = new Map();
  for (const t of completed) counts.set(t.result_hash, (counts.get(t.result_hash) || 0) + 1);

  // A hash reached quorum. Before settling, wait for leased base replicas and for pending base
  // replicas that an eligible worker can still claim. This pays every verified base replica
  // fairly instead of stopping at the first quorum. If no worker can claim the remainder, or the
  // pending grace period expires, settle with all completed matching replicas and cancel the rest.
  for (const [hash, count] of counts) {
    if (count >= quorum) {
      const baseTasks = tasks.filter((t) => Number(t.replica) < job.replicas);
      const baseActive = baseTasks.filter((t) => t.status === 'pending' || t.status === 'leased');
      if (baseActive.length > 0) {
        const hasLeased = baseActive.some((t) => t.status === 'leased');
        const pendingOnly = baseActive.every((t) => t.status === 'pending');
        const graceMs = Math.max(60_000, Number(cfg?.leaseSeconds ?? 45) * 1000 * 2);
        const graceExpired = pendingOnly && baseActive.every((t) => now - Number(t.created_at) >= graceMs);
        const canStillBeClaimed = pendingOnly && !graceExpired && hasEligibleWorker(db, job, unit, now);
        if (hasLeased || canStillBeClaimed) return;
      }
      const winners = completed.filter((t) => t.result_hash === hash);
      return settleUnit('verified', hash, winners, { replicas: job.replicas, quorum, agree: count, tiebreak: winners.some((t) => t.tiebreak), verifiedReplicas: winners.length, rewardPool: job.cost_per_unit - job.fee_per_unit, networkAllocation: job.fee_per_unit });
    }
  }

  // No quorum yet. Decide whether the unit can still resolve, or spawn a tiebreak.
  const maxTasks = job.replicas + 2;
  const totalTasks = tasks.length;
  const possible = completed.length + active.length;
  const distinctHashes = counts.size;

  if (possible < quorum) {
    if (totalTasks < maxTasks) {
      return spawnReplica(db, job, unit, now, completed.length > 0 || failed.length > 0);
    }
    if (active.length === 0) {
      return settleUnit('failed', null, [], { reason: 'quorum unreachable', completed: completed.length, failed: failed.length });
    }
    return;
  }

  // All base replicas are terminal but disagree: tiebreak.
  const allBaseTerminal = (completed.length + failed.length) >= job.replicas;
  if (allBaseTerminal && active.length === 0 && distinctHashes >= 2) {
    if (totalTasks < maxTasks) return spawnReplica(db, job, unit, now, true);
    // Tiebreak finished too and still no agreement: majority among all completed.
    const best = [...counts.entries()].sort((a, b) => b[1] - a[1])[0];
    if (best && best[1] >= 2) {
      const winners = completed.filter((t) => t.result_hash === best[0]);
      return settleUnit('verified', best[0], winners, { replicas: job.replicas, quorum: 2, agree: best[1], tiebreak: true });
    }
    for (const t of completed) penalizeWorker(db, t.worker_id, 0.0);
    return settleUnit('disputed', null, [], { reason: 'no majority after tiebreak', hashes: distinctHashes });
  }
}

// Mark the whole job finished when every unit has a verification row.
function finalizeJob(db, jobId, cfg, now) {
  const job = db.prepare('SELECT * FROM jobs WHERE id = ?').get(jobId);
  const verified = db.prepare(
    `SELECT COUNT(*) AS c FROM verifications WHERE job_id = ? AND outcome IN ('verified','single_verified')`
  ).get(jobId).c;
  const resolved = db.prepare('SELECT COUNT(*) AS c FROM verifications WHERE job_id = ?').get(jobId).c;
  if (Number(resolved) < job.units) return;
  let status;
  if (Number(verified) === job.units) status = 'completed';
  else if (Number(verified) === 0) status = 'failed';
  else status = 'partial';
  db.prepare('UPDATE jobs SET status = ?, completed_at = ?, error = ? WHERE id = ?')
    .run(status, now, status === 'completed' ? null : `${job.units - verified} of ${job.units} units not verified`, jobId);
}

// Expire stale leases and resolve units that became decidable.
export function sweep(db, now = Date.now(), cfg = { leaseSeconds: 45, maxAttempts: 3 }) {
  // An interrupted settlement rolls back its transaction and cannot leave posted ledger rows.
  // Drop any leftover pending marker so the unit can be settled again safely.
  db.prepare(`DELETE FROM idempotency_keys WHERE status = 'pending'`).run();
  const expired = db.prepare(`SELECT * FROM tasks WHERE status = 'leased' AND lease_expires IS NOT NULL AND lease_expires < ?`).all(now);
  if (expired.length > 0) {
    withTx(db, () => {
      for (const t of expired) {
        if (t.attempts >= cfg.maxAttempts) {
          db.prepare(`UPDATE tasks SET status = 'failed', error = 'lease expired', completed_at = ? WHERE id = ?`).run(now, t.id);
          penalizeWorker(db, t.worker_id, 0.9);
        } else {
          db.prepare(`UPDATE tasks SET status = 'pending', worker_id = NULL, lease_expires = NULL WHERE id = ?`).run(t.id);
          penalizeWorker(db, t.worker_id, 0.97);
        }
      }
    });
  }
  const jobs = db.prepare(`SELECT * FROM jobs WHERE status IN ('queued','running')`).all();
  for (const job of jobs) {
    for (let unit = 0; unit < job.units; unit++) {
      withTx(db, () => {
        // Re-read job inside the transaction to avoid acting on stale data.
        const fresh = db.prepare('SELECT * FROM jobs WHERE id = ?').get(job.id);
        const done = db.prepare('SELECT 1 FROM verifications WHERE job_id = ? AND unit = ?').get(job.id, unit);
        if (!done) evaluateUnit(db, fresh, unit, cfg, now);
      });
    }
    // A job with pending work and no workers should not stay 'queued' forever;
    // it stays queued until resolved. Jobs can be cancelled from the API.
  }
}

// Reconcile job escrow against ledger and settlement records.
export function reconcileSettlements(db) {
  const ledger = reconcileLedger(db);
  const escrowIssues = [];
  const jobs = db.prepare('SELECT * FROM jobs').all();
  for (const job of jobs) {
    const resolved = Number(db.prepare('SELECT COUNT(*) AS c FROM verifications WHERE job_id = ?').get(job.id).c);
    const expected = job.quoted_cost - resolved * job.cost_per_unit;
    const actual = balance(db, job.escrow_acct);
    if (actual !== expected) {
      escrowIssues.push({ jobId: job.id, expected, actual, resolved, units: job.units });
    }
  }
  const pendingKeys = Number(db.prepare(`SELECT COUNT(*) AS c FROM idempotency_keys WHERE status = 'pending'`).get().c);
  return {
    ok: ledger.ok && escrowIssues.length === 0 && pendingKeys === 0,
    jobsChecked: jobs.length,
    escrowIssues,
    pendingKeys,
    ledger,
  };
}

// Recover after an interrupted settlement: clear pending markers, re-run unit
// resolution and finalize jobs whose units are all resolved.
export function recoverSettlements(db, now = Date.now(), cfg = { leaseSeconds: 45, maxAttempts: 3 }) {
  const pendingCleared = Number(db.prepare(`DELETE FROM idempotency_keys WHERE status = 'pending'`).run().changes);
  sweep(db, now, cfg);
  let finalized = 0;
  const open = db.prepare(`SELECT * FROM jobs WHERE status IN ('queued','running')`).all();
  for (const job of open) {
    const resolved = Number(db.prepare('SELECT COUNT(*) AS c FROM verifications WHERE job_id = ?').get(job.id).c);
    if (resolved >= job.units) {
      withTx(db, () => finalizeJob(db, job.id, cfg, now));
      finalized++;
    }
  }
  return { pendingCleared, finalized, reconciliation: reconcileSettlements(db) };
}

export function cancelJob(db, jobId, requester, now = Date.now()) {
  return withTx(db, () => {
    const job = db.prepare('SELECT * FROM jobs WHERE id = ?').get(jobId);
    if (!job) throw bad('Job not found', 'NOT_FOUND');
    if (job.requester !== requester) throw bad('Only the requester can cancel this job', 'FORBIDDEN');
    if (!['queued', 'running'].includes(job.status)) throw bad('Job is already finished', 'CONFLICT');
    // Refund only units that never got verified; unresolved tasks become failed.
    for (let unit = 0; unit < job.units; unit++) {
      const verified = db.prepare('SELECT 1 FROM verifications WHERE job_id = ? AND unit = ?').get(jobId, unit);
      if (verified) continue;
      const cancelKey = `cancel:${jobId}:${unit}`;
      if (getIdempotencyKey(db, cancelKey)) continue;
      beginIdempotencyKey(db, cancelKey, `job:${jobId}`, now);
      db.prepare(`UPDATE tasks SET status = 'cancelled' WHERE job_id = ? AND unit = ? AND status IN ('pending','leased')`).run(jobId, unit);
      const txId = 'tx_' + randomUUID();
      postEntry(db, { txId, from: job.escrow_acct, to: job.requester, amount: job.cost_per_unit, kind: 'job_refund', memo: `Cancelled unit ${unit} of ${jobId}`, idempotencyKey: `${cancelKey}:refund`, now });
      db.prepare(`INSERT OR IGNORE INTO verifications(job_id, unit, outcome, canonical_hash, detail, created_at) VALUES (?,?, 'cancelled', NULL, ?, ?)`)
        .run(jobId, unit, JSON.stringify({ reason: 'cancelled by requester' }), now);
      completeIdempotencyKey(db, cancelKey, { outcome: 'cancelled' }, now);
    }
    finalizeJobCancelled(db, JobRow(db, jobId), now);
    logAudit(db, { actor: requester, action: 'job.cancel', subject: jobId, detail: null, now });
    return getJob(db, jobId);
  });
}

function JobRow(db, id) { return db.prepare('SELECT * FROM jobs WHERE id = ?').get(id); }

function finalizeJobCancelled(db, job, now) {
  const verified = db.prepare(`SELECT COUNT(*) AS c FROM verifications WHERE job_id = ? AND outcome IN ('verified','single_verified')`).get(job.id).c;
  const status = Number(verified) === job.units ? 'completed' : Number(verified) > 0 ? 'partial' : 'cancelled';
  db.prepare('UPDATE jobs SET status = ?, completed_at = ?, error = ? WHERE id = ?').run(status, now, 'Cancelled by requester', job.id);
}

// Worker owner withdraws earned credits from the worker account to their own account.
export function withdrawWorkerEarnings(db, workerId, requester, { amountMicro = null, idempotencyKey = null } = {}, now = Date.now()) {
  const worker = db.prepare('SELECT * FROM workers WHERE id = ?').get(workerId);
  if (!worker) throw bad('Worker not found', 'NOT_FOUND');
  if (!worker.owner_id || worker.owner_id !== requester) throw bad('Only the worker owner can withdraw', 'FORBIDDEN');
  const acct = `worker:${workerId}`;
  const key = idempotencyKey ? `withdraw:${workerId}:${String(idempotencyKey).slice(0, 128)}` : null;
  return withTx(db, () => {
    if (key) {
      const prior = getIdempotencyKey(db, key);
      if (prior?.result) return JSON.parse(prior.result);
      beginIdempotencyKey(db, key, acct, now);
    }
    const available = balance(db, acct);
    const amount = amountMicro === null || amountMicro === undefined ? available : Math.floor(Number(amountMicro));
    if (!Number.isSafeInteger(amount) || amount <= 0) throw bad('Withdrawal amount must be a positive integer', 'BAD_REQUEST');
    if (amount > available) throw bad('Insufficient worker balance', 'INSUFFICIENT_FUNDS');
    const txId = postEntry(db, {
      from: acct, to: requester, amount, kind: 'worker_payout', memo: `Payout from ${workerId}`,
      idempotencyKey: key ? `${key}:transfer` : null, now,
    });
    const result = { workerId, to: requester, amountMicro: amount, txId, balanceMicro: balance(db, acct) };
    if (key) completeIdempotencyKey(db, key, result, now);
    logAudit(db, { actor: requester, action: 'worker.withdraw', subject: workerId, detail: { amountMicro: amount, txId }, now });
    return result;
  });
}

// Public marketplace snapshot: workers (no private tokens) + pricing + demand.
export function marketplace(db, now = Date.now()) {
  const demand = demandSnapshot(db, now);
  const base = { compute: { baseMicro: CATEGORY_BASE.compute.micro, unit: 'task' }, hash: { baseMicro: CATEGORY_BASE.hash.micro, unit: 'task' }, embedding: { baseMicro: CATEGORY_BASE.embedding.micro, unit: '1k tokens' }, inference: { baseMicro: CATEGORY_BASE.inference.micro, unit: '1k tokens' } };
  const pricing = Object.fromEntries(
    Object.entries(base).map(([cat, b]) => {
      const bcfg = CATEGORY_BASE[cat];
      const q = quote({ category: cat, units: 1, replicas: bcfg.verifiable === 'exact' ? bcfg.replicas : 1, hardware: bcfg.hardware, demand });
      return [cat, { unit: b.unit, unitPrice: q.unitPrice, costPerUnit: q.costPerUnit, providerReward: q.rewardPerReplica, replicas: q.replicas, baseMicro: b.baseMicro }];
    })
  );
  return {
    demand,
    pricing,
    workers: listWorkers(db, now),
    hardwareFactors: HARDWARE_FACTOR,
    providerShare: REWARD_POOL_SHARE,
    acceptedCategories: Object.keys(CATEGORY_BASE),
  };
}
