// Golden Web Worker: detects hardware, registers, claims jobs, runs them in a
// child process, returns results. Users control every limit from the command line.
import os from 'node:os';
import tls from 'node:tls';
import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomUUID, sign as signPayload } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { detectGpus, primaryGpu } from './gpu.mjs';
import { createHostControls, runSandboxed } from './sandbox.mjs';
import { redactString } from './redact.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const RUNNER = path.join(HERE, 'job-runner.mjs');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export async function detectHardware() {
  const cpuCores = os.cpus()?.length || 1;
  const ramMb = Math.floor(os.totalmem() / (1024 * 1024));
  const gpus = await detectGpus();
  const primary = primaryGpu(gpus);
  return { cpuCores, ramMb, gpuModel: primary?.model || null, vramMb: primary?.vramMb || 0, gpus, hostname: os.hostname() };
}

export async function onlineCategories(env = process.env) {
  const cats = ['compute', 'hash', 'embedding'];
  const base = (env.OLLAMA_URL || 'http://127.0.0.1:11434').replace(/\/$/, '');
  try {
    const res = await fetch(`${base}/api/tags`, { signal: AbortSignal.timeout(1500) });
    if (res.ok) cats.push('inference');
  } catch { /* local model server not reachable */ }
  return cats;
}

export async function registerWorkerAt(coordinator, info, fetchImpl = fetch) {
  const res = await fetchImpl(`${coordinator.replace(/\/$/, '')}/api/workers/register`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(info),
  });
  if (!res.ok) throw new Error(`Registration failed (${res.status}): ${redactString(await res.text())}`);
  return res.json();
}

// Run one claimed assignment in a separate Node process with a memory cap and timeout.
export function executeAssignment(assignment, { memoryMb = 512, timeoutMs = 60000, env = process.env } = {}) {
  return runSandboxed({
    runnerPath: RUNNER,
    payload: { task: assignment.task, job: assignment.job },
    memoryMb,
    timeoutMs,
    // Network is disabled by default; allow it only for inference jobs that
    // need to reach a local model server.
    allowNetwork: assignment?.job?.category === 'inference',
    // Pass through only non-secret env the runner needs (e.g. OLLAMA_URL).
    env: env && env.OLLAMA_URL ? { OLLAMA_URL: env.OLLAMA_URL } : {},
  });
}

