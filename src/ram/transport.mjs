import { createPrivateKey, KeyObject, randomUUID, sign, X509Certificate } from 'node:crypto';
import { Agent, request } from 'node:https';
import { workerSignatureMessage } from '../network.mjs';
import { redactString } from '../redact.mjs';
import { decodeFrame, encodeFrame, readFrame } from './wire.mjs';

const MAX_IN_FLIGHT = 8;
const FRAME_TYPE = 'application/octet-stream';

function failure(code, message, status = 0) {
  return Object.assign(new Error(message), { code, status });
}

function requireVerification({ insecure, tlsInsecure, rejectUnauthorized = true }) {
  if (insecure || tlsInsecure || !rejectUnauthorized || process.argv.includes('--insecure') ||
      /^(1|true|yes|on)$/i.test(process.env.GW_TLS_INSECURE?.trim()) ||
      /^(0|false)$/i.test(process.env.NODE_TLS_REJECT_UNAUTHORIZED?.trim())) {
    throw failure('INVALID', 'RAM requires verified TLS; insecure mode is forbidden');
  }
}

async function receive(res) {
  const status = res.statusCode;
  if (status >= 300 && status < 400) {
    res.destroy();
    throw failure('REDIRECT', 'RAM redirects are forbidden', status);
  }
  const invalid = () => failure('BAD_RESPONSE', 'Invalid RAM coordinator response', status);
  if (res.headers['content-type']?.split(';', 1)[0].trim().toLowerCase() !== FRAME_TYPE) {
    res.destroy();
    throw invalid();
  }

  let frame;
  try {
    frame = decodeFrame(await readFrame(res));
  } catch {
    // readFrame can reject before the HTTP body is drained. Don't pool that socket.
    res.destroy();
    throw invalid();
  }
  const { header, bytes } = frame;
  if (header.ok === false && typeof header.code === 'string' && header.code && typeof header.error === 'string') {
    throw failure(header.code, redactString(header.error), status);
  }
  if (status < 200 || status >= 300 || header.ok !== true || !Object.hasOwn(header, 'result')) throw invalid();
  return { result: header.result, bytes };
}

export function createRamTransport(config) {
  requireVerification(config);
  const { coordinator, ca, privateKey } = config;
  const url = coordinator instanceof URL ? coordinator.href : coordinator;
  if (typeof url !== 'string' || !/^https:\/\/[^/?#@\\\s]+\/?$/i.test(url) || !URL.canParse(url)) {
    throw failure('INVALID', 'RAM coordinator must be an HTTPS origin without userinfo, path, query or fragment');
  }
  const origin = new URL(url);
  if (!Buffer.isBuffer(ca) || !ca.includes('-----BEGIN CERTIFICATE-----')) {
    throw failure('INVALID', 'RAM requires a PEM CA certificate Buffer');
  }
  try { new X509Certificate(ca); }
  catch { throw failure('INVALID', 'Invalid RAM CA certificate'); }
  const key = privateKey instanceof KeyObject ? privateKey : createPrivateKey(privateKey);
  if (key.type !== 'private' || key.asymmetricKeyType !== 'ed25519') {
    throw failure('INVALID', 'RAM requires an Ed25519 private key');
  }

  const agent = new Agent({
    ca: Buffer.from(ca), rejectUnauthorized: true, minVersion: 'TLSv1.2',
    keepAlive: true, maxSockets: MAX_IN_FLIGHT, maxFreeSockets: 2,
  });
  const pending = new Set();
  let closed = false;

  async function post(path, header, bytes, options = {}) {
    requireVerification(options);
    const { signal, timeoutMs = 20_000 } = options;
    if (closed) throw failure('CLOSED', 'RAM transport is closed');
    // Only literal v1 route and ID segments. Never resolve a caller-supplied URL.
    if (typeof path !== 'string' || !/^\/api\/ram\/v1\/[\w-]+(?:\/[\w-]+)*$/.test(path)) {
      throw failure('INVALID', 'Invalid RAM v1 path', 400);
    }
    if (!Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 0x7fffffff) {
      throw failure('INVALID', 'Invalid RAM request timeout', 400);
    }
    const aborted = () => Object.assign(failure('ABORT_ERR', 'RAM request aborted'), { name: 'AbortError' });
    if (signal?.aborted) throw aborted();
    // Backpressure before encoding: don't queue an unbounded number of frames in the agent.
    if (pending.size >= MAX_IN_FLIGHT) throw failure('UNAVAILABLE', 'RAM transport is busy', 503);

    const frame = encodeFrame(header, bytes);
    const ts = String(Date.now());
    const nonce = randomUUID();
    const message = workerSignatureMessage('POST', path, ts, nonce, frame);
    const signature = sign(null, Buffer.from(message), key).toString('base64');
    const { promise, resolve, reject } = Promise.withResolvers();
    const req = request(origin, {
      agent, method: 'POST', path,
      headers: {
        'content-type': FRAME_TYPE, 'content-length': frame.length,
        'x-gw-ts': ts, 'x-gw-nonce': nonce, 'x-gw-sig': signature,
      },
    }, (res) => receive(res).then(resolve, reject));
    req.on('error', (err) => reject(failure(err.code || 'UNAVAILABLE', err.message)));

    // One deadline covers connection, TLS, upload and the entire response, even a slow drip.
    function cancel(err) {
      reject(err);
      req.destroy();
    }
    const onAbort = () => cancel(aborted());
    const timer = setTimeout(() => cancel(failure('TIMEOUT', 'RAM request timed out', 504)), timeoutMs);
    pending.add(cancel);
    signal?.addEventListener('abort', onAbort, { once: true });
    try {
      req.end(frame);
      return await promise;
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      pending.delete(cancel);
    }
  }

  function close() {
    if (closed) return;
    closed = true;
    for (const cancel of pending) cancel(failure('CLOSED', 'RAM transport is closed'));
    agent.destroy();
  }

  return { post, close };
}
