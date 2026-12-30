import { before, test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { startRamEngine } from '../../src/ram/engine.mjs';
import { MAX_FRAME, encodeFrame, decodeFrame } from '../../src/ram/wire.mjs';

const root = resolve(import.meta.dirname, '../..');
const binary = process.platform === 'win32' ? 'gw-ram-engine.exe' : 'gw-ram-engine';
const bin = process.env.GW_RAM_BIN ? resolve(process.env.GW_RAM_BIN) : resolve(root, 'ram/target/debug', binary);
const capacityBytes = 1024 * 1024;

before(() => {
  if (!process.env.GW_RAM_BIN && !existsSync(bin)) {
    execFileSync('cargo', ['build', '--manifest-path', 'ram/Cargo.toml', '--locked'], { cwd: root, stdio: 'inherit' });
  }
  assert.ok(existsSync(bin), `Missing RAM engine: ${bin}`);
});

async function launch(t, limits = {}) {
  const bootId = randomUUID();
  const engine = await startRamEngine({ bin, bootId, capacityBytes, minFreeBytes: 0, maxPressurePct: 100, ...limits });
  t.after(() => engine.close());
  async function send(command) {
    const { header, bytes } = await engine.request(command);
    assert.equal(header.bootId, bootId);
    assert.equal(header.commandId, command.commandId);
    assert.equal(bytes.length, 0);
    return header;
  }
  return { engine, bootId, send };
}

function reserve(bootId, bytes = 4096) {
  const ttlMs = 60_000;
  return {
    op: 'reserve', bootId, commandId: randomUUID(), requestId: randomUUID(), workerId: 'worker_1',
    jobId: 'job_1', principal: 'alice', allocationId: randomUUID(), leaseVersion: 1,
    bytes, ttlMs, expiresAt: Date.now() + ttlMs,
  };
}

test('RAM engine reports host telemetry and fails closed after unexpected exit', { timeout: 15_000 }, async t => {
  const { engine, bootId, send } = await launch(t);
  const stats = () => send({ op: 'stats', bootId, commandId: randomUUID() });
  const { ok, telemetry: m } = await stats();
  assert.equal(ok, true);
  assert.equal(m.capacityBytes, capacityBytes);
  assert.equal(m.reservedBytes, 0);
  assert.ok(m.contributableBytes >= 0 && m.contributableBytes <= capacityBytes);
  for (const key of ['totalBytes', 'availableBytes', 'hostUsedBytes', 'sampledAt', 'pressurePct']) {
    assert.ok(Number.isSafeInteger(m[key]) && m[key] >= 0, key);
  }
  assert.ok(m.swapUsedBytes === null || (Number.isSafeInteger(m.swapUsedBytes) && m.swapUsedBytes >= 0));

  assert.ok(engine.pid > 0 && engine.pid !== process.pid);
  process.kill(engine.pid, 'SIGKILL');
  const { code, signal } = await engine.exited;
  assert.ok(signal || code !== 0);
  await assert.rejects(stats(), /closed/);
});

test('RAM engine deduplicates delivery and caps reserved bytes and live allocations independently', async t => {
  const { bootId, send } = await launch(t, { maxAllocations: 2 });
  const command = reserve(bootId);
  const first = await send(command);
  assert.equal(first.ok, true, first.error);
  assert.equal(first.result.allocationId, command.allocationId);
  const replay = await send(command);
  assert.equal(replay.ok, true);
  assert.deepEqual(replay.result, first.result);
  assert.equal(replay.telemetry.reservedBytes, command.bytes);

  const overBytes = await send(reserve(bootId, capacityBytes));
  assert.equal(overBytes.ok, false);
  assert.equal(overBytes.code, 'CAPACITY');
  assert.equal(overBytes.telemetry.reservedBytes, command.bytes);
  assert.equal((await send(reserve(bootId))).ok, true);
  const overCount = await send(reserve(bootId));
  assert.equal(overCount.ok, false);
  assert.equal(overCount.code, 'CAPACITY');
  assert.equal(overCount.telemetry.reservedBytes, 2 * command.bytes);
});

test('RAM engine denies cross-principal release without disturbing the owner lease', async t => {
  const { bootId, send } = await launch(t);
  const lease = reserve(bootId);
  assert.equal((await send(lease)).ok, true);
  const release = principal => send({
    op: 'release', principal, bootId, jobId: lease.jobId, commandId: randomUUID(), requestId: randomUUID(),
    allocationId: lease.allocationId, leaseVersion: lease.leaseVersion,
  });
  const denied = await release('bob');
  assert.equal(denied.ok, false);
  assert.equal(denied.telemetry.reservedBytes, lease.bytes);
  const released = await release(lease.principal);
  assert.equal(released.ok, true);
  assert.equal(released.telemetry.reservedBytes, 0);
});

test('RAM engine rejects a stale boot at the native IPC boundary', () => {
  // The Node wrapper rejects a mismatched boot before writing it to the child.
  const stale = reserve(randomUUID());
  const output = execFileSync(bin, [
    '--boot-id', randomUUID(), '--capacity-bytes', String(capacityBytes), '--min-free-bytes', '0', '--max-pressure-pct', '100',
  ], { input: encodeFrame(stale), env: { GW_NO_NETWORK: '1' }, maxBuffer: MAX_FRAME, timeout: 5000, windowsHide: true });
  const { header } = decodeFrame(output);
  assert.equal(header.commandId, stale.commandId);
  assert.equal(header.ok, false);
  assert.equal(header.code, 'STALE');
  assert.equal(header.telemetry.reservedBytes, 0);
});

test('RAM engine minimum-free policy blocks new reservations without consuming host memory', async t => {
  const { bootId, send } = await launch(t, { minFreeBytes: Number.MAX_SAFE_INTEGER });
  const denied = await send(reserve(bootId));
  assert.equal(denied.ok, false);
  assert.equal(denied.code, 'PRESSURE');
  assert.equal(denied.telemetry.pressure, true);
  assert.equal(denied.telemetry.contributableBytes, 0);
  assert.equal(denied.telemetry.reservedBytes, 0);
});
