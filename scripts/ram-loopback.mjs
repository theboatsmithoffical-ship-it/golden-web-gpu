import { spawn } from 'node:child_process';
import { generateKeyPairSync } from 'node:crypto';
import { once } from 'node:events';
import { mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { loadConfig } from '../src/config.mjs';
import { openDb } from '../src/db.mjs';
import { createServer } from '../src/server.mjs';
import { createRamTls } from '../tests/fixtures/ram-tls.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const host = '127.0.0.1';
const keyId = 'demo-key';
const jobId = 'job_loopback';
const limits = ['ram-min-free-mb', 'ram-max-percent', 'ram-max-allocations', 'ram-max-pressure-pct', 'ram-max-lifetime-ms'];
const benchmark = ['warmups', 'runs', 'sizes', 'concurrency', 'timeout-ms', 'network'];
const usage = `Usage: node scripts/ram-loopback.mjs [--ram-mb 32] [--demo-bytes N] [--benchmark [options]]
Run npm run ram:build first, or set GW_RAM_BIN. Requires OpenSSL.
Starts an ephemeral HTTPS coordinator and RAM-only worker on this host, then runs
the verified demo and optionally the loopback benchmark. The demo reserves the
payload plus the staged patch (1,048,579 + 32 bytes by default). Each benchmark
lease reserves only its payload (64 KiB, 1 MiB or 8 MiB by default).
--demo-bytes overrides GW_RAM_DEMO_BYTES (262145..67108864; 614400 for 600 KiB).
Benchmark options: --warmups N --runs N --sizes BYTES,... --concurrency N
  --timeout-ms MS --network LABEL. Topology is always loopback.
The worker honors GW_RAM_MB and these owner limits:
  ${limits.map(name => `--${name}`).join(' ')}
Example: node scripts/ram-loopback.mjs --demo-bytes 614400 --benchmark --warmups 1 --runs 10 --sizes 65536,1048576,8388608 --concurrency 1`;

class LoopbackError extends Error {}

async function bounded(task, ms, label) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new LoopbackError(`${label} timed out`)), ms);
  });
  try { return await Promise.race([task, timeout]); }
  finally { clearTimeout(timer); }
}

function startNode(args, env, provider = false) {
  const child = spawn(process.execPath, args, {
    cwd: root, windowsHide: true,
    env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, ...env },
    stdio: provider ? ['ignore', 'pipe', 'pipe', 'ipc'] : ['ignore', 'inherit', 'inherit'],
  });
  child.stderr?.resume(); // Drain provider diagnostics without printing credentials or paths.
  const done = new Promise(resolve => {
    let failed = false;
    child.on('error', () => { failed = true; });
    child.once('close', code => resolve(failed ? -1 : code));
  });
  async function stop() {
    // SIGTERM is forceful on Windows. Let the worker stop its engine and sign bye first.
    const terminate = () => child.kill('SIGTERM');
    let grace, force;
    if (child.pid && child.exitCode === null && child.signalCode === null) {
      if (provider && child.connected) {
        child.send({ type: 'gw-ram-stop' }, err => { if (err) terminate(); });
        grace = setTimeout(terminate, 4_000);
      } else terminate();
      force = setTimeout(() => child.kill('SIGKILL'), 6_000);
    }
    try {
      const code = await bounded(done, 8_000, 'Child shutdown');
      if (provider && code !== 0) throw new LoopbackError('Provider did not exit cleanly');
    } finally {
      clearTimeout(grace);
      clearTimeout(force);
    }
  }
  return { stdout: child.stdout, done, stop };
}

function checkProvider(db, workerId, phase, cap) {
  const row = db.prepare('SELECT worker_id, telemetry FROM ram_providers WHERE worker_id = ? AND active = 1').get(workerId);
  if (!row) throw new LoopbackError('Missing provider report');
  const { capacityBytes, contributableBytes, reservedBytes, usedBytes, stagedBytes, pressure } = JSON.parse(row.telemetry);
  const counters = { capacityBytes, contributableBytes, reservedBytes, usedBytes, stagedBytes };
  if (!Object.values(counters).every(n => Number.isSafeInteger(n) && n >= 0) || typeof pressure !== 'boolean') {
    throw new LoopbackError('Invalid provider telemetry');
  }
  console.log(JSON.stringify({ topology: 'loopback', phase, workerId, ...counters, pressure }));
  if (reservedBytes || usedBytes || stagedBytes) throw new LoopbackError('Provider still holds RAM');
  if (pressure || !contributableBytes || !capacityBytes || capacityBytes > cap) {
    throw new LoopbackError('Provider unavailable or outside owner limits');
  }
}

