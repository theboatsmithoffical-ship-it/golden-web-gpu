import { test } from 'node:test';
import assert from 'node:assert/strict';
import { detectGpus, detectNode, primaryGpu } from '../src/gpu.mjs';

test('gpu: detectGpus returns an array', async () => {
  const gpus = await detectGpus();
  assert.ok(Array.isArray(gpus));
});

test('gpu: detectNode returns normalized fields', async () => {
  const node = await detectNode();
  assert.ok(typeof node.hostname === 'string');
  assert.ok(Number.isInteger(node.cpuCores) && node.cpuCores >= 1);
  assert.ok(Number.isInteger(node.ramMb) && node.ramMb >= 0);
  assert.ok(Array.isArray(node.gpus));
  assert.ok(Array.isArray(node.backends) && node.backends.includes('cpu'));
});

test('gpu: primaryGpu picks largest vram', () => {
  const gpus = [
    { vendor: 'nvidia', model: 'a', vramMb: 8000, backend: 'cuda' },
    { vendor: 'amd', model: 'b', vramMb: 16000, backend: 'rocm' },
  ];
  const p = primaryGpu(gpus);
  assert.equal(p.model, 'b');
  assert.equal(primaryGpu([]), null);
});
