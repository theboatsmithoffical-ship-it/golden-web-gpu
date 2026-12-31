import assert from 'node:assert/strict';
import { test } from 'node:test';
import { benchmarkOptions, latency, measureSize } from '../scripts/ram-benchmark-core.mjs';

const options = (...args) => benchmarkOptions(['--topology', 'loopback', ...args]);
const failure = code => Object.assign(new Error('private detail'), { code });

test('the loopback orchestrator defaults work and the experiment has hard bounds', () => {
  assert.equal(options().network, 'loopback');
  assert.equal(options().concurrency, 1);
  assert.equal(benchmarkOptions(['--topology', 'remote', '--network', 'lab-wifi']).network, 'lab-wifi');
  assert.throws(() => benchmarkOptions(['--topology', 'remote']), /network/);
  assert.throws(() => benchmarkOptions([]), /topology/);
  for (const args of [
    ['--warmups', '11'], ['--runs', '0'], ['--runs', '101'], ['--runs', '1.5'],
    ['--concurrency', '0'], ['--concurrency', '9'], ['--timeout-ms', '999'], ['--timeout-ms', '840001'],
    ['--sizes', '1,0'], ['--sizes', '67108865'], ['--sizes', '1,2,3,4,5,6,7,8,9'],
    ['--concurrency', '3', '--sizes', '67108864'], ['--network', 'https://example.test'],
  ]) assert.throws(() => options(...args), args.join(' '));
});

test('percentiles use the actual sample count; throughput uses summed operation time', () => {
  const times = Array.from({ length: 100 }, (_, i) => 100 - i);
  const stats = latency(times, 1024 ** 2);
  assert.equal(stats.samples, 100);
  assert.equal(stats.p50Ms, 50.5);
  assert.equal(stats.p95Ms, 95);
  assert.equal(stats.p99Ms, 99);
  assert.equal(stats.usefulMiBps, 100_000 / 5050);
  assert.equal(latency([10]).p99Ms, 10);
  assert.equal(latency([]).p50Ms, null);
  assert.equal(latency([0], 1).usefulMiBps, null);
});

test('simultaneous admissions see backpressure; warmups and failures do not inflate throughput', async () => {
  const releases = [];
  let busy = false, n = 0, data;
  const client = {
    async reserve() {
      if (busy) throw failure('UNAVAILABLE');
      busy = true;
      await new Promise(resolve => setImmediate(resolve));
      busy = false;
      return { allocationId: `a${++n}`, bootId: 'b', leaseVersion: 1, workerId: 'single' };
    },
    create(_, input) { data = Buffer.from(input); return { generation: 1 }; },
    get() { return data; },
    delete() {},
  };
  const releaser = { release(lease) { releases.push(lease); } };
  const config = options('--runs', '5', '--concurrency', '2', '--warmups', '1');
  const row = await measureSize(client, releaser, 614400, config, Infinity);
  assert.equal(row.sha256, '956b26305d0d73e18ae0f2c3e41516b0dc5eefcb699183e4c54cbf118664ba39');
  assert.equal(row.warmup.https.verifiedRuns, 1);
  assert.equal(row.local.verifiedRuns, 5);
  assert.equal(row.local.peakInFlight, 1);
  assert.equal(row.https.peakInFlight, 2);
  assert.equal(row.https.attemptedRuns, 5);
  assert.equal(row.verifiedRuns, 3);
  assert.deepEqual(row.https.errorsByCode, { UNAVAILABLE: 2 });
  assert.deepEqual(row.https.errorsByStage, { reserve: 2 });
  assert.equal(row.https.create.samples, 3);
  assert.equal(row.https.get.samples, 3);
  assert.equal(row.https.cleanup.samples, 3);
  assert.equal(row.https.usefulMiBps, 6 * 614400 * 1000 / (1024 ** 2 * row.https.wallMs));
  assert.equal(releases.length, 4);
  assert.deepEqual(releases[3], { allocationId: 'a4', bootId: 'b', leaseVersion: 1 });
});

test('corruption and cleanup failures count separately without leaking server errors', async () => {
  const client = {
    reserve: () => ({ allocationId: 'a', bootId: 'b', leaseVersion: 1, workerId: 'w' }),
    create: () => ({ generation: 1 }), get: () => Buffer.alloc(0),
  };
  const releaser = { release() { throw failure('TIMEOUT'); } };
  const row = await measureSize(client, releaser, 32, options('--warmups', '0', '--runs', '1'), Infinity);
  assert.deepEqual(row.https.errorsByCode, { CHECKSUM_MISMATCH: 1, TIMEOUT: 1 });
  assert.deepEqual(row.https.errorsByStage, { verify: 1, release: 1 });
  assert.equal(row.https.failedRuns, 1);
  assert.equal(row.https.cleanup.samples, 1);
  assert.equal(row.https.releasedLeases, 0);
  assert.equal(row.https.get.p99Ms, null);
  assert.equal(row.verifiedRuns, 0);
  assert.doesNotMatch(JSON.stringify(row), /private detail/);
});

test('expired budget launches no new warmup or measured work', async () => {
  const row = await measureSize({}, {}, 16, options(), 0);
  assert.equal(row.timedOut, true);
  assert.equal(row.warmup.https.attemptedRuns, 0);
  assert.equal(row.local.attemptedRuns, 0);
  assert.equal(row.https.attemptedRuns, 0);
});
