import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { generateKeyPairSync } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { rootCertificates } from 'node:tls';
import { readRamOptions } from '../src/ram/provider.mjs';
import { createRamRelay } from '../src/ram/relay.mjs';
import { createWorker } from '../src/worker.mjs';

const coordinator = 'https://127.0.0.1:1';
const worker = path.resolve(import.meta.dirname, '../src/worker.mjs');
const privateKey = () => generateKeyPairSync('ed25519').privateKey.export({ type: 'pkcs8', format: 'pem' });

// Only local preflight is exercised. A bundled Node trust root suffices.
function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gw-ram-provider-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const ca = path.join(dir, 'ca.pem');
  fs.writeFileSync(ca, rootCertificates[0]);
  return { dir, env: { GW_COORDINATOR: coordinator, GW_TLS_CA: ca, GW_RAM_BIN: process.execPath, GW_RAM_MB: '64' } };
}

test('RAM contribution requires both local opt-in and a separate explicit cap', () => {
  assert.equal(readRamOptions([], {}), null);
  assert.equal(readRamOptions(['--ram-mb', '8'], { GW_RAM_MB: '16' }), null);
  assert.throws(() => readRamOptions(['--ram-only'], {}), /requires --ram/);
  const env = { GW_COORDINATOR: coordinator };
  assert.throws(() => readRamOptions(['--ram', '--max-ram-mb', '512'], env), /--ram-mb/);
  assert.throws(() => readRamOptions([], { ...env, GW_RAM_ENABLED: '1' }), /--ram-mb/);
});

test('RAM owner limits reject malformed, unsafe, and ambiguous values', t => {
  const { env } = fixture(t);
  for (const [flag, value] of [
    ['--ram-mb', '0'], ['--ram-mb', '1.5'], ['--ram-mb', '8589934592'],
    ['--ram-min-free-mb', '-1'], ['--ram-max-percent', '101'], ['--ram-max-allocations', '0'],
    ['--ram-max-pressure-pct', '0'], ['--ram-max-lifetime-ms', 'NaN'],
  ]) {
    assert.throws(() => readRamOptions(['--ram', flag, value], env), new RegExp(flag));
  }
  assert.throws(() => readRamOptions(['--ram', '--ram-mb', '8', '--ram-mb', '16'], env), /--ram-mb/);
  assert.throws(() => readRamOptions(['--ram', '--ram-mb', '--ram-only'], env), /--ram-mb/);
});

test('RAM CLI overrides environment limits and converts MiB to exact bytes', t => {
  const { env } = fixture(t);
  env.GW_RAM_ENABLED = '1';
  const defaults = readRamOptions([], env);
  assert.equal(defaults.capacityBytes, 64 * 1024 ** 2);
  assert.equal(defaults.minFreeBytes, 512 * 1024 ** 2);
  const config = readRamOptions([
    '--ram-only', '--ram-mb', '7', '--ram-min-free-mb', '0', '--ram-max-percent', '25',
    '--ram-max-allocations', '3', '--ram-max-pressure-pct', '80', '--ram-max-lifetime-ms', '60000',
  ], { ...env, GW_RAM_MIN_FREE_MB: '100', GW_RAM_MAX_PERCENT: '50' });
  assert.equal(config.only, true);
  assert.equal(config.capacityBytes, 7 * 1024 ** 2);
  assert.equal(config.minFreeBytes, 0);
  assert.equal(config.maxPercent, 25);
  assert.equal(config.maxAllocations, 3);
  assert.equal(config.maxPressurePct, 80);
  assert.equal(config.maxLifetimeMs, 60000);
});

test('RAM CLI checks runner and total owner limits independently before enrollment', t => {
  const { dir, env } = fixture(t);
  const mib = 1024 ** 2;
  function status(flags, error) {
    const child = spawnSync(process.execPath, [worker, '--ram', '--ram-mb', '32', '--status', ...flags], {
      cwd: dir, env: { SystemRoot: process.env.SystemRoot, ...env }, encoding: 'utf8', timeout: 10_000,
    });
    assert.ifError(child.error);
    assert.equal(child.status, error ? 1 : 0, child.stderr);
    if (error) return assert.match(child.stderr, error);
    const { runnerBytes, maxRamBytes } = JSON.parse(child.stdout).ram;
    return [runnerBytes, maxRamBytes];
  }
  assert.deepEqual(status([]), [512 * mib, 2048 * mib]);
  assert.deepEqual(status(['--memory-mb', '1', '--max-ram-mb', '80']), [64 * mib, 80 * mib]);
  assert.deepEqual(status(['--ram-only', '--max-ram-mb', '32']), [0, 32 * mib]);
  status(['--memory-mb', '1', '--max-ram-mb', '63'], /--max-ram-mb/);
  status(['--ram-only', '--max-ram-mb', '31'], /--max-ram-mb/);
  for (const flags of [['--memory-mb', '0'], ['--memory-mb', '1.5'], ['--max-ram-mb', '8589934592'],
    ['--memory-mb', '128', '--memory-mb', '64'], ['--max-ram-mb'], ['--max-ram-mb=80']]) {
    status(flags, /--(?:memory|max-ram)-mb/);
  }
});

test('RAM enrollment refuses insecure settings and non-origin coordinator URLs', t => {
  const { env } = fixture(t);
  for (const url of ['http://localhost', 'https://user@localhost', 'https://localhost/path', 'https://localhost?q=1']) {
    assert.throws(() => readRamOptions(['--ram', '--coordinator', url], env), /HTTPS origin/);
  }
  assert.throws(() => readRamOptions(['--ram', '--insecure'], env), /insecure/);
  for (const override of [{ GW_TLS_INSECURE: 'true' }, { NODE_TLS_REJECT_UNAUTHORIZED: '0' }]) {
    assert.throws(() => readRamOptions(['--ram'], { ...env, ...override }), /insecure/);
  }
});

