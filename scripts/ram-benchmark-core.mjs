import { hash, randomUUID } from 'node:crypto';
import { parseArgs } from 'node:util';
import { check, integer, payload } from './ram-client-config.mjs';

const MiB = 1024 ** 2;
const now = () => performance.now();

export function benchmarkOptions(args) {
  const { values } = parseArgs({ args, options: {
    help: { type: 'boolean', short: 'h' }, topology: { type: 'string' }, network: { type: 'string' },
    warmups: { type: 'string', default: '3' }, runs: { type: 'string', default: '30' },
    sizes: { type: 'string', default: '65536,1048576,8388608' }, concurrency: { type: 'string', default: '1' },
    'timeout-ms': { type: 'string', default: '600000' },
  } });
  if (values.help) return { help: true };
  const { topology, network = topology === 'loopback' ? 'loopback' : '' } = values;
  check(['loopback', 'remote'].includes(topology), 'Specify --topology loopback or --topology remote');
  check(/^[A-Za-z0-9][A-Za-z0-9_. -]{0,63}$/.test(network), 'Specify --network with a short label, e.g. lab-ethernet');
  const warmups = integer(values.warmups, '--warmups', 0, 10);
  const runs = integer(values.runs, '--runs', 1, 100);
  const concurrency = integer(values.concurrency, '--concurrency', 1, 8);
  const timeoutMs = integer(values['timeout-ms'], '--timeout-ms', 1000, 840_000);
  const sizes = values.sizes.split(',');
  check(sizes.length <= 8, 'Specify at most 8 sizes');
  const sizesBytes = sizes.map(s => integer(s, '--sizes entry', 1, 64 * MiB));
  check(Math.max(...sizesBytes) * concurrency <= 128 * MiB, 'Size times concurrency must not exceed 128 MiB');
  return { topology, network, warmups, runs, sizesBytes, concurrency, timeoutMs };
}

const rate = (bytes, ms) => ms > 0 ? bytes * 1000 / (MiB * ms) : null;

export function latency(times, bytes = 0) {
  const sorted = times.toSorted((a, b) => a - b);
  const n = sorted.length;
  const median = n ? (sorted[Math.floor((n - 1) / 2)] + sorted[Math.floor(n / 2)]) / 2 : null;
  const rank = p => n ? sorted[Math.ceil(n * p / 100) - 1] : null;
  const result = { samples: n, medianMs: median, p50Ms: median, p95Ms: rank(95), p99Ms: rank(99) };
  if (bytes) result.usefulMiBps = rate(n * bytes, times.reduce((sum, t) => sum + t, 0));
  return result;
}

function counts(rows) {
  const errorsByCode = {}, errorsByStage = {};
  for (const { errors } of rows) {
    for (const { code, stage } of errors) {
      errorsByCode[code] = (errorsByCode[code] ?? 0) + 1;
      errorsByStage[stage] = (errorsByStage[stage] ?? 0) + 1;
    }
  }
  const failedRuns = rows.filter(r => r.errors.length).length;
  return { attemptedRuns: rows.length, verifiedRuns: rows.length - failedRuns, failedRuns, errorsByCode, errorsByStage };
}

function summarize({ rows, wallMs, peakInFlight, cpuUs }, bytes, remote) {
  const complete = rows.filter(r => !r.errors.length);
  const stats = { ...counts(rows), wallMs, peakInFlight, cpuUs,
    usefulMiBps: rate(2 * bytes * complete.length, wallMs) };
  for (const op of ['create', 'get']) stats[op] = latency(complete.map(r => r[op]), bytes);
  if (remote) {
    for (const op of ['reserve', 'delete', 'release']) stats[op] = latency(complete.map(r => r[op]));
    // Include cleanup attempts even when verification, deletion or release failed.
    const leased = rows.filter(r => r.cleanup !== undefined);
    stats.cleanup = latency(leased.map(r => r.cleanup));
    stats.releasedLeases = leased.filter(r => r.release !== undefined).length;
  }
  return stats;
}

