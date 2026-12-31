import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { startRamEngine } from './engine.mjs';
import { createRamTransport } from './transport.mjs';

const MIB = 1024 ** 2;
const validId = value => typeof value === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(value);
const commands = new Set(['reserve', 'renew', 'release', 'create', 'put', 'patch', 'metadata', 'get', 'delete']);
const transient = new Set([
  'TIMEOUT', 'UNAVAILABLE', 'ECONNRESET', 'ECONNREFUSED', 'ETIMEDOUT', 'EPIPE',
  'ENETUNREACH', 'EHOSTUNREACH', 'EAI_AGAIN', 'ENOTFOUND',
]);

// A relay owns exactly one engine boot. A new owner session gets a new bootId;
// never try to revive a retired boot by issuing hello again.
export function createRamRelay({
  coordinator, workerId, privateKey, ca, bin, capacityBytes, minFreeBytes,
  maxPercent, maxAllocations, maxPressurePct, maxLifetimeMs,
  only = false, runnerBytes = only ? 0 : 512 * MIB, maxRamBytes = 2048 * MIB,
}) {
  if (!validId(workerId)) throw new Error('Invalid RAM worker ID');
  if (!Number.isSafeInteger(maxRamBytes) || maxRamBytes <= 0 ||
      !Number.isSafeInteger(capacityBytes) || capacityBytes <= 0 || capacityBytes > maxRamBytes ||
      !Number.isSafeInteger(runnerBytes) || runnerBytes > maxRamBytes ||
      (only ? runnerBytes !== 0 : runnerBytes < 64 * MIB)) {
    throw new Error('Invalid RAM worker memory policy');
  }
  const base = `/api/ram/v1/worker/${workerId}`;
  const bootId = randomUUID();
  const controller = new AbortController();
  const { signal } = controller;
  const ready = Promise.withResolvers();
  let engine, transport, done;
  let accepted = false;
  let failure = null;
  let telemetry = null;
  let reportSeq = 0;
  let runnerActive = false;
  let pendingBytes = 0;
  let reserveReceipt;

  // A cancelled compute lease can disappear at the coordinator before the
  // local sandbox exits. Check both admission orders here, without an await
  // between a fit check and the corresponding local charge.
  function fitsRunner(extraBytes) {
    return accepted && !signal.aborted && runnerBytes > 0 && telemetry.pressure === false &&
      Math.abs(Date.now() - telemetry.sampledAt) < 25_000 &&
      Number.isSafeInteger(telemetry.hostHeadroomBytes) &&
      runnerBytes <= Math.min(maxRamBytes - telemetry.reservedBytes, telemetry.hostHeadroomBytes) - extraBytes;
  }

  function engineExited() {
    if (signal.aborted) return;
    failure = new Error('RAM engine exited unexpectedly');
    controller.abort(); // Interrupt even an idle long poll immediately.
  }

  async function request(command, bytes) {
    signal.throwIfAborted();
    const reply = await engine.request(command, bytes);
    signal.throwIfAborted();
    const sample = reply.header.telemetry;
    if (!Number.isSafeInteger(sample?.capacityBytes) || sample.capacityBytes < 0 || sample.capacityBytes > capacityBytes ||
        !Number.isSafeInteger(sample.reservedBytes) || sample.reservedBytes < 0 || sample.reservedBytes > capacityBytes ||
        !Number.isSafeInteger(sample.sampledAt) || Math.abs(Date.now() - sample.sampledAt) > 25_000) {
      throw new Error('Invalid or stale RAM engine telemetry');
    }
    // Sequence new samples per boot, including command redeliveries. Stamp the
    // outbound copy once so a transport retry preserves the exact result digest.
    if (reportSeq === Number.MAX_SAFE_INTEGER) throw new Error('RAM report sequence exhausted');
    // The supervisor, not the engine or coordinator, owns both limits.
    telemetry = { ...sample, runnerBytes, maxRamBytes, reportSeq: ++reportSeq };
    if (command.op === 'reserve') pendingBytes = 0; // Now reflected in reservedBytes, or refused.
    return { header: { ...reply.header, telemetry }, bytes: reply.bytes };
  }

  async function report() {
    const { header, bytes } = await request({ op: 'stats', bootId, commandId: randomUUID() });
    if (!header.ok || bytes.length) throw new Error('RAM engine stats failed');
    return { bootId, telemetry };
  }

  async function dispatch(command, bytes) {
    if (only || command.op !== 'reserve') return request(command, bytes);
    const { commandId, bytes: amount } = command;
    if (!Number.isSafeInteger(amount) || amount <= 0) throw new Error('Invalid RAM reservation size');

    // The coordinator permits only one outstanding command per boot. Recheck
    // successful redeliveries with the engine's live fences, never charge twice.
    const key = JSON.stringify(command);
    if (reserveReceipt?.commandId === commandId) {
      if (reserveReceipt.key !== key) throw new Error('Conflicting RAM reserve redelivery');
      if (!reserveReceipt.code) return request(command, bytes);
    } else if (runnerActive && !fitsRunner(amount)) {
      reserveReceipt = { commandId, key, code: 'CAPACITY' };
    } else {
      pendingBytes = amount;
      const reply = await request(command, bytes);
      reserveReceipt = { commandId, key, code: reply.header.code };
      return reply;
    }
    // A refused mutation stays refused even if the runner exits before retry.
    const { code } = reserveReceipt;
    return { header: { ...await report(), commandId, ok: false, code, error: code }, bytes: Buffer.alloc(0) };
  }

  async function acknowledge(action, header, bytes) {
    const reply = await transport.post(`${base}/${action}`, header, bytes, { signal, timeoutMs: 7_000 });
    if (reply.result?.accepted !== true || reply.bytes.length) throw new Error(`RAM ${action} not accepted`);
  }

  async function pollLoop() {
    let backoff = 250;
    for (;;) {
      const header = await report();
      try {
        const { result, bytes } = await transport.post(`${base}/poll`, header, undefined, { signal, timeoutMs: 15_000 });
        const command = result?.command;
        if (command === null) {
          if (bytes.length) throw new Error('Unexpected idle RAM payload');
          await delay(25, undefined, { signal }); // Bound spin on an early idle response.
        } else {
          if (command?.bootId !== bootId || !validId(command.commandId) || !commands.has(command.op) ||
              (bytes.length > 0) !== ['create', 'put', 'patch'].includes(command.op)) {
            throw new Error('Invalid RAM poll command');
          }
          const reply = await dispatch(command, bytes);
          const expected = command.op === 'get' && reply.header.ok ? command.length : 0;
          if (reply.bytes.length !== expected) throw new Error('Unexpected RAM engine payload');
          await acknowledge('result', reply.header, reply.bytes);
        }
        backoff = 250;
      } catch (err) {
        signal.throwIfAborted();
        if (!transient.has(err.code)) throw err;
        // If the result ACK was lost, let the coordinator decide whether to
        // redeliver the same commandId. Do not invent another mutation.
        await delay(backoff, undefined, { signal });
        backoff = Math.min(5000, backoff * 2);
      }
    }
  }

  async function run() {
    let sentHello = false;
    try {
      signal.throwIfAborted();
      transport = createRamTransport({ coordinator, ca, privateKey });
      engine = await startRamEngine({
        bin, bootId, capacityBytes, minFreeBytes, maxPercent, maxAllocations, maxPressurePct, maxLifetimeMs,
      });
      engine.exited.then(engineExited, engineExited);
      const header = await report();
      sentHello = true;
      await acknowledge('hello', header);
      signal.throwIfAborted();
      accepted = true;
      ready.resolve();
      await pollLoop();
    } catch (err) {
      if (!signal.aborted) failure = err;
    } finally {
      controller.abort();
      // Local reclamation never waits for the coordinator to be reachable.
      await Promise.allSettled([
        engine?.close(),
        sentHello && transport.post(`${base}/bye`, { bootId }, undefined, { timeoutMs: 1500 }),
      ]);
      transport?.close();
      if (!accepted) ready.reject(failure ?? new Error('RAM relay stopped during startup'));
    }
    return failure;
  }

  return {
    tryAcquireRunner() {
      if (runnerActive || !fitsRunner(pendingBytes)) return null;
      runnerActive = true;
      return () => { runnerActive = false; };
    },
    start() {
      if (signal.aborted) return Promise.reject(new Error('RAM relay is closed'));
      done ??= run();
      return ready.promise;
    },
    // Resolves with the terminal error, or null on owner stop. The independent
    // polling task never leaves an unobserved rejected promise after startup.
    get done() { return done; },
    async stop() {
      controller.abort();
      await Promise.allSettled([engine?.close(), done]);
    },
    status() {
      const running = accepted && !signal.aborted;
      return {
        bootId, running, pid: running ? engine.pid : null,
        telemetry: running ? { ...telemetry } : null, lastError: failure?.message ?? null,
      };
    },
  };
}