async function run(dir, bin, mb, ownerArgs, benchmarkArgs, demoBytes) {
  let tls;
  try { tls = createRamTls(dir); }
  catch { throw new LoopbackError('Could not generate localhost TLS certificate. Check OpenSSL.'); }
  const { publicKey, privateKey } = generateKeyPairSync('ed25519', {
    publicKeyEncoding: { type: 'spki', format: 'pem' }, privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  });
  const requesters = join(dir, 'requesters.json');
  const pem = join(dir, 'requester.pem');
  writeFileSync(pem, privateKey, { flag: 'wx', mode: 0o600 });
  writeFileSync(requesters, JSON.stringify({
    [keyId]: { principal: 'demo', publicKey, jobIds: [jobId] },
  }), { flag: 'wx', mode: 0o600 });

  const env = {
    HOST: host, PORT: '0', GW_DB_PATH: ':memory:', GW_RAM_ENABLED: '1', GW_RAM_REQUESTERS: requesters,
    GW_TLS_CERT: tls.certPath, GW_TLS_KEY: tls.keyPath,
  };
  const cfg = loadConfig(env);
  const db = openDb(':memory:');
  const interrupted = Promise.withResolvers();
  const interrupt = () => interrupted.reject(new LoopbackError('Interrupted'));
  process.on('SIGINT', interrupt);
  process.on('SIGTERM', interrupt);
  let server, worker, requester, workerId;
  try {
    server = createServer({ db, cfg, env });
    server.listen({ host, port: 0, exclusive: true });
    await Promise.race([once(server, 'listening'), interrupted.promise]);
    const coordinator = `https://${host}:${server.address().port}`;
    worker = startNode([
      'src/worker.mjs', '--ram-only', '--ram', '--ram-mb', mb, '--ram-bin', bin, ...ownerArgs,
      '--coordinator', coordinator, '--ca', tls.caPath, '--creds', join(dir, 'worker.json'), '--register',
    ], {}, true);

    // Registration logs include the credentials path. Consume only the readiness line.
    const ready = Promise.withResolvers();
    const lines = createInterface({ input: worker.stdout, crlfDelay: Infinity });
    lines.on('line', line => {
      const match = /^RAM provider ([A-Za-z0-9_-]{1,64}) ready$/.exec(line);
      if (match) ready.resolve(match[1]);
    });
    const exited = worker.done.then(() => { throw new LoopbackError('RAM worker exited unexpectedly. Check engine and owner limits.'); });
    const watch = (task, ms, label) => bounded(Promise.race([task, exited, interrupted.promise]), ms, label);
    workerId = await watch(ready.promise, 45_000, 'Provider startup');
    const clientEnv = {
      GW_COORDINATOR: coordinator, GW_TLS_CA: tls.caPath, GW_RAM_KEY_ID: keyId,
      GW_RAM_PRIVATE_KEY: pem, GW_RAM_JOB_ID: jobId, GW_RAM_WORKER_ID: workerId,
    };
    const cap = Number(mb) * 1024 ** 2;
    checkProvider(db, workerId, 'before', cap);
    async function invoke(name, args, timeoutMs, env = clientEnv) {
      requester = startNode([`scripts/ram-${name}.mjs`, ...args], env);
      const code = await watch(requester.done, timeoutMs, name);
      // Keep the requester failure visible even if release or withdrawal checks also fail.
      if (code !== 0) {
        process.exitCode = code > 0 ? code : 1;
        console.error(`RAM ${name} failed`);
      }
      checkProvider(db, workerId, `after-${name}-release`, cap);
      return code === 0;
    }
    const demoEnv = { ...clientEnv };
    if (demoBytes !== undefined) demoEnv.GW_RAM_DEMO_BYTES = demoBytes;
    if (!(await invoke('demo', [], 180_000, demoEnv))) return;
    if (benchmarkArgs) await invoke('benchmark', ['--topology', 'loopback', ...benchmarkArgs], 900_000);
  } finally {
    // Keep the coordinator up while the provider stops its engine and sends bye.
    const stopped = await Promise.allSettled([requester?.stop(), worker?.stop()]);
    try {
      // The store retires every provider on close, so check the signed bye before that.
      if (workerId) {
        const row = db.prepare('SELECT active FROM ram_providers WHERE worker_id = ?').get(workerId);
        if (row && row.active !== 0) throw new LoopbackError('Provider still active after shutdown');
        console.log(JSON.stringify({ topology: 'loopback', phase: 'retired', workerId, active: false }));
      }
      if (stopped.some(result => result.status === 'rejected')) throw new LoopbackError('Child shutdown failed');
    } finally {
      if (server) {
        const closed = new Promise(resolve => server.close(resolve));
        server.closeAllConnections();
        await closed;
      }
      db.close();
      process.off('SIGINT', interrupt);
      process.off('SIGTERM', interrupt);
    }
  }
}

