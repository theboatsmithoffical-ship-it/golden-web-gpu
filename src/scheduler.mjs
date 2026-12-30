// Unified resource scheduler for Golden Web.
//
// Combines CPU and GPU capabilities into one scheduling decision. Does not
// duplicate the GPU system; it consumes the capability objects produced by
// src/cpu.mjs and src/gpu.mjs and the worker registry in src/network.mjs.

import { detectCpu, cpuUtilization, availableCapacity } from './cpu.mjs';
import { detectGpus } from './gpu.mjs';
import { mibBytes, taskResources } from './ram/admission.mjs';

export const WORKER_TTL_MS = 30_000;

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

// Both local discovery and coordinator workerProfile snapshots use this gate.
// Every backend needs host cores and local RAM, even a dedicated GPU job.
export function chooseBackend(profile, task = {}, now = Date.now()) {
  if (!profile || profile.online === false || profile.pressure ||
      (profile.status !== undefined && profile.status !== 'online') ||
      (profile.lastSeen !== undefined && now - profile.lastSeen > WORKER_TTL_MS) ||
      (profile.freshUntil !== undefined && now >= profile.freshUntil) ||
      (profile.capacity !== undefined && !(profile.capacity > 0)) ||
      (profile.activeTasks ?? 0) >= profile.maxConcurrent ||
      (task.category && profile.categories && !profile.categories.includes(task.category))) return null;

  const need = taskResources(task, profile.runnerBytes);
  const cores = profile.cpu?.physicalCores ?? profile.cpuCores;
  const local = profile.localBytes ?? mibBytes(profile.utilization?.freeRamMb ??
    profile.cpu?.freeRamMb ?? profile.cpu?.ramMb ?? profile.ramMb ?? 0);
  if (!need || !(cores >= need.cores) || !Number.isSafeInteger(local) || local < need.localBytes) return null;
  if (!need.vramBytes) return 'cpu';

  // Fit one device, never the sum of several boards or shared host memory.
  const devices = profile.gpus?.length ? profile.gpus : [profile];
  const fits = devices.some(gpu => mibBytes(gpu?.vramMb) - (profile.vramCommittedBytes ?? 0) >= need.vramBytes);
  if (!fits) return null;
  return task.hardware === 'cpu+gpu' ? 'cpu+gpu' : 'gpu';
}

// Rank nodes for a task by available capacity and fit.
export function rankNodes(nodes, task = {}, now = Date.now()) {
  const scored = [];
  for (const n of nodes) {
    const backend = chooseBackend(n.profile || n, task, now);
    if (!backend) continue;
    const cap = (n.profile || n).capacity ?? 0;
    scored.push({ node: n, backend, score: cap });
  }
  scored.sort((a, b) => b.score - a.score);
  return scored;
}
