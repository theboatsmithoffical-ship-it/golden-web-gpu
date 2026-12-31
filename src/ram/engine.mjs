// One private, ordered stdio channel per RAM engine. No per-command processes.
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { isAbsolute } from 'node:path';
import { MAX_HEADER, MAX_CHUNK, MAX_FRAME, encodeFrame, decodeFrame } from './wire.mjs';

const PREFIX = 8;
const REQUEST_MS = 5000;
const CLOSE_GRACE_MS = 250;

function limit(value, min = 1, max = Number.MAX_SAFE_INTEGER) {
  if (!Number.isSafeInteger(value) || value < min || value > max) {
    throw new RangeError('Invalid RAM engine limit');
  }
  return String(value);
}

export async function startRamEngine({
  bin, bootId, capacityBytes, minFreeBytes = 536870912, maxPercent = 100,
  maxAllocations = 16, maxPressurePct = 90, maxLifetimeMs = 3600000,
}) {
  if (typeof bin !== 'string' || !isAbsolute(bin)) throw new Error('RAM engine requires an absolute binary path');
  if (typeof bootId !== 'string' || !bootId || Buffer.byteLength(bootId) > MAX_HEADER) {
    throw new Error('Invalid RAM engine bootId');
  }

  // Node otherwise forwards its coverage directory even with a custom env.
  const env = { __proto__: null, GW_NO_NETWORK: '1', NODE_V8_COVERAGE: undefined };
  if (process.platform === 'win32') env.SystemRoot = process.env.SystemRoot;
  const child = spawn(bin, [
    '--boot-id', bootId,
    '--capacity-bytes', limit(capacityBytes),
    '--min-free-bytes', limit(minFreeBytes, 0),
    '--max-percent', limit(maxPercent, 1, 100),
    '--max-allocations', limit(maxAllocations),
    '--max-pressure-pct', limit(maxPressurePct, 1, 100),
    '--max-lifetime-ms', limit(maxLifetimeMs),
  ], { shell: false, windowsHide: true, env, stdio: ['pipe', 'pipe', 'pipe'] });

  let pending = null;
  let stopped = false;
  let killTimer;

  function terminate() {
    child.stdin?.destroy();
    child.stdout?.destroy();
    child.stderr?.destroy();
    if (child.pid && child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
  }

  function stop(reason) {
    if (stopped) return;
    stopped = true;
    if (!reason && !pending) {
      // Allow clean shutdown on EOF, but never wait indefinitely for a reader.
      killTimer = setTimeout(terminate, CLOSE_GRACE_MS);
      child.stdin.end();
      return;
    }
    pending?.reject(new Error(reason || 'RAM engine closed'));
    terminate();
  }

  const exited = new Promise((resolve) => {
    child.once('close', (code, signal) => {
      clearTimeout(killTimer);
      stop('RAM engine exited');
      resolve({ code, signal });
    });
  });

  function close() {
    stop();
    return exited;
  }

  function receive(chunk) {
    if (stopped) return;
    const op = pending;
    if (!op || op.reply) return stop('Unsolicited RAM engine data');

    // Read only the fixed prefix until both declared lengths have been checked.
    let start = 0;
    if (op.used < PREFIX) {
      start = chunk.copy(op.buffer, op.used);
      op.used += start;
      if (op.used < PREFIX) return;
      const headerSize = op.buffer.readUInt32BE(0);
      const payloadSize = op.buffer.readUInt32BE(4);
      const size = PREFIX + headerSize + payloadSize;
      if (headerSize < 2 || headerSize > MAX_HEADER || payloadSize > MAX_CHUNK || size > MAX_FRAME) {
        return stop('Invalid RAM engine frame length');
      }
      const frame = Buffer.alloc(size);
      op.buffer.copy(frame);
      op.buffer = frame;
    }
    if (chunk.length - start > op.buffer.length - op.used) return stop('Trailing RAM engine frame data');
    op.used += chunk.copy(op.buffer, op.used, start);
    if (op.used < op.buffer.length) return;

    try { op.reply = decodeFrame(op.buffer); }
    catch { return stop('Malformed RAM engine frame'); }
    const h = op.reply.header;
    if (h?.bootId !== bootId || h.commandId !== op.commandId || typeof h.ok !== 'boolean' || !Object.hasOwn(h, 'telemetry')) {
      return stop('Invalid or mismatched RAM engine reply');
    }
    if (op.written) op.resolve(op.reply);
  }

  async function request(header, bytes) {
    if (stopped) throw new Error('RAM engine closed');
    if (pending) throw new Error('RAM engine busy');
    const op = Promise.withResolvers();
    pending = op;
    try {
      op.commandId = header?.commandId;
      const validId = (typeof op.commandId === 'string' && op.commandId.length > 0) || Number.isSafeInteger(op.commandId);
      if (header?.bootId !== bootId || !validId) throw new Error('Invalid RAM engine request IDs');
      if (bytes?.byteLength > MAX_CHUNK) throw new RangeError('RAM engine payload too large');
      const frame = encodeFrame(header, bytes);
      op.buffer = Buffer.alloc(PREFIX);
      op.used = 0;
      op.timer = setTimeout(() => stop('RAM engine request timed out'), REQUEST_MS);
      // Keep the slot until both directions complete, even on an early reply.
      try {
        child.stdin.write(frame, (err) => {
          if (err) return stop('RAM engine write failed');
          op.written = true;
          if (op.reply) op.resolve(op.reply);
        });
      } catch { stop('RAM engine write failed'); }
      return await op.promise;
    } finally {
      clearTimeout(op.timer);
      pending = null;
    }
  }

  child.on('error', () => stop('RAM engine process failed'));
  child.once('exit', () => stop('RAM engine exited'));
  for (const pipe of [child.stdin, child.stdout, child.stderr]) {
    pipe?.on('error', () => stop('RAM engine pipe failed'));
  }
  child.stdin?.once('close', () => stop('RAM engine input closed'));
  child.stdout?.once('end', () => stop('RAM engine output ended'));
  child.stdout?.on('data', receive);
  child.stderr?.resume(); // Drain without retaining or logging diagnostics.
  await once(child, 'spawn');
  return { request, close, exited, pid: child.pid };
}
