import { hash } from 'node:crypto';
import os from 'node:os';
import { parseArgs } from 'node:util';
import { check, clientHelp, integer, payload, reportError, withRamClient, withRamObject } from './ram-client-config.mjs';

const MiB = 1024 ** 2;
const snapshot = () => ({ cpuUs: process.cpuUsage(), rssBytes: process.memoryUsage.rss() });

function summarize(samples, bytes = 0) {
  const sorted = samples.toSorted((a, b) => a - b);
  const n = sorted.length;
  const medianMs = (sorted[Math.floor((n - 1) / 2)] + sorted[Math.floor(n / 2)]) / 2;
  const p95Ms = sorted[Math.ceil(n * 0.95) - 1];
  const totalMs = samples.reduce((sum, ms) => sum + ms, 0);
  const stats = { medianMs, p95Ms };
  if (bytes) stats.usefulMiBps = totalMs ? n * bytes * 1000 / (MiB * totalMs) : null;
  return stats;
}

async function measure(client, bytes, warmups, runs) {
  const input = payload(bytes);
  const expectedHash = hash('sha256', input);
  function copy() {
    const start = performance.now();
    const output = Buffer.from(input);
    const elapsed = performance.now() - start;
    check(input.equals(output), 'Local copy mismatch');
    return elapsed;
  }
  function cycle() {
    return withRamObject(client, bytes, async (object, time) => {
      const { generation } = await time('create', () => client.create({ ...object, generation: 0 }, input));
      const current = { ...object, generation };
      const output = await time('get', () => client.get({ ...current, offset: 0, length: bytes }));
      check(input.equals(output) && hash('sha256', output) === expectedHash, 'HTTPS read mismatch');
      await time('delete', () => client.delete(current));
    });
  }

  for (let i = 0; i < warmups; i++) {
    copy();
    await cycle();
  }
  const beforeCopy = snapshot();
  const copies = Array.from({ length: runs }, copy);
  const beforeHttps = snapshot();
  const results = [];
  for (let i = 0; i < runs; i++) results.push(await cycle());
  const afterHttps = snapshot();

  const https = {};
  for (const op of ['reserve', 'create', 'get', 'delete', 'release']) {
    const useful = op === 'create' || op === 'get';
    https[op] = summarize(results.map(r => r.timingsMs[op]), useful ? bytes : 0);
  }
  return {
    bytes, workerIds: [...new Set(results.map(r => r.workerId))], verifiedRuns: runs,
    localBufferCopy: summarize(copies, bytes), https, requester: { beforeCopy, beforeHttps, afterHttps },
  };
}

async function main() {
  const { values } = parseArgs({ options: {
    help: { type: 'boolean', short: 'h' }, topology: { type: 'string' },
    warmups: { type: 'string', default: '3' }, runs: { type: 'string', default: '30' },
    sizes: { type: 'string', default: '65536,1048576,8388608' },
  } });
  if (values.help) return console.log(`Usage: node scripts/ram-benchmark.mjs --topology loopback|remote [options]
${clientHelp}
  --topology  Required operator-supplied label, not inferred from the coordinator URL
  --warmups   0..10 per size (default 3, excluded from metrics)
  --runs      1..100 measured repetitions per size (default 30)
  --sizes     1..8 comma-separated sizes in bytes, max 64 MiB each (default 65536,1048576,8388608)
Outputs JSON lines: methodology, then local copy and sequential HTTPS statistics per size.`);

  const { topology } = values;
  check(['loopback', 'remote'].includes(topology), 'Specify --topology loopback or --topology remote');
  const warmups = integer(values.warmups, '--warmups', 0, 10);
  const runs = integer(values.runs, '--runs', 1, 100);
  const sizes = values.sizes.split(',');
  check(sizes.length <= 8, 'Specify at most 8 sizes');
  const sizesBytes = sizes.map(s => integer(s, '--sizes entry', 1, 64 * MiB));
  await withRamClient(async client => {
    const cpus = os.cpus();
    console.log(JSON.stringify({
      topology, warmups, runs, sizesBytes, node: process.version, os: `${os.type()} ${os.release()} ${os.arch()}`,
      requester: { cpu: cpus[0]?.model, logicalCpus: cpus.length, ramBytes: os.totalmem() },
      methodology: 'Fixed SHAKE256 payload; Buffer.from copy, then one HTTPS client, sequential fresh lease/object per run. ' +
        'Operation latency excludes byte and SHA-256 checks. Nearest-rank p95; useful MiB/s = total payload MiB / summed operation seconds. ' +
        'Requester CPU snapshots are cumulative microseconds; RSS is instantaneous.',
    }));
    for (const bytes of sizesBytes) console.log(JSON.stringify(await measure(client, bytes, warmups, runs)));
  });
}

await main().catch(reportError);
