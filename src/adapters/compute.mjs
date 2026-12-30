// ComputeWorkerAdapter, ComputeSchedulerAdapter and SandboxAdapter.
import { OPS } from '../jobs.mjs';
import { executeAssignment } from '../worker.mjs';
import * as network from '../network.mjs';

// Wraps a worker instance from src/worker.mjs (createWorker) or a test double.
export function createComputeWorkerAdapter(worker) {
  if (!worker || typeof worker.start !== 'function') throw new Error('createComputeWorkerAdapter needs a worker instance');
  return {
    meta: { name: 'computeWorker', implementation: 'golden-worker', available: true, notes: 'Local worker runtime: claim, execute in child process, report, stop.' },
    state() { return { ...(worker.state || {}) }; },
    start() { return worker.start(); },
    async stop() { return worker.stop?.(); },
    pause() { return worker.pause?.(); },
    resume() { return worker.resume?.(); },
  };
}

export function createComputeSchedulerAdapter({ db, cfg }) {
  return {
    meta: { name: 'computeScheduler', implementation: 'golden-network', available: true, notes: 'Wraps src/network.mjs: quote, escrow submit, claim, verify, settle.' },
    demand(now = Date.now()) { return network.demandSnapshot(db, now); },
    quote(request, now = Date.now()) { return network.quoteJob(db, request, now); },
    submit(request, { requester = cfg.defaultUser, now = Date.now() } = {}) { return network.submitJob(db, { ...request, requester }, cfg, now); },
    getJob(jobId) { return network.getJob(db, jobId); },
    listJobs(options = {}) { return network.listJobs(db, options); },
    cancel(jobId, requester = cfg.defaultUser, now = Date.now()) { return network.cancelJob(db, jobId, requester, now); },
    marketplace(now = Date.now()) { return network.marketplace(db, now); },
    // Lower-level network operations used by the worker protocol.
    registerWorker(input, now = Date.now()) { return network.registerWorker(db, input, cfg, now); },
    claimTask(workerId, token, now = Date.now()) { return network.claimTask(db, workerId, token, cfg, now); },
    completeTask(workerId, token, taskId, payload, now = Date.now()) { return network.completeTask(db, workerId, token, taskId, payload, cfg, now); },
    sweep(now = Date.now()) { return network.sweep(db, now, cfg); },
  };
}

// SandboxAdapter for the current whitelist sandbox: a child process that runs one
// built-in deterministic operation with a memory cap and a hard timeout.
export function createWhitelistedSandboxAdapter({ memoryMb = 256, timeoutMs = 30000, env = process.env } = {}) {
  return {
    meta: {
      name: 'sandbox', implementation: 'child-process-whitelist', available: true,
      notes: 'No arbitrary code. Only built-in pure operations in src/jobs.mjs. OS-level isolation (gVisor/Firecracker/Wasmtime) is planned for arbitrary workloads.',
    },
    describe() {
      return { kind: 'child-process-whitelist', ops: [...OPS], memoryMb, timeoutMs, network: 'denied (no fetch for whitelisted ops)', filesystem: 'no task-provided paths' };
    },
    async run({ task, job } = {}) {
      if (!job || !job.spec) throw new Error('sandbox.run needs { task, job: { category, spec } }');
      return executeAssignment({ task: task || { id: 'local' }, job }, { memoryMb, timeoutMs, env });
    },
  };
}
