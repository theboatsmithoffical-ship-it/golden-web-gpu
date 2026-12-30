// Golden Web Worker: detects hardware, registers, claims jobs, runs them in a
// child process, returns results. Users control every limit from the command line.
import os from 'node:os';
import tls from 'node:tls';
import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomUUID, sign as signPayload } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { detectGpus, primaryGpu } from './gpu.mjs';
import { createHostControls, dockerAvailable, runSandboxed } from './sandbox.mjs';
import { redactString } from './redact.mjs';
import { checkRamCredentials, readRamOptions } from './ram/provider.mjs';
import { checkpointDeadlines, checkpointWorkerFetch, openCheckpointWorker, reportCheckpointResult } from './ram/checkpoint-worker.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const RUNNER = path.join(HERE, 'job-runner.mjs');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const MIB = 1024 ** 2;
const validMiB = n => Number.isSafeInteger(n) && n > 0 && n <= Math.floor(Number.MAX_SAFE_INTEGER / MIB);

function runnerMiB(memoryMb, only) {
  if (!validMiB(memoryMb)) throw new Error('Invalid --memory-mb for RAM worker');
  // Both sandbox backends enforce a 64 MiB floor. RAM-only never starts one.
  return only ? 0 : Math.max(64, memoryMb);
}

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

