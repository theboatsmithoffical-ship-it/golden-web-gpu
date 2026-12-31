import { createHash } from 'node:crypto';
import { resolveTls } from '../tls.mjs';
import { createRamAuthorization } from './authorization.mjs';
import { createRamCheckpoints } from './checkpoints.mjs';
import { validateCommand, validId } from './commands.mjs';
import { check, fields, statusOf } from './confirmation.mjs';
import { createRamStore, ReportSequenceError } from './store.mjs';
import { decodeFrame, encodeFrame, readFrame } from './wire.mjs';

const TYPE = 'application/octet-stream';
const POLL_MS = 10_000;
const COMMAND_MS = 15_000;
const MAX_READING = 64;
const MAX_RESPONSES = 512;
const ACCEPTED = { ok: true, result: { accepted: true } };
const IDLE = { ok: true, result: { command: null } };
const OFFLINE = { ok: false, code: 'UNAVAILABLE' };

function digest(raw) {
  return createHash('sha256').update(raw).digest('hex');
}

function reply(res, outcome, bytes) {
  if (res.destroyed || res.writableEnded) return false;
  const code = statusOf(outcome.code) ? outcome.code : 'UNAVAILABLE';
  const frame = outcome.ok ? encodeFrame(outcome, bytes) : encodeFrame({ ok: false, code, error: code });
  res.writeHead(outcome.ok ? 200 : statusOf(code), {
    'content-type': TYPE, 'cache-control': 'no-store', 'content-length': frame.length,
  });
  res.end(frame);
  return true;
}

