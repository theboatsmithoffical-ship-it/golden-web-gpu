// Live provider and consumer analytics derived from the ledger, jobs, workers and tasks.
import { balance } from './ledger.mjs';
import { listWorkers } from './network.mjs';

const WINDOW_MINUTES = 60;
const BUCKET_COUNT = 12;
const SAMPLE_MIN_INTERVAL_MS = 1_000;
const SAMPLE_RETENTION_MS = 24 * 60 * 60 * 1000;

function makeBuckets(now, minutes, count) {
  const bucketMs = Math.max(1, Math.floor((minutes * 60_000) / count));
  const start = now + 1 - bucketMs * count;
  return {
    start,
    bucketMs,
    buckets: Array.from({ length: count }, (_, i) => ({
      t: start + i * bucketMs,
      end: start + (i + 1) * bucketMs,
    })),
  };
}

function indexFor(ts, start, bucketMs, count) {
  const i = Math.floor((Number(ts) - start) / bucketMs);
  if (i < 0) return 0;
  if (i >= count) return count - 1;
  return i;
}

function currentUtilization(workers) {
  const online = workers.filter((w) => w.online);
  const capacitySlots = online.reduce((n, w) => n + Number(w.maxConcurrent || 0), 0);
  const activeTasks = online.reduce((n, w) => n + Number(w.activeTasks || 0), 0);
  const utilizationPct = capacitySlots > 0 ? Math.min(100, (activeTasks / capacitySlots) * 100) : 0;
  return { activeTasks, capacitySlots, utilizationPct };
}

function recordUtilizationSample(db, snapshot, now) {
  const last = db.prepare('SELECT created_at FROM metric_samples ORDER BY id DESC LIMIT 1').get();
  const lastAt = last ? Number(last.created_at) : null;
  if (lastAt === null || now < lastAt || now - lastAt >= SAMPLE_MIN_INTERVAL_MS) {
    db.prepare(
      'INSERT INTO metric_samples(created_at, active_tasks, capacity_slots, utilization_pct) VALUES (?,?,?,?)'
    ).run(now, snapshot.activeTasks, snapshot.capacitySlots, snapshot.utilizationPct);
  }
  const cutoff = now - SAMPLE_RETENTION_MS;
  if (lastAt === null || now >= lastAt) {
    db.prepare('DELETE FROM metric_samples WHERE created_at < ?').run(cutoff);
  }
}

function providerAnalytics(db, user, now, start, bucketMs, buckets) {
  const allWorkers = listWorkers(db, now);
  const hasOwners = allWorkers.some((w) => w.ownerId != null);
  const workers = (user && hasOwners)
    ? allWorkers.filter((w) => w.ownerId === user)
    : allWorkers;
  const earnedRows = db.prepare(
    `SELECT to_acct, SUM(amount) AS earned, COUNT(*) AS paid
     FROM ledger_entries WHERE kind = 'worker_reward' GROUP BY to_acct`
  ).all();
  const earnedByWorker = new Map();
  for (const row of earnedRows) {
    const id = String(row.to_acct).replace(/^worker:/, '');
    earnedByWorker.set(id, { earnedMicro: Number(row.earned), paidReplicas: Number(row.paid) });
  }
  const completedRows = db.prepare(
    `SELECT worker_id, COUNT(*) AS c FROM tasks
     WHERE status = 'completed' AND worker_id IS NOT NULL GROUP BY worker_id`
  ).all();
  const completedByWorker = new Map(completedRows.map((r) => [r.worker_id, Number(r.c)]));

  const rows = workers.map((w) => {
    const earn = earnedByWorker.get(w.id) || { earnedMicro: 0, paidReplicas: 0 };
    const utilizationPct = w.online && w.maxConcurrent > 0
      ? Math.min(100, (Number(w.activeTasks) / Number(w.maxConcurrent)) * 100)
      : 0;
    return {
      id: w.id,
      name: w.name,
      online: w.online,
      status: w.status,
      reliability: w.reliability,
      cpuCores: w.cpuCores,
      gpuModel: w.gpuModel,
      maxConcurrent: w.maxConcurrent,
      activeTasks: w.activeTasks,
      utilizationPct,
      earnedMicro: earn.earnedMicro,
      earnedCredits: Number((earn.earnedMicro / 1_000_000).toFixed(6)),
      paidReplicas: earn.paidReplicas,
      completedTasks: completedByWorker.get(w.id) || 0,
    };
  }).sort((a, b) => b.earnedMicro - a.earnedMicro || a.name.localeCompare(b.name));

  const snapshot = currentUtilization(workers);
  recordUtilizationSample(db, snapshot, now);

  const series = buckets.map((b) => ({
    t: b.t,
    end: b.end,
    earningsMicro: 0,
    paidReplicas: 0,
    utilizationPct: null,
    samples: 0,
  }));

  const rewardRows = db.prepare(
    `SELECT created_at, amount FROM ledger_entries
     WHERE kind = 'worker_reward' AND created_at >= ? AND created_at <= ?`
  ).all(start, now);
  for (const row of rewardRows) {
    const idx = indexFor(row.created_at, start, bucketMs, BUCKET_COUNT);
    series[idx].earningsMicro += Number(row.amount);
    series[idx].paidReplicas += 1;
  }

  const sampleRows = db.prepare(
    `SELECT created_at, utilization_pct FROM metric_samples
     WHERE created_at >= ? AND created_at <= ? ORDER BY created_at ASC`
  ).all(start, now);
  const sums = new Array(BUCKET_COUNT).fill(0);
  const counts = new Array(BUCKET_COUNT).fill(0);
  for (const row of sampleRows) {
    const idx = indexFor(row.created_at, start, bucketMs, BUCKET_COUNT);
    sums[idx] += Number(row.utilization_pct);
    counts[idx] += 1;
    series[idx].samples += 1;
  }
  for (let i = 0; i < BUCKET_COUNT; i++) {
    if (counts[i] > 0) series[i].utilizationPct = sums[i] / counts[i];
  }

  return {
    totals: {
      earnedMicro: rows.reduce((n, w) => n + w.earnedMicro, 0),
      paidReplicas: rows.reduce((n, w) => n + w.paidReplicas, 0),
      windowEarnedMicro: series.reduce((n, b) => n + b.earningsMicro, 0),
      workersTotal: workers.length,
      workersOnline: workers.filter((w) => w.online).length,
      activeTasks: snapshot.activeTasks,
      capacitySlots: snapshot.capacitySlots,
      utilizationPct: snapshot.utilizationPct,
      sampledAt: now,
    },
    workers: rows,
    series,
  };
}