async function main() {
  const { values } = parseArgs({ options: {
    help: { type: 'boolean', short: 'h' }, benchmark: { type: 'boolean' },
    ...Object.fromEntries(['ram-mb', 'demo-bytes', ...limits, ...benchmark].map(key => [key, { type: 'string' }])),
  } });
  if (values.help) return console.log(usage);
  const tail = benchmark.flatMap(key => values[key] === undefined ? [] : [`--${key}`, values[key]]);
  if (!values.benchmark && tail.length) throw new LoopbackError('Benchmark options require --benchmark');
  const demoBytes = values['demo-bytes'] ?? process.env.GW_RAM_DEMO_BYTES;
  if (demoBytes !== undefined && (!/^\d+$/.test(demoBytes) || Number(demoBytes) < 262145 || Number(demoBytes) > 67108864)) {
    throw new LoopbackError('--demo-bytes or GW_RAM_DEMO_BYTES must be an integer in 262145..67108864');
  }
  const setting = key => values[key] ?? process.env[`GW_${key.toUpperCase().replaceAll('-', '_')}`];
  const mb = setting('ram-mb') ?? '32';
  if (!/^\d+$/.test(mb) || !Number.isSafeInteger(Number(mb) * 1024 ** 2) || Number(mb) < 1) {
    throw new LoopbackError('--ram-mb must be a positive integer MiB limit');
  }
  const ownerArgs = limits.flatMap(key => {
    const value = setting(key);
    if (value === undefined) return [];
    if (!/^\d+$/.test(value)) throw new LoopbackError(`--${key} requires an integer`);
    return [`--${key}`, value];
  });
  if (/^(1|true|yes|on)$/i.test(process.env.GW_TLS_INSECURE?.trim()) ||
      /^(0|false)$/i.test(process.env.NODE_TLS_REJECT_UNAUTHORIZED?.trim())) {
    throw new LoopbackError('RAM requires verified TLS');
  }
  const exe = process.platform === 'win32' ? 'gw-ram-engine.exe' : 'gw-ram-engine';
  const bin = resolve(process.env.GW_RAM_BIN || join(root, 'ram', 'target', 'debug', exe));
  if (!statSync(bin, { throwIfNoEntry: false })?.isFile()) {
    throw new LoopbackError('Missing RAM engine. Run npm run ram:build or set GW_RAM_BIN.');
  }
  const dir = mkdtempSync(join(tmpdir(), 'gw-ram-loopback-'));
  try { await run(dir, bin, mb, ownerArgs, values.benchmark ? tail : null, demoBytes); }
  finally { rmSync(dir, { recursive: true, force: true, maxRetries: 3 }); }
}

await main().catch(error => {
  console.error(error instanceof LoopbackError ? error.message : 'RAM loopback failed. Check --help and installation.');
  process.exitCode ||= 1;
});
