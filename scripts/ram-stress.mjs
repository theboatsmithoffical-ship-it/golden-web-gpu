// Opt-in M7 stability run. Keep one coordinator and one worker identity across
// all cycles; a fresh database per cycle would hide accumulated charges.
import { hash, randomUUID } from 'node:crypto';
import { resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { parseArgs } from 'node:util';
import { validateTelemetry, validId } from '../src/ram/commands.mjs';
import { startRamEngine } from '../src/ram/engine.mjs';
import { MAX_CHUNK } from '../src/ram/wire.mjs';
import { integer, reportError } from './ram-client-config.mjs';

const usage = `Usage: node scripts/ram-stress.mjs [--cycles N] [--crashes N]
Run npm run ram:build first (or set GW_RAM_BIN). Requires OpenSSL.
Ephemeral verified HTTPS on loopback only. Uses a 32 MiB logical offer, two
competing jobs and a separate pressure probe using a minimum-free policy only.
  --cycles   1..100 allocation, generation and abandoned-upload cycles (default 12)
  --crashes  1..4 confirmed-holder crash/recovery rounds (default 2)
Also checks expiry and orderly withdrawal. Prints one JSON summary; failures
exit nonzero. Churn throughput includes verification, denials and reclamation.`;

const MiB = 1024 ** 2;
const size = MAX_CHUNK + 1;
const limitsMs = { workload: 240_000, lease: 120_000, shortLease: 4_000, expiry: 25_000, cleanup: 15_000 };
const elapsed = start => performance.now() - start;
const directChildren = () => process.getActiveResourcesInfo().filter(name => name === 'ProcessWrap').length;
class Failure extends Error {}

function check(condition, reason) {
  if (!condition) throw new Failure(reason);
}

async function waitFor(test, ms, reason, signal) {
  const start = performance.now();
  while (!test()) {
    check(elapsed(start) < ms, reason);
    await delay(50, undefined, { signal });
  }
}

// Only the private probe gets this policy. Repeat on the same engine alongside
// real HTTPS traffic, without allocating buffers to reduce OS headroom.
async function pressureProbe(engine, bootId) {
  const { header } = await engine.request({
    op: 'reserve', bootId, commandId: randomUUID(), requestId: randomUUID(), allocationId: randomUUID(),
    workerId: 'probe', jobId: 'probe', principal: 'probe', leaseVersion: 1, bytes: 1,
    ttlMs: limitsMs.lease, expiresAt: Date.now() + limitsMs.lease,
  });
  const t = header.telemetry;
  check(header.ok === false && header.code === 'PRESSURE' && t.pressure && t.contributableBytes === 0 &&
    t.reservedBytes === 0 && t.usedBytes === 0 && t.stagedBytes === 0, 'pressure policy');
}

function ledger(net) {
  return net.db.prepare(`SELECT
    (SELECT count(*) FROM ram_providers WHERE active=1) AS providers,
    (SELECT count(*) FROM ram_allocations WHERE status='active') AS allocations,
    (SELECT count(*) FROM ram_objects) AS objects,
    (SELECT count(*) FROM ram_receipts WHERE outcome IS NULL) AS pending,
    (SELECT coalesce(sum(pending_bytes),0) FROM ram_receipts) AS pendingBytes`).get();
}

function observeHeadroom(stats, t) {
  stats.samples++;
  stats.minHostHeadroomBytes = Math.min(stats.minHostHeadroomBytes ?? t.hostHeadroomBytes, t.hostHeadroomBytes);
  stats.minAvailableBytes = Math.min(stats.minAvailableBytes ?? t.availableBytes, t.availableBytes);
}

async function exercise(net, probe, report, signal) {
  const { workerId, capacityBytes, client } = net;
  const { totals, denials, peak, headroom, cleanup } = report;
  const contenders = [client, net.clientFor({ jobId: net.otherJobId })];
  const slot = { workerId, bytes: 2 * size, ttlMs: limitsMs.lease };
  const provider = net.db.prepare(`SELECT boot_id, active, last_seen, fresh_until, telemetry
    FROM ram_providers WHERE worker_id=?`);
  let currentBoot, lastSampledAt, lastSeq = 0;

  function usage(reserved, used = 0, staged = 0, active = 1) {
    const row = provider.get(workerId);
    check(row?.active === active && validId(row.boot_id), 'provider state');
    currentBoot ??= row.boot_id;
    check(row.boot_id === currentBoot, 'provider boot');
    const t = validateTelemetry(JSON.parse(row.telemetry));
    const counters = { reservedBytes: t.reservedBytes, usedBytes: t.usedBytes, stagedBytes: t.stagedBytes };
    report.lastSample = counters;
    totals.samples++;
    check(t.capacityBytes === capacityBytes && t.reservedBytes === reserved && t.usedBytes === used &&
      t.stagedBytes === staged && used + staged <= reserved && t.contributableBytes <= capacityBytes - reserved,
      'provider accounting');
    if (!active) return; // Withdrawal rechecks the last counters, not a new signed report.

    const now = Date.now();
    check(row.last_seen <= now && now < row.fresh_until && t.sampledAt <= now && now - t.sampledAt < 25_000 &&
      t.sampledAt >= (lastSampledAt ?? 0), 'provider freshness');
    check(Number.isSafeInteger(t.reportSeq) && t.reportSeq > lastSeq, 'provider report sequence');
    check(!t.pressure && t.pressurePct < 100, 'provider pressure');
    // Backed bytes already reduce OS availability. The signed budget must
    // leave room for the free floor and the outstanding unbacked promises.
    const unbacked = reserved - used - staged;
    check(t.availableBytes >= headroom.minFreeBytes && t.hostHeadroomBytes > 0 &&
      t.hostHeadroomBytes <= t.availableBytes - headroom.minFreeBytes - unbacked &&
      t.contributableBytes <= t.hostHeadroomBytes, 'provider headroom');

    for (const key of Object.keys(counters)) peak[key] = Math.max(peak[key], counters[key]);
    if (lastSampledAt !== undefined) {
      headroom.maxSampleGapMs = Math.max(headroom.maxSampleGapMs ?? 0, t.sampledAt - lastSampledAt);
    }
    headroom.maxSampleAgeMs = Math.max(headroom.maxSampleAgeMs ?? 0, now - t.sampledAt);
    lastSampledAt = t.sampledAt;
    lastSeq = t.reportSeq;
    observeHeadroom(headroom, t);
    if (t.stagedBytes > 0) observeHeadroom(headroom.staged, t);
  }

  function clean(providers = 1) {
    usage(0, 0, 0, providers);
    const state = ledger(net);
    check(state.providers === providers && !state.allocations && !state.objects && !state.pending &&
      !state.pendingBytes, 'coordinator accounting');
    cleanup.zeroChecks++;
  }

  function confirmed(lease, bytes) {
    check(lease.workerId === workerId && lease.bootId === currentBoot && lease.bytes === bytes && Date.now() < lease.expiresAt &&
      net.allocationStatus(lease.allocationId) === 'active', 'unconfirmed reservation');
    totals.allocations++;
    return lease;
  }

  async function reserve(bytes, ttlMs = limitsMs.lease) {
    return confirmed(await client.reserve({ workerId, bytes, ttlMs }), bytes);
  }

  async function release(owner, lease) {
    const ack = await owner.release(lease);
    check(ack.released && net.allocationStatus(lease.allocationId) === 'released', 'release');
    totals.releases++;
  }

  async function refused(request, reason, code = 'STALE') {
    try { await request; }
    catch (error) {
      if (error.code !== code || error.status !== (code === 'STALE' ? 409 : 503)) throw error;
      denials[reason]++;
      return;
    }
    throw new Failure(`unexpected acceptance: ${reason}`);
  }

  async function verify(owner, object, data) {
    const actual = await owner.get({ ...object, offset: 0, length: data.length });
    check(actual.equals(data), 'readback mismatch');
    totals.verifiedReads++;
    totals.verifiedBytes += actual.length;
  }

  async function cycle(index) {
    report.phase = 'policy';
    await probe();
    denials.pressure++;
    report.phase = 'last slot';
    const base = await reserve(capacityBytes - slot.bytes);
    usage(base.bytes);
    const race = await Promise.allSettled(contenders.map(c => c.reserve(slot)));
    const winner = race.findIndex(r => r.status === 'fulfilled');
    const loser = race[1 - winner]?.reason;
    check(winner >= 0 && loser?.status === 503 && ['CAPACITY', 'UNAVAILABLE'].includes(loser.code), 'last slot');
    denials.lastSlot++;
    const owner = contenders[winner];
    const lease = confirmed(race[winner].value, slot.bytes);
    check(lease.bootId === base.bootId, 'unexpected boot');
    usage(capacityBytes);
    await refused(client.reserve({ ...slot, bytes: 1 }), 'full', 'CAPACITY');

    report.phase = 'generation churn';
    const { allocationId, bootId, leaseVersion } = lease;
    const fence = { allocationId, bootId, leaseVersion };
    const object = { ...fence, objectId: randomUUID(), generation: 0 };
    let data;
    for (let g = 1; g <= 5; g++) {
      const op = g === 1 ? 'create' : g % 2 ? 'put' : 'patch';
      const bytes = Buffer.alloc(op === 'patch' ? 17 : size, index + g);
      const offset = size - bytes.length; // Each patch straddles the chunk boundary.
      const ack = await owner[op]({ ...object, offset }, bytes);
      check(ack.published && ack.generation === g && ack.sizeBytes === size, 'generation');
      if (op === 'patch') bytes.copy(data, offset);
      else data = bytes;
      object.generation = g;
      totals.churnGenerations++;
      totals.acceptedWriteBytes += bytes.length;
      usage(capacityBytes, size);
      await verify(owner, object, data);
    }
    await refused(owner.get({ ...object, generation: 4, offset: 0, length: 1 }), 'generation');

    report.phase = 'abandoned upload';
    const replacement = Buffer.alloc(size, 0xff);
    const chunk = replacement.subarray(0, MAX_CHUNK);
    const { result } = await owner.call({
      op: 'put', ...object, uploadId: randomUUID(), totalBytes: replacement.length, offset: 0, chunkOffset: 0,
      chunkSha256: hash('sha256', chunk, 'hex'), uploadSha256: hash('sha256', replacement, 'hex'),
    }, chunk);
    check(result.published === false && result.nextOffset === chunk.length, 'staging');
    totals.acceptedWriteBytes += chunk.length;
    usage(capacityBytes, size, chunk.length);
    // Exactly one byte remains. Fill it, then force a one-byte overrun. Both
    // committed objects must survive the refusal and the incomplete PUT.
    const last = { ...fence, objectId: randomUUID(), generation: 1 };
    const original = Buffer.of(1);
    await owner.create({ ...last, generation: 0 }, original);
    totals.acceptedWriteBytes += original.length;
    usage(capacityBytes, size + 1, chunk.length);
    await refused(owner.put(last, Buffer.of(2)), 'overwrite', 'CAPACITY');
    await verify(owner, last, original);
    await verify(owner, object, data);
    usage(capacityBytes, size + 1, chunk.length);

    report.phase = 'reclamation';
    const start = performance.now();
    await release(owner, lease); // Abandon the upload; no final chunk or delete.
    usage(base.bytes);
    totals.abandonedReclaimed++;
    await release(client, base);
    clean();
    cleanup.maxCycleReleaseMs = Math.max(cleanup.maxCycleReleaseMs, elapsed(start));
  }

  clean();
  check(capacityBytes <= 32 * MiB && net.telemetry().contributableBytes === capacityBytes, 'initial offer');
  const start = performance.now();
  for (let i = 0; i < report.requested.cycles; i++) {
    signal.throwIfAborted();
    const stagedBefore = headroom.staged.samples;
    await cycle(i);
    check(headroom.staged.samples > stagedBefore, 'missing staged headroom sample');
    headroom.staged.cycles++;
    report.cycles++;
    report.rss.firstCycleBytes ??= process.memoryUsage.rss();
    report.rss.lastCycleBytes = process.memoryUsage.rss();
    const ms = elapsed(start);
    report.churn = { ms, cyclesPerSecond: 1000 * report.cycles / ms,
      verifiedReadMiBps: 1000 * totals.verifiedBytes / (MiB * ms) };
  }

  // Reuse the same name on each fresh boot. Recovery ends only at a verified
  // new read, not readiness, and that replacement becomes the next victim.
  const objectId = randomUUID();
  async function publish(lease, fill) {
    const data = Buffer.alloc(4096, fill);
    const ack = await client.create({ ...lease, objectId, generation: 0 }, data);
    check(ack.published && ack.generation === 1, 'publication');
    totals.acceptedWriteBytes += data.length;
    const read = { ...lease, objectId, generation: 1, offset: 0, length: data.length };
    await verify(client, read, data);
    return { lease, read, data };
  }

  report.phase = 'fault setup';
  const spare = 8192;
  let held = await publish(await reserve(capacityBytes - spare), 0);
  usage(held.lease.bytes, held.data.length);
  for (let i = 1; i <= report.requested.crashes; i++) {
    report.phase = 'holder crash';
    const old = held;
    check(old.lease.workerId === workerId && net.allocationStatus(old.lease.allocationId) === 'active', 'holder');
    const crash = performance.now();
    await net.crashWorker();
    totals.crashes++;
    signal.throwIfAborted(); // Never spawn a replacement after teardown starts.
    report.phase = 'recovery';
    await net.startWorker();
    check(net.allocationStatus(old.lease.allocationId) === 'lost', 'lost lease');
    currentBoot = undefined;
    lastSeq = 0; // Signed sequences restart only on a fresh boot.
    clean();
    held = await publish(await reserve(old.lease.bytes), i);
    check(held.lease.bootId !== old.lease.bootId && held.lease.allocationId !== old.lease.allocationId, 'old boot');
    usage(held.lease.bytes, held.data.length);
    report.recoveryMs.push(elapsed(crash));
    await refused(client.get(old.read), 'boot');
  }

  report.phase = 'expiry';
  const expiring = await publish(await reserve(spare, limitsMs.shortLease), 0x55);
  check(expiring.lease.bootId === held.lease.bootId, 'expiry boot');
  usage(capacityBytes, held.data.length + expiring.data.length);
  await waitFor(() => net.allocationStatus(expiring.lease.allocationId) === 'expired', limitsMs.expiry, 'expiry timeout', signal);
  check(Date.now() >= expiring.lease.expiresAt, 'early expiry');
  await refused(client.get(expiring.read), 'expired');
  // Read the surviving lease to get fresh accounting even during an idle poll.
  await verify(client, held.read, held.data);
  usage(held.lease.bytes, held.data.length);
  cleanup.expiryLagMs = Date.now() - expiring.lease.expiresAt;
  await release(client, held.lease);
  clean();

  report.phase = 'withdrawal';
  const before = net.db.prepare('SELECT fresh_until FROM ram_providers WHERE worker_id=? AND active=1').get(workerId);
  const withdrawal = performance.now();
  await net.withdrawWorker();
  cleanup.withdrawalMs = elapsed(withdrawal);
  check(Date.now() < before.fresh_until, 'heartbeat expired before withdrawal');
  await refused(client.reserve({ ...slot, bytes: 1 }), 'withdrawn', 'UNAVAILABLE');
  clean(0);
  report.confirmedFrames = net.db.prepare(`SELECT sum(operations) AS operations, sum(written_bytes) AS writtenBytes,
    sum(read_bytes) AS readBytes FROM ram_allocations`).get();
  check(report.confirmedFrames.readBytes === totals.verifiedBytes, 'read accounting');
  check(report.confirmedFrames.writtenBytes === totals.acceptedWriteBytes, 'write accounting');
}

async function run(requested) {
  const start = performance.now();
  const children = directChildren();
  const report = {
    topology: 'loopback-https', platform: process.platform, node: process.version, requested, limitsMs,
    phase: 'startup', cycles: 0, churn: null, payloadBytes: size, contenders: 2, recoveryMs: [], failures: [],
    totals: { allocations: 0, releases: 0, churnGenerations: 0, acceptedWriteBytes: 0, verifiedReads: 0, verifiedBytes: 0,
      abandonedReclaimed: 0, crashes: 0, samples: 0 },
    denials: { pressure: 0, lastSlot: 0, full: 0, generation: 0, overwrite: 0, boot: 0, expired: 0, withdrawn: 0 },
    peak: { reservedBytes: 0, usedBytes: 0, stagedBytes: 0 },
    headroom: {
      scope: 'signed active service provider reports; excludes pressure probe and retired accounting check',
      cadence: 'accounting checkpoints including open PUTs; observed extrema only',
      minFreeBytes: MiB, // tests/fixtures/ram-network.mjs: --ram-min-free-mb 1
      samples: 0, minHostHeadroomBytes: null, minAvailableBytes: null, maxSampleAgeMs: null, maxSampleGapMs: null,
      staged: { samples: 0, cycles: 0, minHostHeadroomBytes: null, minAvailableBytes: null },
    },
    rss: { scope: 'runner Node process (requesters + coordinator only)', startBytes: process.memoryUsage.rss() },
    cleanup: { zeroChecks: 0, maxCycleReleaseMs: 0, networkClosed: false, probeClosed: false },
  };
  function fail(error) {
    // Never print child diagnostics, frames, paths, identities or arbitrary error text.
    const reason = error instanceof Failure ? error.message :
      /^[A-Z][A-Z_0-9]{1,40}$/.test(error?.code) ? error.code : 'operation failed';
    report.failures.push({ phase: report.phase, reason });
  }

  const controller = new AbortController();
  const { signal } = controller;
  const interrupt = () => controller.abort(new Failure('interrupted'));
  process.on('SIGINT', interrupt);
  process.on('SIGTERM', interrupt);
  let net, engine, timer;
  try {
    // Pin the same prebuilt binary for both children. No implicit Cargo build
    // or dependency download in the timed run. The fixture bounds readiness.
    const exe = process.platform === 'win32' ? 'gw-ram-engine.exe' : 'gw-ram-engine';
    const bin = resolve(process.env.GW_RAM_BIN || resolve(import.meta.dirname, '../ram/target/debug', exe));
    process.env.GW_RAM_BIN = bin;
    const { startRamNetwork } = await import('../tests/fixtures/ram-network.mjs');
    net = await startRamNetwork();
    signal.throwIfAborted();
    const bootId = randomUUID();
    engine = await startRamEngine({ bin, bootId, capacityBytes: MiB, minFreeBytes: Number.MAX_SAFE_INTEGER });
    signal.throwIfAborted();
    timer = setTimeout(() => controller.abort(new Failure('workload timeout')), limitsMs.workload);
    const stopped = new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }));
    await Promise.race([exercise(net, () => pressureProbe(engine, bootId), report, signal), stopped]);
  } catch (error) { fail(error); }
  finally {
    clearTimeout(timer);
    report.phase = 'cleanup';
    const close = performance.now();
    const { cleanup } = report;
    // Capture outstanding charges even if a cycle failed after a prior clean one.
    try { if (net) cleanup.ledger = ledger(net); } catch (error) { fail(error); }
    // Both closes have their own forced-child fallback. Keep a final deadline
    // in case an OS close event or a server socket never completes.
    const timeout = Promise.withResolvers();
    timer = setTimeout(() => timeout.reject(new Failure('cleanup timeout')), limitsMs.cleanup);
    try {
      const closing = Promise.allSettled([net?.close(), engine?.close()]);
      const [network, probe] = await Promise.race([closing, timeout.promise]);
      cleanup.networkClosed = !!net && network.status === 'fulfilled';
      cleanup.probeClosed = !!engine && probe.status === 'fulfilled';
      if (network.status === 'rejected') fail(network.reason);
      if (probe.status === 'rejected') fail(probe.reason);
      await waitFor(() => directChildren() <= children, 1000, 'live child handle');
    } catch (error) { fail(error); }
    clearTimeout(timer);
    cleanup.extraDirectChildHandles = Math.max(0, directChildren() - children);
    cleanup.closeMs = elapsed(close);
    process.off('SIGINT', interrupt);
    process.off('SIGTERM', interrupt);
  }
  delete report.phase;
  report.elapsedMs = elapsed(start);
  report.rss.peakBytes = process.resourceUsage().maxRSS * 1024;
  report.failureCount = report.failures.length;
  report.ok = report.failureCount === 0;
  console.log(JSON.stringify(report));
  if (!report.ok) {
    process.exitCode = 1;
    // A failed close can leave a referenced socket even after its deadline.
    // Let stdout drain and normal exit win unless something still holds us open.
    setTimeout(() => process.exit(1), 1000).unref();
  }
}

async function main() {
  const { values } = parseArgs({ options: {
    help: { type: 'boolean', short: 'h' }, cycles: { type: 'string', default: '12' },
    crashes: { type: 'string', default: '2' },
  } });
  if (values.help) return console.log(usage);
  await run({ cycles: integer(values.cycles, '--cycles', 1, 100), crashes: integer(values.crashes, '--crashes', 1, 4) });
}

await main().catch(reportError);