function consumerAnalytics(db, user, now, start, bucketMs, buckets) {
  const spentRow = db.prepare(
    `SELECT COALESCE(SUM(amount), 0) AS v FROM ledger_entries
     WHERE from_acct = ? AND kind = 'job_escrow'`
  ).get(user);
  const refundedRow = db.prepare(
    `SELECT COALESCE(SUM(amount), 0) AS v FROM ledger_entries
     WHERE to_acct = ? AND kind = 'job_refund'`
  ).get(user);
  const jobsSummary = db.prepare(
    `SELECT COUNT(*) AS c, COALESCE(SUM(quoted_cost), 0) AS q FROM jobs WHERE requester = ?`
  ).get(user);
  const jobRows = db.prepare(
    `SELECT status, COUNT(*) AS c FROM jobs WHERE requester = ? GROUP BY status`
  ).all(user);
  const statuses = Object.fromEntries(jobRows.map((r) => [r.status, Number(r.c)]));
  const jobsSubmitted = Number(jobsSummary.c);
  const quotedTotal = Number(jobsSummary.q);

  const series = buckets.map((b) => ({
    t: b.t,
    end: b.end,
    jobs: 0,
    quotedMicro: 0,
    costPerJobMicro: null,
  }));
  const recentJobs = db.prepare(
    `SELECT created_at, quoted_cost FROM jobs
     WHERE requester = ? AND created_at >= ? AND created_at <= ?`
  ).all(user, start, now);
  for (const job of recentJobs) {
    const idx = indexFor(job.created_at, start, bucketMs, BUCKET_COUNT);
    series[idx].jobs += 1;
    series[idx].quotedMicro += Number(job.quoted_cost);
  }
  for (const b of series) {
    b.costPerJobMicro = b.jobs > 0 ? Math.round(b.quotedMicro / b.jobs) : null;
  }

  const spentMicro = Number(spentRow.v);
  const refundedMicro = Number(refundedRow.v);
  return {
    totals: {
      balanceMicro: balance(db, user),
      spentMicro,
      refundedMicro,
      netSpentMicro: spentMicro - refundedMicro,
      jobsSubmitted,
      jobsCompleted: statuses.completed || 0,
      jobsPartial: statuses.partial || 0,
      jobsFailed: statuses.failed || 0,
      jobsActive: (statuses.queued || 0) + (statuses.running || 0),
      avgCostPerJobMicro: jobsSubmitted > 0 ? Math.round(quotedTotal / jobsSubmitted) : null,
      windowQuotedMicro: series.reduce((n, b) => n + b.quotedMicro, 0),
      windowJobs: series.reduce((n, b) => n + b.jobs, 0),
    },
    series,
  };
}

export function buildAnalytics(db, user, { now = Date.now(), windowMinutes = WINDOW_MINUTES, bucketCount = BUCKET_COUNT } = {}) {
  const minutes = Math.max(5, Math.min(7 * 24 * 60, Number(windowMinutes) || WINDOW_MINUTES));
  const count = Math.max(2, Math.min(48, Number(bucketCount) || BUCKET_COUNT));
  const { start, bucketMs, buckets } = makeBuckets(now, minutes, count);
  const provider = providerAnalytics(db, user, now, start, bucketMs, buckets);
  const consumer = consumerAnalytics(db, user, now, start, bucketMs, buckets);
  return {
    generatedAt: now,
    windowMinutes: minutes,
    bucketCount: count,
    bucketMs,
    provider,
    consumer,
  };
}
