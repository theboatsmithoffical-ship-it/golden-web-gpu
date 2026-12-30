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
import { redactString } from './redact.mjs';

// Create a private temp directory for one task.
export function makeTaskDir(baseDir) {
  const root = baseDir || path.join(os.tmpdir(), 'goldenweb-tasks');
  fs.mkdirSync(root, { recursive: true });
  return fs.mkdtempSync(path.join(root, 'task-'));
}

// Remove a task directory and all contents.
export function cleanupTaskDir(dir) {
  try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* best effort */ }
}

// Scrubbed environment: inherit only non-secret runtime variables.
export function scrubbedEnv(extra = {}) {
  const keep = ['PATH', 'HOME', 'LANG', 'LC_ALL', 'NODE_PATH', 'TMPDIR', 'TEMP', 'TMP'];
  const env = {};
  for (const k of keep) {
    if (process.env[k] !== undefined) env[k] = process.env[k];
  }
  env.GW_SANDBOX = '1';
  env.GW_NO_NETWORK = '1';
  return { ...env, ...extra };
}

// Build a task environment for one runner process.
function taskEnv(extra, allowNetwork, taskDir) {
  const env = scrubbedEnv(extra);
  if (allowNetwork) delete env.GW_NO_NETWORK;
  env.GW_TASK_DIR = taskDir;
  return env;
}

const memoryLimit = (mb) => Math.max(64, Math.floor(mb));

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

// Run one runner command with a timeout, output capture and cleanup.
function runProcess({ command, args, cwd, env, payload, timeoutMs, dir, label, onTimeout }) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { stdio: ['pipe', 'pipe', 'pipe'], cwd, env });
    let out = '';
    let err = '';
    let settled = false;

    function finish(fn, value) {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      cleanupTaskDir(dir);
      fn(value);
    }

    const timer = setTimeout(() => {
      try { child.kill('SIGKILL'); } catch { /* already dead */ }
      try { onTimeout?.(); } catch { /* best effort */ }
      finish(reject, new Error(`Task timed out after ${timeoutMs} ms`));
    }, timeoutMs);

    child.stdout.on('data', (d) => { out += d; });
    child.stderr.on('data', (d) => { err += d; });
    child.on('error', (e) => finish(reject, e));
    child.on('close', (code) => {
      if (code !== 0) {
        return finish(reject, new Error(redactString(err.trim().slice(0, 300)) || `${label} exited with code ${code}`));
      }
      try { finish(resolve, JSON.parse(out)); }
      catch { finish(reject, new Error('Runner returned invalid JSON')); }
    });
    child.stdin.end(JSON.stringify(payload));
  });
}

// Build the hardened Docker command line. Exported so tests can check it without a runtime.
export function buildDockerArgs({
  runnerPath, dir, envFile, memoryMb = 256, allowNetwork = false,
  containerName, image = process.env.GW_DOCKER_IMAGE || 'node:22',
}) {
  const mem = memoryLimit(memoryMb);
  const srcDir = path.dirname(runnerPath);
  const runnerFile = path.basename(runnerPath);
  return [
    'run', '--rm', '-i',
    '--name', containerName,
    '--network', allowNetwork ? 'bridge' : 'none',
    `--memory=${mem}m`, `--memory-swap=${mem}m`,
    '--pids-limit=64', '--cpus=1',
    '--cap-drop=ALL', '--security-opt=no-new-privileges',
    '--read-only', '--tmpfs', '/tmp:rw,noexec,nosuid,size=64m',
    '-v', `${srcDir}:/app/src:ro`, '-v', `${dir}:/task:rw`,
    '-w', '/task', '--env-file', envFile,
    image, 'node', `/app/src/${runnerFile}`,
  ];
}

// Run a task inside a Docker container with resource limits and no network.
function runInDocker({ runnerPath, payload, memoryMb = 256, timeoutMs = 60000, taskDir, allowNetwork = false, env: extraEnv = {} }) {
  const dir = taskDir || makeTaskDir();
  const containerName = `gw-task-${randomUUID().slice(0, 12)}`;
  const env = taskEnv(extraEnv, allowNetwork, '/task');

  // Use an env file so values do not appear in the docker command line.
  const envFile = path.join(dir, '.env');
  fs.writeFileSync(envFile, Object.entries(env).map(([k, v]) => `${k}=${v}`).join('\n') + '\n', { mode: 0o600 });

  return runProcess({
    command: 'docker',
    args: buildDockerArgs({ runnerPath, dir, envFile, memoryMb, allowNetwork, containerName }),
    payload,
    timeoutMs,
    dir,
    label: 'Container',
    onTimeout: () => execFileSync('docker', ['kill', containerName], { stdio: 'ignore', timeout: 5000 }),
  });
}

// Run a task in a child process (fallback when no container runtime is present).
function runInProcess({ runnerPath, payload, memoryMb = 256, timeoutMs = 60000, taskDir, allowNetwork = false, env: extraEnv = {} }) {
  const dir = taskDir || makeTaskDir();
  return runProcess({
    command: process.execPath,
    args: [`--max-old-space-size=${memoryLimit(memoryMb)}`, runnerPath],
    cwd: dir,
    env: taskEnv(extraEnv, allowNetwork, dir),
    payload,
    timeoutMs,
    dir,
    label: 'Runner',
  });
}

// Run a task in a container when available, else a child process.
// The child-process fallback is NOT container isolation.
let _fallbackWarned = false;
export function runSandboxed(opts = {}) {
  if (process.env.GW_USE_DOCKER !== '0' && dockerAvailable()) return runInDocker(opts);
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