export function createWorker({ coordinator, workerId, token: initialToken, tokenExpiresAt: initialTokenExpiresAt = null, onTokenRotated = null, privateKey = null, pollMs = 300, maxTasks = Infinity, timeoutMs = 60000, memoryMb = 512, heartbeatMs = 10000, env = process.env, fetchImpl = fetch, log = () => {} }) {
  const base = coordinator.replace(/\/$/, '');
  let stopping = false;
  let token = initialToken;
  let tokenExpiresAt = initialTokenExpiresAt;
  let rotating = false;
  const ROTATE_LEAD_MS = 24 * 60 * 60 * 1000;
  const hostControls = createHostControls({ maxCpuPct: 50, maxConcurrent: 1 });
  const state = { tasksDone: 0, tasksFailed: 0, earningsMicro: 0, lastError: null, running: false };

  async function api(method, urlPath, body) {
    const rawBody = body === undefined ? '' : JSON.stringify(body);
    const headers = { 'content-type': 'application/json', 'x-gw-worker': workerId, authorization: `Bearer ${token}` };
    if (privateKey) {
      const ts = String(Date.now());
      const nonce = randomUUID();
      const pathOnly = urlPath.split('?')[0];
      const bodyHash = createHash('sha256').update(rawBody).digest('hex');
      const message = `${method.toUpperCase()}\n${pathOnly}\n${ts}\n${nonce}\n${bodyHash}`;
      headers['x-gw-ts'] = ts;
      headers['x-gw-nonce'] = nonce;
      headers['x-gw-sig'] = signPayload(null, Buffer.from(message), privateKey).toString('base64');
    }
    const res = await fetchImpl(`${base}${urlPath}`, {
      method,
      headers,
      body: body === undefined ? undefined : rawBody,
    });
    const text = await res.text();
    let json = null;
    try { json = text ? JSON.parse(text) : null; } catch { /* not json */ }
    if (!res.ok) throw new Error(redactString(json?.error || `HTTP ${res.status}`));
    return json;
  }

  async function maybeRotateToken() {
    if (!token || !tokenExpiresAt || rotating) return;
    if (Date.now() < Number(tokenExpiresAt) - ROTATE_LEAD_MS) return;
    rotating = true;
    try {
      const rotated = await api('POST', `/api/workers/${workerId}/token/rotate`, {});
      if (rotated?.token) {
        token = rotated.token;
        tokenExpiresAt = rotated.tokenExpiresAt ?? null;
        await onTokenRotated?.({ token, tokenExpiresAt });
      }
    } catch { /* keep the current token and retry on the next loop */ }
    finally { rotating = false; }
  }

  async function beat() {
    await api('POST', `/api/workers/${workerId}/heartbeat`, {});
  }

  async function runLoop() {
    state.running = true;
    let lastBeat = 0;
    try {
      while (!stopping && state.tasksDone + state.tasksFailed < maxTasks) {
        if (!hostControls.canAcceptWork()) { await sleep(pollMs); continue; }
        await maybeRotateToken();
        const now = Date.now();
        if (now - lastBeat >= heartbeatMs) {
          await beat(); lastBeat = now;
        }
        let assignment = null;
        try {
          assignment = (await api('POST', `/api/workers/${workerId}/claim`, {}))?.assignment || null;
        } catch (err) {
          state.lastError = String(err.message || err);
          await sleep(Math.max(1000, pollMs));
          continue;
        }
        if (!assignment) { await sleep(pollMs); continue; }
        state.lastError = null;
        const taskId = assignment.task.id;
        try {
          const out = await executeAssignment(assignment, { memoryMb, timeoutMs, env });
          const res = await api('POST', `/api/workers/${workerId}/tasks/${taskId}/result`, out);
          if (res?.accepted) { state.tasksDone++; state.earningsMicro += 0; }
          else state.tasksFailed++;
          log(`task ${taskId}: ${res?.accepted ? 'accepted' : 'rejected: ' + res?.reason}`);
        } catch (err) {
          state.tasksFailed++;
          state.lastError = String(err.message || err);
          try { await api('POST', `/api/workers/${workerId}/tasks/${taskId}/fail`, { reason: state.lastError }); } catch { /* lease will expire */ }
          log(`task ${taskId} failed: ${state.lastError}`);
        }
      }
    } finally {
      state.running = false;
    }
    return state;
  }

  let loopPromise = null;
  const start = () => {
    if (state.running) return loopPromise;
    stopping = false;
    hostControls.reconnect();
    loopPromise = runLoop();
    return loopPromise;
  };
  return {
    state,
    start,
    async stop() {
      stopping = true;
      hostControls.disconnect();
      try { await api('POST', `/api/workers/${workerId}/status`, { status: 'stopped' }); } catch { /* best effort */ }
    },
    pause() { hostControls.pause(); },
    resume() { hostControls.resume(); },
    disconnect() { hostControls.disconnect(); stopping = true; },
    reconnect() {
      hostControls.reconnect();
      stopping = false;
      if (!state.running) loopPromise = runLoop();
      return loopPromise;
    },
    hostStatus() { return hostControls.status(); },
    setLimits(l) { hostControls.setLimits(l); },
  };
}

