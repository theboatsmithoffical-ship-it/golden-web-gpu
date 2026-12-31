// Real loopback network for `node --test tests/ram/*.test.mjs` and the benchmark.
import { execFileSync, spawn } from 'node:child_process';
import { generateKeyPairSync } from 'node:crypto';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { loadConfig } from '../../src/config.mjs';
import { openDb } from '../../src/db.mjs';
import { createRamClient } from '../../src/ram/client.mjs';
import { createServer } from '../../src/server.mjs';
import { createRamTls } from './ram-tls.mjs';

const ROOT = path.resolve(import.meta.dirname, '../..');
const capacityMiB = 32;
const keyId = 'alice-key', otherKeyId = 'bob-key';
const jobId = 'job_ram', otherJobId = 'job_other';
let built = false;

function enginePath() {
  const target = path.join(ROOT, 'ram', 'target');
  const override = process.env.GW_RAM_BIN;
  if (!override && !built) {
    // Let Cargo check freshness, including source edits since the last test run.
    execFileSync('cargo', ['build', '--manifest-path', 'ram/Cargo.toml', '--locked'], {
      cwd: ROOT, env: { ...process.env, CARGO_TARGET_DIR: target },
      stdio: 'inherit', windowsHide: true, timeout: 300_000,
    });
    built = true;
  }
  const exe = process.platform === 'win32' ? 'gw-ram-engine.exe' : 'gw-ram-engine';
  const bin = override ? path.resolve(override) : path.join(target, 'debug', exe);
  fs.accessSync(bin, fs.constants.X_OK);
  return bin;
}

function provision(dir) {
  const { certPath, keyPath, caPath } = createRamTls(dir);
  const keys = new Map();
  const requesters = {};
  for (const [id, principal] of [[keyId, 'alice'], [otherKeyId, 'bob']]) {
    const { publicKey, privateKey } = generateKeyPairSync('ed25519', {
      publicKeyEncoding: { type: 'spki', format: 'pem' },
      privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
    });
    keys.set(id, privateKey);
    requesters[id] = { principal, publicKey, jobIds: [jobId, otherJobId] };
  }
  const keyPathForRequester = path.join(dir, 'alice.pem');
  const requesterPath = path.join(dir, 'requesters.json');
  fs.writeFileSync(keyPathForRequester, keys.get(keyId), { mode: 0o600 });
  fs.writeFileSync(requesterPath, JSON.stringify(requesters), { mode: 0o600 });
  const env = {
    GW_DB_PATH: path.join(dir, 'coordinator.db'), GW_SWEEP_MS: '100',
    GW_RAM_ENABLED: '1', GW_RAM_REQUESTERS: requesterPath,
    GW_TLS_CERT: certPath, GW_TLS_KEY: keyPath,
  };
  return { env, caPath, keyPathForRequester, keys };
}

function launchWorker({ coordinator, caPath, creds, bin, register, mixed = false, memoryMb, maxRamMb }) {
  // Do not pass through requester configuration or log arbitrary child output.
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) =>
    /^(path|systemroot|comspec|pathext|home|userprofile|tmp|temp|tmpdir)$/i.test(name)));
  // Use the built-in CPU child runner and explicit categories, avoiding Docker
  // and local model discovery. Both protocols use the same CA and worker key.
  if (mixed) env.GW_USE_DOCKER = '0';
  const mode = mixed ? ['--categories', 'compute'] : ['--ram-only'];
  if (mixed && memoryMb !== undefined) mode.push('--memory-mb', String(memoryMb));
  if (mixed && maxRamMb !== undefined) mode.push('--max-ram-mb', String(maxRamMb));
  const child = spawn(process.execPath, [
    'src/worker.mjs', ...mode, '--ram', '--ram-mb', String(capacityMiB),
    '--ram-min-free-mb', '1', '--ram-max-pressure-pct', '100', '--ram-bin', bin,
    '--coordinator', coordinator, '--ca', caPath, '--creds', creds,
    ...(register ? ['--register'] : []),
  ], { cwd: ROOT, env, windowsHide: true, stdio: ['ignore', 'pipe', 'ignore', 'ipc'] });

  const ready = Promise.withResolvers();
  const lines = createInterface({ input: child.stdout, crlfDelay: Infinity });
  lines.on('line', line => {
    const match = /^RAM provider ([A-Za-z0-9_-]{1,64}) ready$/.exec(line);
    if (match) ready.resolve(match[1]);
  });
  child.on('error', ready.reject);
  const closed = new Promise(resolve => child.once('close', (code, signal) => {
    ready.reject(new Error(`RAM worker exited before readiness (${signal ?? code})`));
    resolve({ code, signal });
  }));
  const timer = setTimeout(() => ready.reject(new Error('Timed out waiting for RAM provider readiness')), 45_000);
  const running = () => child.pid && child.exitCode === null && child.signalCode === null;
  let stopRequested = false;

  // SIGTERM forcibly terminates a Windows child. Exercise the CLI's orderly
  // shutdown and require a clean process exit, not merely a successful IPC send.
  async function withdraw() {
    if (!running() || !child.connected) throw new Error('RAM worker IPC is not connected');
    stopRequested = true;
    const timeout = Promise.withResolvers();
    const deadline = setTimeout(() => timeout.reject(new Error('RAM worker withdrawal timed out')), 7_500);
    try {
      const sent = new Promise((resolve, reject) => {
        child.send({ type: 'gw-ram-stop' }, err => err ? reject(err) : resolve());
      });
      const [, { code, signal }] = await Promise.race([Promise.all([sent, closed]), timeout.promise]);
      if (code !== 0 || signal) throw new Error(`RAM worker withdrawal failed (${signal ?? code})`);
    } finally { clearTimeout(deadline); }
  }

  return {
    ready: ready.promise.finally(() => clearTimeout(timer)),
    withdraw,
    async crash() {
      if (!running() || !child.kill('SIGKILL')) throw new Error('RAM worker was not running at the crash point');
      await closed;
    },
    async close() {
      if (running() && !stopRequested) {
        try { await withdraw(); } catch { /* Only teardown may fall back to a forced exit. */ }
      }
      if (running()) child.kill('SIGKILL');
      await closed;
    },
  };
}

