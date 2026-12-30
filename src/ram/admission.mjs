// Shared compute and object admission. Call the DB helpers in the transaction
// that leases a task or inserts its competing pending RAM reservation.
import { validateTelemetry, validId } from './commands.mjs';

const MIB = 1024 ** 2;
const MAX = Number.MAX_SAFE_INTEGER;
const positive = n => Number.isSafeInteger(n) && n > 0;

export function mibBytes(n) {
  return Number.isSafeInteger(n) && n >= 0 && n <= Math.floor(MAX / MIB) ? n * MIB : NaN;
}

function minimum(bytes, mb, fallback) {
  if (bytes !== undefined) return mb === undefined && positive(bytes) ? bytes : NaN;
  if (mb !== undefined) return positive(mb) ? mibBytes(mb) : NaN;
  return fallback;
}

// Accept both the flat scheduler task and the network's { hardware, spec }.
// A job spec cannot grant remote object access. Optional checkpoints use a
// separate authorized binding and contribute zero bytes to either budget.
export function taskResources(task, runnerBytes = 0) {
  const spec = task.spec ?? task;
  const cores = spec.minCpuCores === undefined ? 1 : spec.minCpuCores;
  if (!positive(cores) || cores > 256 || spec.remoteObjectBytes !== undefined ||
      (spec.requireGpu !== undefined && typeof spec.requireGpu !== 'boolean')) return null;
  const gpu = task.hardware === 'gpu' || task.hardware === 'cpu+gpu' || spec.requireGpu;
  const local = minimum(spec.minRamBytes, spec.minRamMb, task.hardware === 'high_mem' ? 8192 * MIB : 0);
  const vram = minimum(spec.minVramBytes, spec.minVramMb, gpu ? 1024 * MIB : 0);
  if (!Number.isSafeInteger(local) || !Number.isSafeInteger(vram) || vram > 1_000_000 * MIB) return null;
  return { cores, localBytes: Math.max(local, runnerBytes), vramBytes: vram };
}

// The task lease itself is the charge. A requeue, cancellation or terminal
// transition releases it once; an unswept lease still conservatively counts.
export function computeCommitments(db, workerId, runnerBytes) {
  const tasks = db.prepare(`SELECT t.input, j.hardware FROM tasks t JOIN jobs j ON j.id=t.job_id
    WHERE t.worker_id=? AND t.status='leased'`).all(workerId);
  let localBytes = 0, vramBytes = 0;
  for (const { hardware, input } of tasks) {
    const demand = taskResources({ hardware, spec: JSON.parse(input) }, runnerBytes);
    if (!demand || demand.localBytes > MAX - localBytes || demand.vramBytes > MAX - vramBytes) {
      return { activeTasks: tasks.length, localBytes: MAX, vramBytes: MAX };
    }
    localBytes += demand.localBytes;
    vramBytes += demand.vramBytes;
  }
  return { activeTasks: tasks.length, localBytes, vramBytes };
}

function liveBytes(db, row, now) {
  return db.prepare(`SELECT coalesce(sum(bytes),0) AS n FROM ram_allocations
    WHERE worker_id=? AND boot_id=? AND status='active' AND expires_at>?`)
    .get(row.worker_id, row.boot_id, now).n;
}

// The engine has already taken out its OS/owner floor, pressure margin, IPC
// overhead and unbacked promises. Used and staged bytes already reduce physical
// availability. Charge only the part of the coordinator's promises not visible
// in that sample, including a reserve that has not yet reached the provider.
function hostBudget(t, promises, hardwareBytes, committed) {
  if (t.pressure || !positive(t.hostHeadroomBytes) || t.hostHeadroomBytes > t.availableBytes ||
      t.availableBytes > t.totalBytes || !Number.isSafeInteger(promises) || promises < 0 ||
      !positive(hardwareBytes) || (t.maxRamBytes !== undefined && !positive(t.maxRamBytes))) return 0;
  const reserved = Math.max(promises, t.reservedBytes);
  const unbacked = reserved - t.usedBytes - t.stagedBytes;
  const available = Math.min(t.hostHeadroomBytes - (reserved - t.reservedBytes),
    t.availableBytes - unbacked, Math.min(hardwareBytes, t.maxRamBytes ?? t.totalBytes) - reserved);
  return Math.max(0, available - committed);
}

