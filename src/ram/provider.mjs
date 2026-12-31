// Local consent and trust checks run before enrollment, including for cached workers.
import { createPrivateKey, X509Certificate } from 'node:crypto';
import fs from 'node:fs';
import { request } from 'node:https';
import path from 'node:path';

const MIB = 1024 * 1024;
const MAX_MIB = Math.floor(Number.MAX_SAFE_INTEGER / MIB);

function httpsOrigin(value) {
  if (typeof value !== 'string' || !/^https:\/\/[^/?#@\\\s]+\/?$/i.test(value) || !URL.canParse(value)) {
    throw new Error('RAM coordinator must be an HTTPS origin without credentials, path, query or fragment');
  }
  return new URL(value).origin;
}

export function checkRamCredentials(creds, coordinator) {
  if (httpsOrigin(creds?.coordinator) !== httpsOrigin(coordinator)) {
    throw new Error('RAM worker credentials belong to another coordinator origin');
  }
  if (typeof creds.workerId !== 'string' || !/^[A-Za-z0-9_-]{1,64}$/.test(creds.workerId)) {
    throw new Error('Invalid RAM worker ID');
  }
  try {
    if (typeof creds.privateKey === 'string' && createPrivateKey(creds.privateKey).asymmetricKeyType === 'ed25519') return;
  } catch { /* Never print key material or fall back to bearer auth. */ }
  throw new Error('RAM worker credentials require an Ed25519 private key');
}

// The bootstrap and legacy JSON worker API must use the same pinned CA as the
// framed relay. node:https never follows redirects and needs no global TLS changes.
function workerFetch(origin, ca) {
  async function receive(res) {
    const status = res.statusCode;
    if (status < 200 || status >= 300) {
      res.destroy();
      if (status >= 300 && status < 400) throw new Error('RAM worker redirects are forbidden');
      throw new Error(`Worker request failed (HTTP ${status})`);
    }
    const chunks = [];
    let length = 0;
    for await (const chunk of res) {
      length += chunk.length;
      if (length > 1_000_000) throw new Error('Worker response exceeds limit');
      chunks.push(chunk);
    }
    return new Response(Buffer.concat(chunks, length), { status });
  }

  return async (url, { method, headers, body }) => {
    const dest = new URL(url);
    if (dest.origin !== origin || dest.username || dest.password || !dest.pathname.startsWith('/api/workers/')) {
      throw new Error('Unexpected RAM worker endpoint');
    }
    return new Promise((resolve, reject) => {
      const req = request(dest, {
        method, headers, ca, rejectUnauthorized: true, minVersion: 'TLSv1.2',
        signal: AbortSignal.timeout(10_000),
      }, (res) => receive(res).then(resolve, reject));
      req.on('error', reject);
      req.end(body);
    });
  };
}

export function readRamOptions(args, env = process.env) {
  const only = args.includes('--ram-only');
  if (!args.includes('--ram') && env.GW_RAM_ENABLED !== '1') {
    if (only) throw new Error('--ram-only requires --ram or GW_RAM_ENABLED=1');
    return null;
  }
  if (args.some(arg => /^--(?:tls-)?insecure(?:=|$)/.test(arg)) ||
      /^(1|true|yes|on)$/i.test(env.GW_TLS_INSECURE?.trim()) ||
      /^(0|false)$/i.test(env.NODE_TLS_REJECT_UNAUTHORIZED?.trim())) {
    throw new Error('RAM requires verified TLS; insecure mode is forbidden');
  }

  const known = new Set(['--ram', '--ram-only']);
  function option(name, fallback) {
    const flag = `--${name}`;
    known.add(flag);
    const i = args.indexOf(flag);
    if (i < 0) return fallback;
    if (i !== args.lastIndexOf(flag) || !args[i + 1]?.trim() || args[i + 1].startsWith('--')) {
      throw new Error(`${flag} requires exactly one value`);
    }
    return args[i + 1];
  }
  function integer(name, fallback, min = 1, max = Number.MAX_SAFE_INTEGER) {
    const key = `GW_${name.toUpperCase().replaceAll('-', '_')}`;
    const raw = option(name, env[key] ?? fallback);
    const n = Number(raw);
    if (!/^\d+$/.test(raw) || !Number.isSafeInteger(n) || n < min || n > max) {
      throw new Error(`--${name} must be an integer in ${min}..${max}`);
    }
    return n;
  }

  const coordinator = httpsOrigin(option('coordinator', env.GW_COORDINATOR));
  const limits = {
    capacityBytes: integer('ram-mb', undefined, 1, MAX_MIB) * MIB,
    minFreeBytes: integer('ram-min-free-mb', 512, 0, MAX_MIB) * MIB,
    maxPercent: integer('ram-max-percent', 100, 1, 100),
    maxAllocations: integer('ram-max-allocations', 16),
    maxPressurePct: integer('ram-max-pressure-pct', 90, 1, 100),
    maxLifetimeMs: integer('ram-max-lifetime-ms', 3_600_000, 1000, Number.MAX_SAFE_INTEGER - Date.now()),
  };
  const caPath = option('ca', env.GW_TLS_CA);
  const binPath = option('ram-bin', env.GW_RAM_BIN);
  option('creds'); // Do not let a missing path consume another flag.
  if (args.some(arg => arg.startsWith('--ram-') && !known.has(arg))) throw new Error('Unknown RAM option');
  if (!caPath) throw new Error('RAM requires --ca or GW_TLS_CA (PEM certificate)');
  if (!binPath) throw new Error('RAM requires --ram-bin or GW_RAM_BIN');
  const ca = fs.readFileSync(path.resolve(caPath));
  if (!ca.includes('-----BEGIN CERTIFICATE-----')) throw new Error('RAM requires a PEM CA certificate');
  new X509Certificate(ca);
  const bin = path.resolve(binPath);
  if (!fs.statSync(bin).isFile()) throw new Error('--ram-bin must name an executable file');
  fs.accessSync(bin, fs.constants.X_OK);
  return { coordinator, only, ca, bin, ...limits, fetchImpl: workerFetch(coordinator, ca) };
}