export function createWorker({ coordinator, workerId, token: initialToken, tokenExpiresAt: initialTokenExpiresAt = null, onTokenRotated = null, privateKey = null, pollMs = 300, maxTasks = Infinity, timeoutMs = 60000, memoryMb = 512, heartbeatMs = 10000, env = process.env, fetchImpl = fetch, log = () => {}, ram = null, onRamReady = null, ramCheckpoints = false, ca = null }) {
  if (typeof ramCheckpoints !== 'boolean') throw new Error('Invalid RAM checkpoint opt-in');
  if (ram) memoryMb = runnerMiB(memoryMb, ram.only);
  if (ram && !ram.only && (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 0x7fffffff)) {
    throw new Error('Invalid RAM worker task timeout');
  }
  const signedOnly = !!ram || ramCheckpoints;
  if (signedOnly) {
    checkRamCredentials({ coordinator, workerId, privateKey }, ram ? ram.coordinator : coordinator);
    ca = ram?.ca ?? ca;
    fetchImpl = ramCheckpoints ? checkpointWorkerFetch(coordinator, ca) : ram.fetchImpl;
  }
  const base = coordinator.replace(/\/$/, '');
  let stopping = false;
  let relay = null;
  let withdrawal = null;
  let scheduleTimer;
  let token = signedOnly ? null : initialToken;
  let tokenExpiresAt = initialTokenExpiresAt;
  let rotating = false;
  const ROTATE_LEAD_MS = 24 * 60 * 60 * 1000;
  const hostControls = createHostControls({ maxCpuPct: 50, maxConcurrent: 1 });
  const state = { tasksDone: 0, tasksFailed: 0, earningsMicro: 0, lastError: null, running: false };

  async function api(method, urlPath, body, requestTimeout) {
    const rawBody = body === undefined ? '' : JSON.stringify(body);
    const headers = { 'content-type': 'application/json', 'x-gw-worker': workerId };
    if (!signedOnly) headers.authorization = `Bearer ${token}`;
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
      ...(requestTimeout && { timeoutMs: requestTimeout }),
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

  async function setStatus(status) {
    const updated = await api('POST', `/api/workers/${workerId}/status`, { status });
    if (!updated?.ok || updated.status !== status) throw new Error('Worker status not accepted');
  }

  function computeAllowed() {
    if (!hostControls.canAcceptWork()) return false;
    if (!signedOnly) return true;
    const limits = hostControls.getLimits();
    if (ram && (ram.only || !validMiB(limits.maxRamMb))) return false;
    return limits.maxConcurrent >= 1 && limits.maxCpuPct > 0 && limits.maxBandwidthKbps > 0 &&
      limits.maxRamMb >= Math.max(64, memoryMb);
  }

  // Withdrawal destroys the boot and its objects. Resume only resumes compute;
  // sharing requires an explicit worker restart with an eligible host policy.
  function withdrawRam() {
    if (!ram || !state.running) return;
    clearTimeout(scheduleTimer);
    // Latch even while enrollment/import is pending, before a relay exists.
    return withdrawal ??= relay?.stop() ?? Promise.resolve();
  }

  function enforceRamPolicy() {
    if (!ram || !state.running || withdrawal) return;
    clearTimeout(scheduleTimer);
    const { maxRamMb, schedule } = hostControls.getLimits();
    const validTime = value => /^(?:[01]\d|2[0-3]):[0-5]\d$/.test(value);
    if (!validMiB(maxRamMb) || maxRamMb < memoryMb || maxRamMb * MIB < ram.capacityBytes ||
        (schedule && (!validTime(schedule.start) || !validTime(schedule.end))) || !hostControls.canAcceptWork()) {
      return withdrawRam();
    }
    if (schedule) {
      // Host schedules have minute precision. Recheck at the boundary even
      // during a long poll, an outstanding compute task, or RAM-only mode.
      scheduleTimer = setTimeout(enforceRamPolicy, 60_000 - Date.now() % 60_000);
      scheduleTimer.unref?.();
    }
  }

  async function startProvider() {
    relay = null;
    withdrawal = null;
    enforceRamPolicy();
    // Registration creates an online compute worker. Withdraw that slot
    // before hello in RAM-only mode, including when reusing an identity.
    await setStatus(computeAllowed() ? 'online' : 'paused');
    if (withdrawal) return;
    const createRelay = ram.createRelay ?? (await import('./ram/relay.mjs')).createRamRelay;
    enforceRamPolicy();
    if (withdrawal) return;
    // Pin the owner ceiling for this boot. Reductions withdraw the boot; an
    // increase never implicitly expands an existing sharing session.
    relay = createRelay({ ...ram, coordinator, workerId, privateKey,
      runnerBytes: memoryMb * MIB, maxRamBytes: hostControls.getLimits().maxRamMb * MIB });
    try { await relay.start(); }
    catch (err) { if (!withdrawal) throw err; }
    enforceRamPolicy();
    if (withdrawal) return;
    onRamReady?.(workerId);
    if (ram.only) {
      const error = await relay.done;
      if (error) throw error;
    } else {
      // Polling and IPC continue even while a compute assignment is running.
      relay.done.then(error => { if (error) log(`RAM provider stopped: ${error.message}`); });
    }
  }

  async function runMixed(deadlines, execute) {
    if (withdrawal) await withdrawal; // Resumed compute must wait for local reclamation.
    if (stopping || !computeAllowed()) throw new Error('Host controls prevent runner launch');
    const remaining = Math.floor(deadlines.computeBy - performance.now());
    if (remaining < 1) throw new Error('No compute time left on task lease');
    const release = !withdrawal && relay.tryAcquireRunner();
    if (!withdrawal && !release) throw new Error('Insufficient local RAM for runner');
    try {
      return await execute(remaining);
    } catch (err) {
      // Unlike ordinary job errors from child.close, a sandbox timeout or OS
      // process error can reject before exit. Abort sharing synchronously and
      // stop claiming; the loop awaits reclamation after the failure report.
      if (err.code || /^Task timed out after \d+ ms$/.test(err.message)) {
        stopping = true;
        withdrawRam();
      }
      throw err;
    } finally {
      if (!withdrawal) release();
    }
  }

  async function runLoop() {
    state.running = true;
    let lastBeat = 0;
    let checkpoints;
    try {
      if (ramCheckpoints && !ram?.only) {
        checkpoints = await openCheckpointWorker({ coordinator, ca, workerId, privateKey, runnerPath: RUNNER, memoryMb, timeoutMs, log });
        if (stopping) return state;
      }
      if (ram) {
        await startProvider();
        if (ram.only || stopping) return state;
        // Cache the sandbox probe before the first ordinary lease, as for checkpoints.
        if (!checkpoints && process.env.GW_USE_DOCKER !== '0') dockerAvailable();
      }
      // A heartbeat alone cannot reactivate credentials left stopped by Ctrl+C.
      let restoreOnline = checkpoints && !ram;
      while (!stopping && state.tasksDone + state.tasksFailed + (state.tasksUnconfirmed ?? 0) < maxTasks) {
        if (!computeAllowed()) { await sleep(pollMs); continue; }
        if (restoreOnline) {
          await setStatus('online');
          restoreOnline = false;
          continue; // Recheck local controls after the round trip.
        }
        await maybeRotateToken();
        const now = Date.now();
        if (now - lastBeat >= heartbeatMs) {
          try { await beat(); lastBeat = now; }
          catch (err) {
            if (!ram) throw err;
            state.lastError = String(err.message || err);
            await sleep(Math.max(1000, pollMs));
            continue;
          }
        }
        if (stopping) break;
        if (signedOnly && !computeAllowed()) continue;
        let assignment = null;
        const claimStarted = signedOnly && performance.now();
        try {
          const claim = checkpoints ? { ramCheckpoints: true } : {};
          assignment = (await api('POST', `/api/workers/${workerId}/claim`, claim))?.assignment || null;
        } catch (err) {
          state.lastError = String(err.message || err);
          await sleep(Math.max(1000, pollMs));
          continue;
        }
        if (!assignment) { await sleep(pollMs); continue; }
        state.lastError = null;
        const taskId = assignment.task.id;
        const checkpoint = checkpoints && assignment.task.ramCheckpoint === true;
        const attempt = assignment.task.attempt;
        const deadlines = (checkpoint || ram) && checkpointDeadlines(claimStarted, assignment.leaseSeconds, timeoutMs);
        if (ram && !checkpoint && !deadlines) {
          state.tasksFailed++;
          state.lastError = 'Invalid mixed worker task lease';
          log(state.lastError);
          continue;
        }
        if (checkpoint && (!deadlines || typeof taskId !== 'string' || !/^[A-Za-z0-9_-]{1,64}$/.test(taskId) ||
            !Number.isSafeInteger(attempt) || attempt < 1)) {
          // Never turn a malformed checkpoint lease into an unfenced report.
          state.tasksFailed++;
          state.lastError = 'Invalid RAM checkpoint assignment';
          log(state.lastError);
          continue;
        }
        let reporting = false;
        try {
          const ordinary = budget => executeAssignment(assignment, { memoryMb, timeoutMs: budget, env });
          const execute = budget => checkpoint ? checkpoints.execute(assignment, ordinary, deadlines.computeBy) : ordinary(budget);
          const out = ram ? await runMixed(deadlines, execute) : await execute(timeoutMs);
          if (ram && !checkpoint && performance.now() >= deadlines.reportBy) throw new Error('Task lease expired before result');
          const payload = checkpoint ? { result: out.result, hash: out.hash, attempt } : out;
          const send = ms => api('POST', `/api/workers/${workerId}/tasks/${taskId}/result`, payload, ms);
          reporting = true;
          const res = checkpoint ? await reportCheckpointResult(deadlines.reportBy, send) : await send();
          if (res?.accepted) { state.tasksDone++; state.earningsMicro += 0; }
          else state.tasksFailed++;
          log(`task ${taskId}: ${res?.accepted ? 'accepted' : 'rejected: ' + res?.reason}`);
        } catch (err) {
          state.lastError = String(err.message || err);
          if (checkpoint && reporting) {
            // The server may already have settled. Never contradict a result with /fail.
            if (err.status >= 400 && err.status < 500 && err.status !== 408) state.tasksFailed++;
            else state.tasksUnconfirmed = (state.tasksUnconfirmed ?? 0) + 1;
            log(`task ${taskId} result not confirmed: ${state.lastError}`);
            continue;
          }
          state.tasksFailed++;
          const failure = { reason: state.lastError };
          if (checkpoint) failure.attempt = attempt;
          const left = deadlines ? Math.floor(deadlines.reportBy - performance.now()) : undefined;
          if (!deadlines || left > 0) {
            try { await api('POST', `/api/workers/${workerId}/tasks/${taskId}/fail`, failure, left); } catch { /* lease will expire */ }
          }
          log(`task ${taskId} failed: ${state.lastError}`);
        }
      }
    } catch (err) {
      if (!ram || !stopping) throw err;
    } finally {
      checkpoints?.close();
      if (ram) await withdrawRam();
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
      if (ram) await withdrawRam(); // Includes engine shutdown and the bounded signed bye.
      try { await api('POST', `/api/workers/${workerId}/status`, { status: 'stopped' }); } catch { /* best effort */ }
    },
    pause() { hostControls.pause(); return withdrawRam(); },
    resume() { hostControls.resume(); },
    disconnect() { hostControls.disconnect(); stopping = true; return withdrawRam(); },
    reconnect() {
      hostControls.reconnect();
      if (ram && stopping && state.running) {
        return loopPromise.then(() => hostControls.isConnected() ? start() : state);
      }
      stopping = false;
      if (!state.running) loopPromise = runLoop();
      return loopPromise;
    },
    hostStatus() {
      const status = hostControls.status();
      if (ram) status.ram = {
        capacityBytes: ram.capacityBytes, running: false, ...relay?.status(), restartRequired: !!withdrawal,
      };
      return status;
    },
    setLimits(l) {
      const previous = ram && hostControls.getLimits();
      hostControls.setLimits(l);
      if (!ram || !state.running) return;
      const reduced = ['maxRamMb', 'maxCpuPct', 'maxBandwidthKbps', 'maxConcurrent']
        .some(key => l?.[key] < previous[key]);
      return reduced ? withdrawRam() : enforceRamPolicy();
    },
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
  const ramCheckpoints = flag('ram-checkpoints');
  if (args.some(arg => arg.startsWith('--ram-checkpoints='))) throw new Error('Use --ram-checkpoints without a value');
  if (ramCheckpoints) {
    for (const name of ['--coordinator', '--ca', '--creds']) {
      const i = args.indexOf(name);
      if (i >= 0 && (i !== args.lastIndexOf(name) || !args[i + 1]?.trim() || args[i + 1].startsWith('--'))) {
        throw new Error(`${name} requires exactly one value`);
      }
    }
  }
  const ram = readRamOptions(args.filter(arg => arg !== '--ram-checkpoints'));
  function memoryOption(name, fallback) {
    if (!ram) return Number(opt(name, fallback));
    const key = `--${name}`;
    const i = args.indexOf(key);
    const raw = i < 0 ? fallback : args[i + 1];
    if (args.some(arg => arg.startsWith(`${key}=`)) || i !== args.lastIndexOf(key) ||
        !/^\d+$/.test(raw) || !validMiB(Number(raw))) {
      throw new Error(`${key} requires one positive integer MiB value within the safe byte range`);
    }
    return Number(raw);
  }
  const memoryMb = memoryOption('memory-mb', 512);
  const maxRamMb = memoryOption('max-ram-mb', 2048);
  const runnerBytes = ram && runnerMiB(memoryMb, ram.only) * MIB;
  if (ram && maxRamMb * MIB < Math.max(runnerBytes, ram.capacityBytes)) {
    throw new Error('--max-ram-mb must cover each of the runner and --ram-mb limits');
  }
  const signedOnly = !!ram || ramCheckpoints;
  const ownerIpc = ram && typeof process.send === 'function';
  // TLS trust for self-signed / custom-CA coordinators (local demos).
  const caArg = (() => { const i = args.indexOf('--ca'); return i >= 0 && args[i + 1] ? args[i + 1] : (process.env.GW_TLS_CA || ''); })();
  const insecure = flag('insecure') || process.env.GW_TLS_INSECURE === '1' || process.env.GW_TLS_INSECURE === 'true';
  if (!signedOnly && caArg) {
    try {
      const raw = fs.readFileSync(path.resolve(caArg), 'utf8');
      const matches = raw.match(/-----BEGIN CERTIFICATE-----[\s\S]*?-----END CERTIFICATE-----/g) || [];
      const certs = matches.length ? matches : [raw];
      tls.setDefaultCACertificates([...tls.rootCertificates, ...certs]);
    } catch (e) { console.error('Failed to load CA file:', redactString(e.message)); process.exit(1); }
  }
  if (!signedOnly && insecure) process.env.NODE_TLS_REJECT_UNAUTHORIZED = '0';
  const coordinator = ram?.coordinator ?? opt('coordinator', process.env.GW_COORDINATOR || 'http://127.0.0.1:3000');
  const ca = ram?.ca ?? (ramCheckpoints && caArg ? fs.readFileSync(path.resolve(caArg)) : null);
  const enrollmentFetch = ram?.fetchImpl ?? (ramCheckpoints ? checkpointWorkerFetch(coordinator, ca) : undefined);
  const credsPath = opt('creds', path.resolve(process.cwd(), 'data', 'worker-creds.json'));
  let creds = null;
  if ((signedOnly || !flag('register')) && fs.existsSync(credsPath)) {
    try { creds = JSON.parse(fs.readFileSync(credsPath, 'utf8')); }
    catch { if (signedOnly) throw new Error('Cannot read RAM worker credentials'); }
    if (signedOnly) checkRamCredentials(creds, coordinator);
    if (flag('register')) creds = null;
  }
  if (ram && flag('status')) {
    console.log(JSON.stringify({ ram: { running: false, capacityBytes: ram.capacityBytes, runnerBytes, maxRamBytes: maxRamMb * MIB } }, null, 2));
    return;
  }
  if (!creds) {
    const hw = await detectHardware();
    const cats = opt('categories', '') ? opt('categories', '').split(',').map((s) => s.trim()).filter(Boolean)
      : ram?.only ? ['compute'] : await onlineCategories();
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
    const registered = await registerWorkerAt(coordinator, info, enrollmentFetch);
    creds = { workerId: registered.id, token: registered.token, tokenExpiresAt: registered.tokenExpiresAt ?? null, privateKey: registered.privateKey, coordinator };
    if (signedOnly) checkRamCredentials(creds, coordinator);
    fs.mkdirSync(path.dirname(credsPath), { recursive: true });
    fs.writeFileSync(credsPath, JSON.stringify(creds, null, 2), { mode: 0o600 });
    console.log(`Registered worker ${registered.id} (${info.name}); credentials saved to ${credsPath}`);
  }
  const worker = createWorker({
    coordinator,
    ram,
    ramCheckpoints, ca,
    onRamReady: id => console.log(`RAM provider ${id} ready`),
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
    memoryMb,
    timeoutMs: Number(opt('timeout-ms', 60000)),
    log: (m) => console.log(`${m.startsWith('RAM checkpoint ') ? '' : `[worker ${creds.workerId.slice(0, 10)}] `}${redactString(m)}`),
  });
  worker.setLimits({
    maxCpuPct: Number(opt('cpu-pct', 50)),
    maxRamMb,
    maxBandwidthKbps: Number(opt('max-bandwidth-kbps', 1000)),
    maxConcurrent: Number(opt('max-concurrent', 1)),
  });
  if (flag('status')) {
    console.log(JSON.stringify(worker.hostStatus(), null, 2));
    process.exit(0);
  }
  let shutdownPromise;
  const shutdown = () => {
    if (shutdownPromise) return shutdownPromise;
    console.log('Stopping worker (emergency stop)...');
    shutdownPromise = worker.stop().then(() => process.exit(0));
    return shutdownPromise;
  };
  process.on('SIGINT', shutdown);
  if (!ownerIpc || process.platform !== 'win32') process.on('SIGTERM', shutdown);
  if (ownerIpc) {
    // Only the private Node IPC channel inherited from the launching parent.
    if (!process.connected) return shutdown();
    process.on('message', message => { if (message?.type === 'gw-ram-stop') shutdown(); });
    process.once('disconnect', shutdown);
  }
  console.log(`Worker ${creds.workerId} connected to ${coordinator}. Press Ctrl+C to stop.`);
  const final = await worker.start();
  if (shutdownPromise) await shutdownPromise;
  console.log(`Worker stopped. Done: ${final.tasksDone}, failed: ${final.tasksFailed}` +
    (final.tasksUnconfirmed ? `, unconfirmed: ${final.tasksUnconfirmed}` : ''));
  process.exit(0);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  cli().catch((err) => { console.error('Worker error:', redactString(String(err.message || err))); process.exit(1); });
}