function verify(input, output, digest) {
  if (!input.equals(output) || hash('sha256', output) !== digest) {
    throw Object.assign(new Error('RAM read mismatch'), { code: 'CHECKSUM_MISMATCH' });
  }
}

function localCycle(input, digest) {
  const start = now();
  const stored = Buffer.from(input);
  const written = now();
  const output = Buffer.from(stored);
  const row = { create: written - start, get: now() - written, errors: [] };
  verify(input, output, digest);
  return row;
}

async function httpsCycle(client, releaser, input, digest, pin) {
  const row = { errors: [] };
  let stage = 'reserve', lease, cleanupStart;
  async function time(name, operation) {
    stage = name;
    const start = now();
    const result = await operation();
    row[name] = now() - start;
    return result;
  }
  function record(error) {
    const code = /^[A-Z][A-Z_0-9]{1,48}$/.test(error?.code) ? error.code : 'UNKNOWN';
    row.errors.push({ stage, code });
  }
  try {
    const reservation = await time('reserve', () => client.reserve({
      bytes: input.length, ttlMs: 240_000, ...(pin && { workerId: pin }),
    }));
    const { allocationId, bootId, leaseVersion, workerId } = reservation;
    lease = { allocationId, bootId, leaseVersion };
    row.workerId = workerId;
    const object = { ...lease, objectId: randomUUID() };
    const { generation } = await time('create', () => client.create({ ...object, generation: 0 }, input));
    const current = { ...object, generation };
    const output = await time('get', () => client.get({ ...current, offset: 0, length: input.length }));
    stage = 'verify';
    verify(input, output, digest);
    cleanupStart = now();
    await time('delete', () => client.delete(current));
  } catch (error) {
    record(error);
  } finally {
    if (lease) {
      cleanupStart ??= now();
      try { await time('release', () => releaser.release(lease)); } catch (error) { record(error); }
      row.cleanup = now() - cleanupStart;
    }
  }
  return row;
}

// Batches keep failed admissions from immediately spawning more load while a
// provider is still serving its single outstanding command. Never retry a sample.
async function phase(cycle, runs, concurrency, deadline) {
  const rows = [];
  const cpu = process.cpuUsage();
  const start = now();
  let peakInFlight = 0;
  while (rows.length < runs && now() < deadline) {
    const size = Math.min(concurrency, runs - rows.length);
    peakInFlight = Math.max(peakInFlight, size);
    if (size === 1) rows.push(await cycle());
    else rows.push(...await Promise.all(Array.from({ length: size }, cycle)));
  }
  return { rows, wallMs: now() - start, peakInFlight, cpuUs: process.cpuUsage(cpu) };
}

export async function measureSize(client, releaser, bytes, config, deadline) {
  const { topology, network, concurrency, runs, warmups } = config;
  const input = payload(bytes);
  const sha256 = hash('sha256', input);
  const pin = process.env.GW_RAM_WORKER_ID;
  const copy = () => localCycle(input, sha256);
  const request = () => httpsCycle(client, releaser, input, sha256, pin);
  const warmLocal = await phase(copy, warmups, 1, deadline);
  const warmHttps = await phase(request, warmups, concurrency, deadline);
  const local = await phase(copy, runs, 1, deadline);
  const https = await phase(request, runs, concurrency, deadline);
  const timedOut = now() >= deadline;
  const localStats = summarize(local, bytes, false);
  const httpsStats = summarize(https, bytes, true);
  const workerIds = [...new Set(https.rows.map(r => r.workerId).filter(Boolean))];
  return {
    topology, network, concurrency, bytes, sha256, workerIds, timedOut,
    warmup: { local: counts(warmLocal.rows), https: counts(warmHttps.rows) },
    verifiedRuns: httpsStats.verifiedRuns, localBufferCopy: localStats.create, local: localStats, https: httpsStats,
    requester: { peakRssBytes: process.resourceUsage().maxRSS * 1024 },
  };
}