// ---------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------
async function cli() {
  const args = process.argv.slice(2);
  const opt = (name, fallback) => {
    const i = args.indexOf(`--${name}`);
    return i >= 0 && args[i + 1] ? args[i + 1] : fallback;
  };
  const flag = (name) => args.includes(`--${name}`);
  // TLS trust for self-signed / custom-CA coordinators (local demos).
  const caArg = (() => { const i = args.indexOf('--ca'); return i >= 0 && args[i + 1] ? args[i + 1] : (process.env.GW_TLS_CA || ''); })();
  const insecure = flag('insecure') || process.env.GW_TLS_INSECURE === '1' || process.env.GW_TLS_INSECURE === 'true';
  if (caArg) {
    try {
      const raw = fs.readFileSync(path.resolve(caArg), 'utf8');
      const matches = raw.match(/-----BEGIN CERTIFICATE-----[\s\S]*?-----END CERTIFICATE-----/g) || [];
      const certs = matches.length ? matches : [raw];
      tls.setDefaultCACertificates([...tls.rootCertificates, ...certs]);
    } catch (e) { console.error('Failed to load CA file:', redactString(e.message)); process.exit(1); }
  }
  if (insecure) process.env.NODE_TLS_REJECT_UNAUTHORIZED = '0';
  const coordinator = opt('coordinator', process.env.GW_COORDINATOR || 'http://127.0.0.1:3000');
  const credsPath = opt('creds', path.resolve(process.cwd(), 'data', 'worker-creds.json'));
  let creds = null;
  if (!flag('register') && fs.existsSync(credsPath)) {
    try { creds = JSON.parse(fs.readFileSync(credsPath, 'utf8')); } catch { creds = null; }
  }
  if (!creds) {
    const hw = await detectHardware();
    const cats = opt('categories', '') ? opt('categories', '').split(',').map((s) => s.trim()).filter(Boolean) : await onlineCategories();
    const info = {
      name: opt('name', hw.hostname || 'worker'),
      cpuCores: hw.cpuCores,
      ramMb: hw.ramMb,
      gpuModel: hw.gpuModel,
      vramMb: hw.vramMb,
      gpus: hw.gpus,
      categories: cats,
      maxCpuPct: Number(opt('cpu-pct', 50)),
      maxConcurrent: Number(opt('max-concurrent', 1)),
    };
    const registered = await registerWorkerAt(coordinator, info);
    creds = { workerId: registered.id, token: registered.token, tokenExpiresAt: registered.tokenExpiresAt ?? null, privateKey: registered.privateKey, coordinator };
    fs.mkdirSync(path.dirname(credsPath), { recursive: true });
    fs.writeFileSync(credsPath, JSON.stringify(creds, null, 2), { mode: 0o600 });
    console.log(`Registered worker ${registered.id} (${info.name}); credentials saved to ${credsPath}`);
  }
  const worker = createWorker({
    coordinator,
    workerId: creds.workerId,
    token: creds.token,
    tokenExpiresAt: creds.tokenExpiresAt || null,
    onTokenRotated: (next) => {
      creds = { ...creds, ...next };
      try { fs.writeFileSync(credsPath, JSON.stringify(creds, null, 2), { mode: 0o600 }); } catch { /* keep running with the new token in memory */ }
    },
    privateKey: creds.privateKey || null,
    pollMs: Number(opt('poll-ms', 300)),
    maxTasks: flag('forever') ? Infinity : Number(opt('max-tasks', 0)) || Infinity,
    memoryMb: Number(opt('memory-mb', 512)),
    timeoutMs: Number(opt('timeout-ms', 60000)),
    log: (m) => console.log(`[worker ${creds.workerId.slice(0, 10)}] ${redactString(String(m))}`),
  });
  worker.setLimits({
    maxCpuPct: Number(opt('cpu-pct', 50)),
    maxRamMb: Number(opt('max-ram-mb', 2048)),
    maxBandwidthKbps: Number(opt('max-bandwidth-kbps', 1000)),
    maxConcurrent: Number(opt('max-concurrent', 1)),
  });
  if (flag('status')) {
    console.log(JSON.stringify(worker.hostStatus(), null, 2));
    process.exit(0);
  }
  const shutdown = async () => {
    console.log('Stopping worker (emergency stop)...');
    await worker.stop();
    process.exit(0);
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
  console.log(`Worker ${creds.workerId} connected to ${coordinator}. Press Ctrl+C to stop.`);
  const final = await worker.start();
  console.log(`Worker stopped. Done: ${final.tasksDone}, failed: ${final.tasksFailed}`);
  process.exit(0);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  cli().catch((err) => { console.error('Worker error:', redactString(String(err.message || err))); process.exit(1); });
}