export function createRamCoordinator({ db, cfg, env = process.env, tlsOpts }) {
  if (env.GW_RAM_ENABLED !== '1') return { async handle() { return false; }, sweep() {}, close() {} };
  // createServer passes the TLS options it actually uses. Do not infer TLS
  // from a forwarded header, public origin or the presence of one file path.
  if (tlsOpts === undefined) tlsOpts = resolveTls(cfg, env);
  if (!tlsOpts?.cert?.length || !tlsOpts?.key?.length || cfg?.tlsInsecure ||
      /^(1|true|yes|on)$/i.test(env.GW_TLS_INSECURE?.trim()) || env.NODE_TLS_REJECT_UNAUTHORIZED === '0') {
    throw new Error('GW_RAM_ENABLED requires HTTPS with GW_TLS_CERT and GW_TLS_KEY or GW_TLS_SELF_SIGNED');
  }
  const auth = createRamAuthorization({ db, env });
  const store = createRamStore(db, {
    maxRequesterBytes: env.GW_RAM_MAX_REQUESTER_BYTES,
    maxJobBytes: env.GW_RAM_MAX_JOB_BYTES,
  });
  const reading = new Set();
  const responses = new Set();
  const polls = new Map();
  const commands = new Map();
  const checkpoints = createRamCheckpoints(db, (principal, header, bytes, guard) =>
    new Promise(resolve => dispatch(principal, header, bytes, encodeFrame(header, bytes), { resolve, guard })));
  let closed = false;

  function finish(slot, outcome, bytes) {
    clearTimeout(slot.timer);
    commands.delete(slot.workerId);
    for (const respond of slot.waiters) respond(outcome, bytes);
    slot.bytes = undefined;
  }

  function cancel(slot, code) {
    // If the worker could have executed the command, the session is uncertain.
    // Retire it before accepting any other work on this boot.
    try { store.cancel(slot, code); }
    catch { close(); return; }
    finish(slot, { ok: false, code });
  }

  function deadline(slot, now) {
    if (now < slot.deadline) return false;
    cancel(slot, slot.expiresAt <= now ? 'STALE' : 'TIMEOUT');
    return true;
  }

  function takePoll(workerId) {
    const poll = polls.get(workerId);
    if (!poll) return;
    polls.delete(workerId);
    clearTimeout(poll.timer);
    return poll.res;
  }

  // Called only after the previous session was invalidated in SQLite.
  function disconnect(workerId) {
    const poll = takePoll(workerId);
    if (poll) reply(poll, { ok: false, code: 'STALE' });
    const slot = commands.get(workerId);
    if (slot) finish(slot, OFFLINE);
  }

  function deliver(slot, res) {
    const now = Date.now();
    if (deadline(slot, now)) return reply(res, { ok: false, code: 'STALE' });
    try {
      slot.guard?.(); // Delegated compute authority can expire between polls.
      if (!slot.delivered) store.deliverable(slot, now);
    } catch (err) {
      cancel(slot, err.code || 'UNAVAILABLE');
      return reply(res, IDLE);
    }
    // A lost poll response is retried with the same commandId and exact bytes.
    if (reply(res, { ok: true, result: { command: slot.command } }, slot.bytes)) slot.delivered = true;
  }

  function poll(workerId, res) {
    const slot = commands.get(workerId);
    if (slot) return deliver(slot, res);
    check(!polls.has(workerId), 'CONFLICT');
    const timer = setTimeout(() => reply(takePoll(workerId), IDLE), POLL_MS);
    polls.set(workerId, { res, timer });
    res.once('close', () => {
      if (polls.get(workerId)?.res === res) takePoll(workerId);
    });
  }

  // Both HTTP requesters and delegated checkpoints use the same admission,
  // in-flight limits, provider slot, deadlines and confirmed M4 result.
  function dispatch(principal, header, bytes, raw, { res, resolve, guard }) {
    validateCommand(header, bytes);
    if (res && header.objectId) check(!checkpoints.dedicated(header.allocationId), 'FORBIDDEN');
    const respond = res ? (outcome, data) => reply(res, outcome, data)
      : (outcome, data) => resolve({ ...outcome, bytes: data });
    const now = Date.now();
    const slot = store.begin(principal, header, digest(raw), bytes.length, commands, now);
    if (slot.outcome) return respond(slot.outcome);
    if (slot.waiting) {
      // Allow a single duplicate requester to join the in-flight mutation.
      const active = commands.get(slot.workerId);
      check(active?.command.commandId === slot.waiting && active.waiters.size < 2, 'UNAVAILABLE');
      active.waiters.add(respond);
      res?.once('close', () => active.waiters.delete(respond));
      return;
    }
    slot.waiters = new Set([respond]);
    slot.guard = guard;
    slot.bytes = bytes;
    slot.deadline = Math.min(slot.expiresAt, now + COMMAND_MS);
    slot.timer = setTimeout(() => deadline(slot, Date.now()), slot.deadline - now);
    commands.set(slot.workerId, slot);
    // An aborted HTTP response is not permission to execute a mutation twice.
    res?.once('close', () => slot.waiters.delete(respond));
    const waiting = takePoll(slot.workerId);
    if (waiting) deliver(slot, waiting);
  }

  function result(workerId, header, bytes, raw, res) {
    const { bootId, commandId } = header;
    check(validId(commandId));
    const hash = digest(raw);
    const now = Date.now();
    const slot = commands.get(workerId);
    if (slot?.command.commandId !== commandId) {
      // An ACK may have been lost. Do not replay old telemetry or usage.
      check(store.acknowledged(workerId, bootId, commandId, hash, now), 'STALE');
      return reply(res, ACCEPTED);
    }
    check(slot.delivered && slot.command.bootId === bootId && !deadline(slot, now), 'STALE');
    let outcome;
    try { outcome = store.complete(slot, header, bytes.length, hash, now, bytes.length ? digest(bytes) : undefined); }
    catch (err) {
      // A newer poll can overtake a delayed result. Keep the original deadline
      // and pending command so a fresh redelivery can still confirm it.
      if (!(err instanceof ReportSequenceError)) cancel(slot, 'UNAVAILABLE');
      throw err;
    }
    finish(slot, outcome, bytes);
    reply(res, ACCEPTED);
  }

  function worker(workerId, action, raw, res) {
    const { header, bytes } = decodeFrame(raw);
    const { bootId, telemetry } = header;
    check(validId(bootId));
    if (action === 'result') return result(workerId, header, bytes, raw, res);
    check(!bytes.length);
    if (action === 'bye') {
      fields(header, 'bootId');
      store.bye(workerId, bootId);
      disconnect(workerId);
      return reply(res, ACCEPTED);
    }
    fields(header, 'bootId', 'telemetry');
    const changed = store.report(workerId, bootId, telemetry, Date.now(), action === 'hello');
    if (changed) disconnect(workerId);
    if (action === 'poll') return poll(workerId, res);
    reply(res, ACCEPTED);
  }

  async function handle(req, res) {
    if (!req.url.startsWith('/api/ram/')) return false;
    try {
      check(!closed && reading.size < MAX_READING && responses.size < MAX_RESPONSES, 'UNAVAILABLE');
      check(req.method === 'POST' && !req.url.includes('?'));
      const requestPath = /^\/api\/ram\/v1\/request\/([\w-]{1,64})$/.exec(req.url);
      const workerPath = /^\/api\/ram\/v1\/worker\/([\w-]{1,64})\/(hello|poll|result|bye|checkpoint)$/.exec(req.url);
      check(requestPath || workerPath, 'NOT_FOUND');
      check(req.headers['content-type']?.trim().toLowerCase() === TYPE && !req.headers['content-encoding']);
      responses.add(res);
      const timer = setTimeout(() => res.destroy(), 3 * COMMAND_MS);
      res.once('close', () => {
        clearTimeout(timer);
        responses.delete(res);
      });
      reading.add(res);
      const bodyTimer = setTimeout(() => {
        res.shouldKeepAlive = false;
        reply(res, { ok: false, code: 'TIMEOUT' });
      }, COMMAND_MS);
      let raw;
      try { raw = await readFrame(req); }
      finally { clearTimeout(bodyTimer); reading.delete(res); }
      if (closed || res.writableEnded || res.destroyed) return true;
      if (workerPath) {
        const [, id, action] = workerPath;
        const row = auth.worker(req, id, raw);
        check(row.id === id, 'UNAUTHORIZED');
        if (action === 'checkpoint') {
          const { header, bytes } = decodeFrame(raw);
          const response = await checkpoints.worker(row, header, bytes);
          reply(res, { ok: true, result: response.result }, response.bytes);
        } else worker(id, action, raw, res);
      } else {
        const { header, bytes } = decodeFrame(raw);
        const principal = auth.requester(req, requestPath[1], raw, header.jobId);
        if (header.op === 'bindCheckpoint') {
          const result = checkpoints.bind(principal, header, bytes, digest(raw));
          reply(res, { ok: true, result });
        } else dispatch(principal, header, bytes, raw, { res });
      }
    } catch (err) {
      if (!req.complete || closed) res.shouldKeepAlive = false;
      reply(res, { ok: false, code: err.code });
    }
    return true;
  }

  function sweep(now = Date.now()) {
    if (closed) return;
    for (const workerId of store.sweep(now)) disconnect(workerId);
    for (const slot of commands.values()) deadline(slot, now);
  }

  const interval = setInterval(() => {
    try { sweep(); } catch { close(); }
  }, Math.min(1000, Math.max(100, cfg?.sweepMs || 1000)));
  interval.unref();

  function close() {
    if (closed) return;
    closed = true;
    clearInterval(interval);
    try { store.close(); } catch { /* Startup fences interrupted sessions too. */ }
    for (const res of responses) res.shouldKeepAlive = false;
    for (const workerId of polls.keys()) disconnect(workerId);
    for (const slot of commands.values()) finish(slot, OFFLINE);
    for (const res of reading) reply(res, OFFLINE);
  }

  return { handle, sweep, close };
}
