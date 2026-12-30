// Sandboxed task execution for Golden Web workers.
//
// Golden Web borrows processing power, never the host computer. This module
// runs a task in an isolated container (Docker) with a scrubbed environment,
// strict resource limits and network disabled by default. When no container
// runtime is available it falls back to a child process with the same limits
// applied as far as the OS allows.

import os from 'node:os';
import fs from 'node:fs';
import path from 'node:path';
import { spawn, execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Create a private temp directory for one task.
export function makeTaskDir(baseDir) {
  const root = baseDir || path.join(os.tmpdir(), 'goldenweb-tasks');
  fs.mkdirSync(root, { recursive: true });
  const dir = fs.mkdtempSync(path.join(root, 'task-'));
  return dir;
}

// Remove a task directory and all contents.
export function cleanupTaskDir(dir) {
  try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* best effort */ }
}

// Scrubbed environment: no host secrets, no inherited tokens.
export function scrubbedEnv(extra = {}) {
  const keep = ['PATH', 'HOME', 'LANG', 'LC_ALL', 'NODE_PATH', 'TMPDIR', 'TEMP', 'TMP'];
  const env = {};
  for (const k of keep) {
    if (process.env[k] !== undefined) env[k] = process.env[k];
  }
  // Never inherit credentials.
  for (const k of Object.keys(process.env)) {
    if (/token|secret|password|key|credential|auth/i.test(k)) delete env[k];
  }
  // Hard-disable network by default unless explicitly allowed.
  env.GW_SANDBOX = '1';
  env.GW_NO_NETWORK = '1';
  return { ...env, ...extra };
}

// Whether a container runtime is available.
let _dockerAvailable;
export function dockerAvailable() {
  if (_dockerAvailable !== undefined) return _dockerAvailable;
  try {
    execFileSync('docker', ['version'], { stdio: 'ignore', timeout: 5000 });
    _dockerAvailable = true;
  } catch {
    _dockerAvailable = false;
  }
  return _dockerAvailable;
}

// Run a task inside a Docker container with resource limits and no network.
function runInDocker({ runnerPath, payload, memoryMb = 256, timeoutMs = 60000, taskDir, allowNetwork = false, env: extraEnv = {} }) {
  return new Promise((resolve, reject) => {
    const dir = taskDir || makeTaskDir();
    const containerName = `gw-task-${randomUUID().slice(0, 12)}`;
    const image = process.env.GW_DOCKER_IMAGE || 'node:22';
    const srcDir = path.dirname(runnerPath);
    const runnerFile = path.basename(runnerPath);

    const env = scrubbedEnv(extraEnv);
    if (allowNetwork) delete env.GW_NO_NETWORK;
    env.GW_TASK_DIR = '/task';

    // Write env to a file for --env-file (avoids leaking via argv).
    const envFile = path.join(dir, '.env');
    fs.writeFileSync(envFile, Object.entries(env).map(([k, v]) => `${k}=${v}`).join('\n') + '\n', { mode: 0o600 });

    const mem = Math.max(64, Math.floor(memoryMb));
    const args = [
      'run', '--rm', '-i',
      '--name', containerName,
      '--network', allowNetwork ? 'bridge' : 'none',
      `--memory=${mem}m`,
      `--memory-swap=${mem}m`,
      '--pids-limit=64',
      '--cpus=1',
      // Host isolation hardening: drop all capabilities, prevent privilege escalation,
      // use a read-only root filesystem with a writable tmpfs for /tmp and /task.
      '--cap-drop=ALL',
      '--security-opt=no-new-privileges',
      '--read-only',
      '--tmpfs', '/tmp:rw,noexec,nosuid,size=64m',
      '-v', `${srcDir}:/app/src:ro`,
      '-v', `${dir}:/task:rw`,
      '-w', '/task',
      '--env-file', envFile,
      image,
      'node', `/app/src/${runnerFile}`,
    ];

    const child = spawn('docker', args, { stdio: ['pipe', 'pipe', 'pipe'] });

    let out = '';
    let err = '';
    const timer = setTimeout(() => {
      try { execFileSync('docker', ['kill', containerName], { stdio: 'ignore', timeout: 5000 }); } catch { /* ignore */ }
      try { child.kill('SIGKILL'); } catch { /* already dead */ }
      cleanupTaskDir(dir);
      reject(new Error(`Task timed out after ${timeoutMs} ms`));
    }, timeoutMs);

    child.stdout.on('data', (d) => { out += d; });
    child.stderr.on('data', (d) => { err += d; });
    child.on('error', (e) => { clearTimeout(timer); cleanupTaskDir(dir); reject(e); });
    child.on('close', (code) => {
      clearTimeout(timer);
      cleanupTaskDir(dir);
      if (code !== 0) return reject(new Error(err.trim().slice(0, 300) || `Container exited with code ${code}`));
      try { resolve(JSON.parse(out)); } catch { reject(new Error('Runner returned invalid JSON')); }
    });
    child.stdin.end(JSON.stringify(payload));
  });
}

