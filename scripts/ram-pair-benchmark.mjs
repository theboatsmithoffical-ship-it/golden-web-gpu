import { hash, randomUUID } from 'node:crypto';
import { parseArgs } from 'node:util';
import { latency } from './ram-benchmark-core.mjs';
import { check, payload, reportError } from './ram-client-config.mjs';

async function main() {
  const { values } = parseArgs({ options: { help: { type: 'boolean', short: 'h' } } });
  if (values.help) return console.log(`Usage: node scripts/ram-pair-benchmark.mjs [--help]
Signed HTTPS loopback only. Requires OpenSSL and Cargo or a verified GW_RAM_BIN.
Two requesters pinned to distinct providers run sequentially, then in parallel.
Each mode excludes one warmup and measures five pairs. Pair latency includes
reservation, 1 MiB write/read per client, verification, deletion and release.
Useful throughput counts 4 MiB per pair. Provider counter checks are untimed.`);

  const { startRamNetwork } = await import('../tests/fixtures/ram-network.mjs');
  const net = await startRamNetwork();
  let timer;
  try {
    const workerIds = [net.workerId, await net.addProvider()];
    check(workerIds[0] !== workerIds[1], 'Expected two distinct providers');
    const clients = [net.client, net.clientFor({ keyId: net.otherKeyId })];
    const data = payload(1024 ** 2);
    const sha256 = hash('sha256', data);
    timer = setTimeout(() => clients.forEach(client => client.close()), 120_000);

    async function cycle(i) {
      const client = clients[i];
      const lease = await client.reserve({ workerId: workerIds[i], bytes: data.length, ttlMs: 60_000 });
      try {
        check(lease.workerId === workerIds[i], 'Unexpected provider');
        const object = { ...lease, objectId: randomUUID() };
        const { generation } = await client.create({ ...object, generation: 0 }, data);
        const out = await client.get({ ...object, generation, offset: 0, length: data.length });
        check(data.equals(out) && hash('sha256', out) === sha256, 'RAM read mismatch');
        await client.delete({ ...object, generation });
      } finally {
        await client.release(lease);
      }
    }

    for (const concurrency of [1, 2]) {
      const times = [];
      for (let n = 0; n <= 5; n++) {
        const start = performance.now();
        if (concurrency === 1) {
          await cycle(0);
          await cycle(1);
        } else {
          const pair = await Promise.allSettled([cycle(0), cycle(1)]);
          for (const result of pair) if (result.status === 'rejected') throw result.reason;
        }
        if (n > 0) times.push(performance.now() - start);
        for (const id of workerIds) {
          const t = net.telemetry(id);
          check(t.reservedBytes === 0 && t.usedBytes === 0 && t.stagedBytes === 0, 'Provider cleanup incomplete');
        }
      }
      console.log(JSON.stringify({
        topology: 'loopback', concurrency, workerIds, bytes: data.length, sha256, warmupPairs: 1,
        verifiedCycles: times.length * 2, cleanupVerified: true, pair: latency(times, 4 * data.length),
      }));
    }
  } finally {
    clearTimeout(timer);
    await net.close();
  }
}

await main().catch(reportError);