// On a mixed host even a task with no declared minimum must leave room for
// the sandbox to grow to its configured limit (worker default: 512 MiB).
function runnerFloor(t) {
  if (t.runnerBytes === undefined) return 512 * MIB;
  return positive(t.runnerBytes) ? Math.max(64 * MIB, t.runnerBytes) : MAX;
}

// One exclusive command owns the provider during dispatch. Do not count its
// own pending receipt against it when checking the offer again on delivery.
export function objectOffer(db, row, t, now) {
  const live = liveBytes(db, row, now);
  const cap = t.maxRamBytes === undefined ? t.capacityBytes : Math.min(t.capacityBytes, t.maxRamBytes);
  const offer = Math.min(t.contributableBytes, cap - Math.max(live, t.reservedBytes));
  const held = computeCommitments(db, row.worker_id, runnerFloor(t));
  // With no compute charge the engine's sharing offer remains authoritative,
  // including for RAM-only providers without a compute budget.
  if (!held.activeTasks) return offer;
  const worker = db.prepare('SELECT ram_mb FROM workers WHERE id=?').get(row.worker_id);
  return Math.min(offer, hostBudget(t, live, mibBytes(worker?.ram_mb), held.localBytes));
}

// A private scheduling snapshot, never a public inventory or job-supplied
// profile. With RAM disabled, even a migrated DB must ignore old provider rows.
export function workerProfile(db, worker, cfg, now = Date.now()) {
  if (!worker) return null;
  let row, t;
  if (cfg?.env?.GW_RAM_ENABLED === '1' &&
      db.prepare(`SELECT 1 FROM sqlite_schema WHERE type='table' AND name='ram_providers'`).get()) {
    row = db.prepare('SELECT * FROM ram_providers WHERE worker_id=?').get(worker.id);
  }
  if (row) {
    // Never downgrade a stale or retired mixed boot to a compute-only worker.
    if (!row.active || !validId(row.boot_id) || row.last_seen > now || row.fresh_until <= now) return null;
    try { t = validateTelemetry(JSON.parse(row.telemetry)); } catch { return null; }
    if (t.pressure || !positive(t.hostHeadroomBytes)) return null;
  }
  const runnerBytes = t ? runnerFloor(t) : 0;
  const held = computeCommitments(db, worker.id, runnerBytes);
  const hardware = mibBytes(worker.ram_mb);
  let localBytes = hardware - held.localBytes;
  if (t) {
    const pending = db.prepare(`SELECT pending_bytes FROM ram_receipts WHERE worker_id=? AND outcome IS NULL`)
      .get(worker.id)?.pending_bytes ?? 0;
    localBytes = hostBudget(t, liveBytes(db, row, now) + pending, hardware, held.localBytes);
  }
  // Older registrations could truncate the device JSON at 4,000 characters.
  // Keep the recorded primary device rather than stopping all quorum checks.
  let gpus;
  try { gpus = JSON.parse(worker.gpus); } catch { gpus = null; }
  return {
    status: worker.status, lastSeen: worker.last_seen, freshUntil: row?.fresh_until,
    categories: JSON.parse(worker.categories), cpuCores: worker.cpu_cores,
    gpus: Array.isArray(gpus) ? gpus : [], vramMb: worker.vram_mb,
    localBytes, runnerBytes, vramCommittedBytes: held.vramBytes,
    activeTasks: held.activeTasks, maxConcurrent: worker.max_concurrent,
    capacity: 1 - held.activeTasks / worker.max_concurrent,
  };
}