// Run a task in an isolated child process (fallback when no container runtime).
function runInProcess({ runnerPath, payload, memoryMb = 256, timeoutMs = 60000, taskDir, allowNetwork = false, env: extraEnv = {} }) {
  return new Promise((resolve, reject) => {
    const dir = taskDir || makeTaskDir();
    const env = scrubbedEnv(extraEnv);
    if (allowNetwork) delete env.GW_NO_NETWORK;
    env.GW_TASK_DIR = dir;

    const child = spawn(process.execPath, [`--max-old-space-size=${Math.max(64, Math.floor(memoryMb))}`, runnerPath], {
      stdio: ['pipe', 'pipe', 'pipe'],
      cwd: dir,
      env,
      detached: false,
    });

    let out = '';
    let err = '';
    const timer = setTimeout(() => {
      try { child.kill('SIGKILL'); } catch { /* already dead */ }
      cleanupTaskDir(dir);
      reject(new Error(`Task timed out after ${timeoutMs} ms`));
    }, timeoutMs);

    child.stdout.on('data', (d) => { out += d; });
    child.stderr.on('data', (d) => { err += d; });
    child.on('error', (e) => { clearTimeout(timer); cleanupTaskDir(dir); reject(e); });
    child.on('close', (code) => {
      clearTimeout(timer);
      cleanupTaskDir(dir);
      if (code !== 0) return reject(new Error(err.trim().slice(0, 300) || `Runner exited with code ${code}`));
      try { resolve(JSON.parse(out)); } catch { reject(new Error('Runner returned invalid JSON')); }
    });
    child.stdin.end(JSON.stringify(payload));
  });
}

// Run a task in an isolated container (Docker) when available, else child process.
// NOTE: the child-process fallback is NOT container isolation. It runs the
// task as a plain process with a scrubbed environment and a timeout only.
let _fallbackWarned = false;
export function runSandboxed(opts = {}) {
  const useDocker = opts.useDocker !== false &&
    process.env.GW_USE_DOCKER !== '0' &&
    dockerAvailable();
  if (useDocker) return runInDocker(opts);
  if (!_fallbackWarned) {
    _fallbackWarned = true;
    console.warn('[sandbox] No container runtime found; falling back to a child process. This fallback is NOT container isolation.');
  }
  return runInProcess(opts);
}

// Host owner control state.
export function createHostControls(config = {}) {
  let paused = false;
  let connected = true;
  const limits = {
    maxCpuPct: config.maxCpuPct ?? 50,
    maxRamMb: config.maxRamMb ?? 2048,
    maxBandwidthKbps: config.maxBandwidthKbps ?? 1000,
    maxConcurrent: config.maxConcurrent ?? 1,
    schedule: config.schedule || null, // { start: 'HH:MM', end: 'HH:MM' } or null = always
  };

  function withinSchedule() {
    if (!limits.schedule) return true;
    const now = new Date();
    const mins = now.getHours() * 60 + now.getMinutes();
    const [sh, sm] = limits.schedule.start.split(':').map(Number);
    const [eh, em] = limits.schedule.end.split(':').map(Number);
    const start = sh * 60 + sm;
    const end = eh * 60 + em;
    if (start <= end) return mins >= start && mins <= end;
    return mins >= start || mins <= end; // overnight
  }

  return {
    pause() { paused = true; },
    resume() { paused = false; },
    disconnect() { connected = false; },
    reconnect() { connected = true; },
    isPaused() { return paused; },
    isConnected() { return connected; },
    canAcceptWork() { return connected && !paused && withinSchedule(); },
    getLimits() { return { ...limits }; },
    setLimits(next) { Object.assign(limits, next || {}); },
    status() {
      return { connected, paused, withinSchedule: withinSchedule(), limits: { ...limits } };
    },
  };
}
