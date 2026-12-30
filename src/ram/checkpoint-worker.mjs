// Checkpoint I/O stays in the supervisor. Compute-only workers need neither
// provider capacity nor an engine, but must pin enrollment and every JSON call.
import { X509Certificate } from 'node:crypto';
import { request } from 'node:https';
import { sha256CheckpointIterations } from '../jobs.mjs';
import { dockerAvailable, runSandboxed } from '../sandbox.mjs';

export function checkpointWorkerFetch(coordinator, ca) {
  if (process.argv.some(arg => /^--(?:tls-)?insecure(?:=|$)/.test(arg)) ||
      /^(1|true|yes|on)$/i.test(process.env.GW_TLS_INSECURE?.trim()) ||
      /^(0|false)$/i.test(process.env.NODE_TLS_REJECT_UNAUTHORIZED?.trim())) {
    throw new Error('RAM checkpoints require verified TLS; insecure mode is forbidden');
  }
  if (typeof coordinator !== 'string' || !/^https:\/\/[^/?#@\\\s]+\/?$/i.test(coordinator) || !URL.canParse(coordinator)) {
    throw new Error('RAM checkpoints require an HTTPS origin');
  }
  if (!Buffer.isBuffer(ca) || !ca.includes('-----BEGIN CERTIFICATE-----')) {
    throw new Error('RAM checkpoints require --ca or GW_TLS_CA (PEM certificate)');
  }
  new X509Certificate(ca);
  const origin = new URL(coordinator).origin;
  return async (url, { method, headers, body }) => {
    const dest = new URL(url);
    if (dest.origin !== origin || dest.username || dest.password || !dest.pathname.startsWith('/api/workers/')) {
      throw new Error('Unexpected checkpoint worker endpoint');
    }
    const res = await new Promise((resolve, reject) => {
      const req = request(dest, {
        method, headers, ca, rejectUnauthorized: true, minVersion: 'TLSv1.2', signal: AbortSignal.timeout(10_000),
      }, resolve);
      req.on('error', reject);
      req.end(body);
    });
    if (res.statusCode < 200 || res.statusCode >= 300) {
      res.destroy(); // Never follow a redirect or echo a coordinator's error body.
      throw new Error(`Worker request failed (HTTP ${res.statusCode})`);
    }
    const chunks = [];
    let length = 0;
    for await (const chunk of res) {
      length += chunk.length;
      if (length > 1_000_000) throw new Error('Worker response exceeds limit');
      chunks.push(chunk);
    }
    return new Response(Buffer.concat(chunks, length), { status: res.statusCode });
  };
}

export async function openCheckpointWorker({ coordinator, ca, privateKey, workerId, runnerPath, memoryMb, timeoutMs, log }) {
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 0x7fffffff) {
    throw new Error('Invalid checkpoint task timeout');
  }
  // Resolve the cached Docker probe before taking a task lease. The two runners
  // and both optional transfers then share a single monotonic time budget.
  if (process.env.GW_USE_DOCKER !== '0') dockerAvailable();
  const { createRamTransport } = await import('./transport.mjs');
  const transport = createRamTransport({ coordinator, ca, privateKey });
  const path = `/api/ram/v1/worker/${workerId}/checkpoint`;

  async function execute({ task, job }, ordinary) {
    const { id: taskId, attempt } = task;
    const iterations = sha256CheckpointIterations(job.spec);
    if (!iterations || !['compute', 'hash'].includes(job.category) || task.unit !== 0 || task.replica !== 0 ||
        task.tiebreak || (job.units ?? 1) !== 1 || (job.replicas ?? 1) !== 1) return ordinary();

    const deadline = performance.now() + timeoutMs;
    function remaining() {
      const ms = Math.floor(deadline - performance.now());
      if (ms < 1) throw new Error('Checkpoint task timed out');
      return ms;
    }
    // Leave most of the budget for compute if the checkpoint service stalls.
    const transfer = (header, bytes) => transport.post(path, header, bytes, {
      timeoutMs: Math.max(1, Math.min(5_000, Math.floor(remaining() / 4))),
    });
    function run(sha256Slice) {
      const spec = { op: 'sha256_iter', input: job.spec.input, iterations };
      return runSandboxed({
        runnerPath, memoryMb, timeoutMs: remaining(), allowNetwork: false,
        payload: { job: { category: job.category, spec }, sha256Slice },
      });
    }

    // The authenticated coordinator checks the pinned generation and digest.
    // Never use state from a claim, job spec, error body or malformed reply.
    let loaded;
    try { loaded = await transfer({ op: 'checkpointLoad', taskId, attempt }); }
    catch { /* Recompute without exposing a transport error or its payload. */ }
    const progress = loaded?.result?.progress;
    if (loaded?.result?.loaded === true && Number.isSafeInteger(progress) && progress > 0 &&
        progress < iterations && loaded.bytes.length === 32) {
      log(`RAM checkpoint restored ${taskId} ${progress}`);
      return run({ phase: 'suffix', progress, stateHex: loaded.bytes.toString('hex') });
    }
    const miss = loaded?.result?.loaded === false && loaded.bytes.length === 0;
    if (!miss || attempt > 1) log(`RAM checkpoint unavailable ${taskId}; recomputing from zero`);
    if (!miss) return run();

    const halfway = Math.floor(iterations / 2);
    const prefix = await run({ phase: 'prefix', progress: halfway });
    if (prefix?.progress !== halfway || typeof prefix.stateHex !== 'string' || !/^[a-f0-9]{64}$/.test(prefix.stateHex)) {
      throw new Error('Invalid checkpoint runner output');
    }
    let saved = false;
    try {
      const ack = await transfer({ op: 'checkpointSave', taskId, attempt, progress: halfway }, Buffer.from(prefix.stateHex, 'hex'));
      saved = ack.result?.saved === true && ack.result.progress === halfway && ack.bytes.length === 0;
    } catch { /* The local prefix is still valid, even if publication failed. */ }
    log(saved ? `RAM checkpoint saved ${taskId} ${halfway}` : `RAM checkpoint save unavailable ${taskId}; finishing locally`);
    return run({ phase: 'suffix', progress: halfway, stateHex: prefix.stateHex });
  }

  return { execute, close: transport.close };
}
