// Unified resource scheduler for Golden Web.
//
// Combines CPU and GPU capabilities into one scheduling decision. Does not
// duplicate the GPU system; it consumes the capability objects produced by
// src/cpu.mjs and src/gpu.mjs and the worker registry in src/network.mjs.

import { detectCpu, cpuUtilization, availableCapacity } from './cpu.mjs';
import { detectGpus } from './gpu.mjs';

// Build a unified resource profile for a node.
export async function nodeProfile() {
  const [cpu, gpus] = await Promise.all([detectCpu(), detectGpus()]);
  const util = cpuUtilization();
  return {
    cpu,
    gpus,
    utilization: util,
    capacity: availableCapacity(cpu, util),
    backends: [...new Set(['cpu', ...gpus.map((g) => g.backend)])],
  };
}

// Decide where to run a task: 'cpu', 'gpu', 'cpu+gpu', or null if no fit.
// task: { category, hardware, minCpuCores, minVramMb, minRamMb, requireGpu }
export function chooseBackend(profile, task = {}) {
  const t = task || {};
  const cpuOk = (profile.cpu.physicalCores || 0) >= (t.minCpuCores || 1);
  const ramOk = (profile.cpu.freeRamMb || 0) >= (t.minRamMb || 0);
  const gpu = profile.gpus.find((g) => (g.vramMb || 0) >= (t.minVramMb || 0));
  const gpuOk = !!gpu;

  if (t.hardware === 'gpu') return gpuOk ? 'gpu' : null;
  if (t.hardware === 'cpu+gpu') return (cpuOk && ramOk && gpuOk) ? 'cpu+gpu' : null;
  if (t.requireGpu) return gpuOk ? 'gpu' : null;
  // Prefer local CPU when network cost exceeds benefit (small tasks).
  if (t.small || t.units === 1) return (cpuOk && ramOk) ? 'cpu' : null;
  if (cpuOk && ramOk) return 'cpu';
  if (gpuOk) return 'gpu';
  return null;
}

// Rank nodes for a task by available capacity and fit.
export function rankNodes(nodes, task = {}) {
  const scored = [];
  for (const n of nodes) {
    const backend = chooseBackend(n.profile || n, task);
    if (!backend) continue;
    const cap = (n.profile || n).capacity ?? 0;
    scored.push({ node: n, backend, score: cap });
  }
  scored.sort((a, b) => b.score - a.score);
  return scored;
}