test('worker CLI rejects another origin even with --register and never falls back to a cached token', t => {
  const { dir, env } = fixture(t);
  const creds = path.join(dir, 'worker.json');
  function rejected(identity, flags, reason) {
    const original = JSON.stringify({ workerId: 'w_test', ...identity });
    fs.writeFileSync(creds, original, { mode: 0o600 });
    const child = spawnSync(process.execPath, [worker, '--ram', '--ram-only', '--creds', creds, ...flags], {
      env: { SystemRoot: process.env.SystemRoot, ...env }, encoding: 'utf8', timeout: 10_000,
    });
    assert.ifError(child.error);
    assert.equal(child.status, 1, child.stderr);
    assert.match(child.stderr, reason);
    assert.doesNotMatch(child.stdout, /Registered worker|RAM provider .* ready/);
    assert.equal(fs.readFileSync(creds, 'utf8'), original);
  }
  const foreign = { coordinator: 'https://127.0.0.1:2', privateKey: privateKey() };
  rejected(foreign, [], /another coordinator origin/);
  rejected(foreign, ['--register'], /another coordinator origin/);
  rejected({ coordinator, token: 'legacy' }, [], /Ed25519 private key/);
});

test('an invalid engine path or a child exiting before stats cannot start a provider', async t => {
  const { dir, env } = fixture(t);
  assert.throws(() => readRamOptions(['--ram', '--ram-bin', dir], env), /executable file/);
  // Node exits on the unknown engine flags; no native build or coordinator needed.
  const relay = createRamRelay({ ...readRamOptions(['--ram'], env), workerId: 'w_test', privateKey: privateKey() });
  t.after(() => relay.stop());
  await assert.rejects(relay.start(), /RAM engine/);
  assert.equal(relay.status().running, false);
  assert.equal(relay.status().telemetry, null);
});

// Stand in for the two outbound APIs to exercise owner control without a
// coordinator or sidecar. Completion represents both child exit and signed bye.
function ownerSession({ holdStop, holdHeartbeat } = {}) {
  const events = [];
  const ready = Promise.withResolvers();
  const heartbeat = Promise.withResolvers();
  const finished = Promise.withResolvers();
  let running = false;
  const ram = {
    coordinator, only: !holdHeartbeat, capacityBytes: 8 * 1024 ** 2,
    async fetchImpl(url, { body }) {
      if (url.endsWith('/heartbeat')) {
        heartbeat.resolve();
        await holdHeartbeat;
        return Response.json({ ok: true });
      }
      assert.ok(url.endsWith('/status'));
      const { status } = JSON.parse(body);
      events.push(status);
      return Response.json({ ok: true, status });
    },
    createRelay: () => ({
      async start() { events.push('start'); running = true; },
      async stop() {
        events.push('withdraw');
        running = false;
        await holdStop;
        finished.resolve(null);
      },
      status: () => ({ running }),
      done: finished.promise,
    }),
  };
  const host = createWorker({ coordinator, workerId: 'w_test', privateKey: privateKey(), ram, onRamReady: ready.resolve });
  return { host, events, ready: ready.promise, heartbeat: heartbeat.promise };
}

test('RAM-only shutdown waits for local reclamation and bye before final compute status', async () => {
  const cleanup = Promise.withResolvers();
  const { host, ready, events } = ownerSession({ holdStop: cleanup.promise });
  const run = host.start();
  await ready;
  const stop = host.stop();
  assert.deepEqual(events, ['paused', 'start', 'withdraw']);
  assert.equal(host.hostStatus().ram.running, false);
  cleanup.resolve();
  await Promise.all([stop, run]);
  assert.deepEqual(events, ['paused', 'start', 'withdraw', 'stopped']);
});

test('pause, disconnect and host limit reductions end the boot; resume does not re-opt in', async () => {
  for (const withdraw of [host => host.pause(), host => host.disconnect(), host => host.setLimits({ maxRamMb: 4 })]) {
    const { host, ready, events } = ownerSession();
    const run = host.start();
    await ready;
    await withdraw(host);
    host.resume();
    await run;
    assert.equal(host.hostStatus().ram.restartRequired, true);
    assert.deepEqual(events, ['paused', 'start', 'withdraw']);
  }
});

test('a host cap below the offer or a pause during startup prevents hello', async () => {
  for (const capped of [true, false]) {
    const { host, events } = ownerSession();
    if (capped) host.setLimits({ maxRamMb: 1 });
    const run = host.start();
    if (!capped) { host.pause(); host.resume(); }
    await run;
    assert.deepEqual(events, ['paused']);
  }
});

test('schedule expiry withdraws RAM even while the compute heartbeat is blocked', async t => {
  const now = new Date(2026, 0, 2, 12, 0, 59, 500).getTime();
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now });
  const pending = Promise.withResolvers();
  const { host, heartbeat, events } = ownerSession({ holdHeartbeat: pending.promise });
  host.setLimits({ schedule: { start: '12:00', end: '12:00' } });
  const run = host.start();
  await heartbeat;
  assert.equal(host.hostStatus().ram.running, true);
  t.mock.timers.tick(500);
  assert.equal(host.hostStatus().withinSchedule, false);
  assert.equal(host.hostStatus().ram.running, false);
  assert.deepEqual(events, ['online', 'start', 'withdraw']);
  await host.disconnect();
  pending.resolve();
  await run;
});
