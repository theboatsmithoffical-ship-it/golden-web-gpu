import os from 'node:os';
import { benchmarkOptions, measureSize } from './ram-benchmark-core.mjs';
import { clientHelp, reportError, withRamClient } from './ram-client-config.mjs';

async function main() {
  const config = benchmarkOptions(process.argv.slice(2));
  if (config.help) return console.log(`Usage: node scripts/ram-benchmark.mjs --topology loopback|remote [options]
${clientHelp}
  --topology     Operator label; use remote only for separate machines
  --network      Short non-sensitive label, required for remote (e.g. wired-lan); defaults to loopback locally
  --warmups      0..10 unmeasured attempts per size (default 3)
  --runs         1..100 measured attempts per size (default 30, total across the batch lanes)
  --sizes        1..8 comma-separated byte counts up to 64 MiB (default 65536,1048576,8388608)
  --concurrency  1..8 simultaneous HTTPS cycles (default 1); size times concurrency <= 128 MiB
  --timeout-ms   1000..840000 for the whole workload (default 600000), plus up to 20 s for release
One command per provider: a shared pin may cause admission errors. JSON lines report
successful samples and failures separately. Any error or timeout causes a nonzero exit.`);

  // A separate authenticated release connection survives the work deadline.
  await withRamClient(client => withRamClient(async releaser => {
    const cpus = os.cpus();
    console.log(JSON.stringify({
      ...config, startedAt: new Date().toISOString(), node: process.version, os: `${os.type()} ${os.release()} ${os.arch()}`,
      requester: { cpu: cpus[0]?.model, logicalCpus: cpus.length, ramBytes: os.totalmem() },
      placement: process.env.GW_RAM_WORKER_ID ? 'pinned' : 'coordinator-selected',
      methodology: 'Operator-labeled topology/network. SHAKE256(golden-web-ram-v1); sequential local Buffer.from write/read, ' +
        'then HTTPS batches of fresh 240 s leases, create/get/delete and release via a dedicated HTTPS client. ' +
        'Peak in-flight counts cycles. Only fully successful cycles contribute operation samples (median p50, nearest-rank p95/p99). ' +
        'Operation MiB/s uses summed operation times. Phase MiB/s counts both directions of successful cycles over wall time ' +
        'including byte/SHA-256 checks, failures and cleanup. Cleanup covers delete if reached and release on every known lease. ' +
        'CPU is requester microseconds per measured phase; peak RSS is the requester process high-water mark since startup. ' +
        'Service memory and staging are not sampled.',
    }));
    const deadline = performance.now() + config.timeoutMs;
    const timer = setTimeout(() => client.close(), config.timeoutMs);
    try {
      for (const bytes of config.sizesBytes) {
        const row = await measureSize(client, releaser, bytes, config, deadline);
        console.log(JSON.stringify(row));
        if (row.warmup.https.failedRuns || row.https.failedRuns || row.timedOut) process.exitCode = 1;
        if (row.timedOut) break;
      }
    } finally {
      clearTimeout(timer);
    }
  }));
}

await main().catch(reportError);
