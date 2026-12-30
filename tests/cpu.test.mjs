import { test } from 'node:test';
import assert from 'node:assert/strict';
import { detectCpu, cpuUtilization, availableCapacity } from '../src/cpu.mjs';
import { nodeProfile, chooseBackend, rankNodes } from '../src/scheduler.mjs';

test('cpu: detectCpu returns normalized fields', async () => {
  const cpu = await detectCpu();
  assert.ok(['linux', 'darwin', 'win32'].includes(cpu.platform));
  assert.ok(typeof cpu.manufacturer === 'string');
  assert.ok(cpu.physicalCores >= 1);
  assert.ok(cpu.logicalThreads >= 1);
  assert.ok(cpu.ramMb >= 0);
  assert.ok(Array.isArray(cpu.capabilities));
});

test('cpu: utilization returns busyPct', () => {
  const u = cpuUtilization();
  assert.ok(typeof u.busyPct === 'number');
  assert.ok(u.busyPct >= 0 && u.busyPct <= 100);
});

test('cpu: availableCapacity is 0..1', async () => {
  const cpu = await detectCpu();
  const u = cpuUtilization();
  const c = availableCapacity(cpu, u);
  assert.ok(c >= 0 && c <= 1);
});

test('scheduler: nodeProfile includes cpu and backends', async () => {
  const p = await nodeProfile();
  assert.ok(p.cpu);
  assert.ok(Array.isArray(p.gpus));
  assert.ok(p.backends.includes('cpu'));
  assert.ok(typeof p.capacity === 'number');
});

test('scheduler: chooseBackend for cpu task', async () => {
  const p = await nodeProfile();
  const b = chooseBackend(p, { hardware: 'cpu', minCpuCores: 1 });
  assert.equal(b, 'cpu');
});

test('scheduler: rankNodes returns sorted', async () => {
  const p = await nodeProfile();
  const nodes = [{ id: 'n1', profile: p }];
  const ranked = rankNodes(nodes, { hardware: 'cpu' });
  assert.equal(ranked.length, 1);
  assert.equal(ranked[0].backend, 'cpu');
});
