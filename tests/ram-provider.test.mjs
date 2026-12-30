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