// Always await close() in a finally block (or register it with t.after).
export async function startRamNetwork({ mixed = false, memoryMb, maxRamMb } = {}) {
  const bin = enginePath();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gw-ram-'));
  const clients = [];
  const peers = [];
  let server, db, client, worker, workerId, coordinator;
  let port = 0;

  async function stopCoordinator() {
    try {
      await Promise.all(clients.splice(0).map(c => c.close()));
    } finally {
      if (server) {
        await new Promise(resolve => {
          server.close(resolve);
          server.closeAllConnections(); // Includes the worker's outstanding long poll.
        });
        server = undefined;
      }
      db?.close();
      db = undefined;
    }
  }

  async function close() {
    try { await Promise.all([worker?.close(), ...peers.map(peer => peer.close())]); }
    finally {
      try { await stopCoordinator(); }
      finally { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 }); }
    }
  }

  try {
    const { env, caPath, keys, keyPathForRequester } = provision(dir);
    if (mixed) env.GW_REQUIRE_SIGNED_WORKERS = '1';
    const ca = fs.readFileSync(caPath);
    const creds = path.join(dir, 'worker.json');
    function clientFor({ keyId: id = keyId, jobId: job = jobId } = {}) {
      const c = createRamClient({ coordinator, ca, keyId: id, privateKey: keys.get(id), jobId: job });
      clients.push(c);
      return c;
    }
    async function listen() {
      const cfg = loadConfig(env);
      db = openDb(env.GW_DB_PATH); // The same private temp DB across coordinator restarts.
      server = createServer({ db, cfg, env });
      await once(server.listen(port, '127.0.0.1'), 'listening');
      port = server.address().port;
      coordinator = `https://127.0.0.1:${port}`;
      client = clientFor();
    }
    async function startWorker() {
      if (worker) throw new Error('RAM worker already started');
      worker = launchWorker({ coordinator, caPath, creds, bin, register: !workerId, mixed, memoryMb, maxRamMb });
      const id = await worker.ready;
      if (workerId && id !== workerId) throw new Error('Worker identity changed on reconnect');
      workerId = id;
    }
    await listen();
    await startWorker();
    return {
      coordinator, caPath, keyPathForRequester, keyId, jobId, otherKeyId, otherJobId,
      workerId, capacityBytes: capacityMiB * 1024 ** 2, clientFor, startWorker, close,
      benchmarkEnv: {
        GW_COORDINATOR: coordinator, GW_TLS_CA: caPath, GW_RAM_PRIVATE_KEY: keyPathForRequester,
        GW_RAM_KEY_ID: keyId, GW_RAM_JOB_ID: jobId, GW_RAM_WORKER_ID: workerId,
      },
      get server() { return server; },
      get db() { return db; },
      get client() { return client; },
      addProvider() {
        const creds = path.join(dir, `peer-${peers.length + 1}.json`);
        const peer = launchWorker({ coordinator, caPath, creds, bin, register: true });
        peers.push(peer); // Track before readiness so failed startups are cleaned up too.
        return peer.ready;
      },
      telemetry(id = workerId) {
        const row = db.prepare('SELECT telemetry FROM ram_providers WHERE worker_id=?').get(id);
        return JSON.parse(row.telemetry);
      },
      allocationStatus(id) {
        return db.prepare('SELECT status FROM ram_allocations WHERE allocation_id=?').get(id)?.status;
      },
      async crashWorker() {
        await worker.crash();
        worker = undefined;
      },
      async withdrawWorker() {
        await worker.withdraw();
        worker = undefined;
      },
      async restartCoordinator() {
        await stopCoordinator();
        await listen(); // Same origin and persistent database, new server and clients.
      },
    };
  } catch (error) {
    await close();
    throw error;
  }
}
