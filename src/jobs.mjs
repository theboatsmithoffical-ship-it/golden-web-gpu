// Whitelisted deterministic job operations. Workers never run arbitrary code:
// they run one of these built-in pure functions. This is the main security
// property of the Phase-4 worker (see docs/security-threat-model.md).
import { createHash } from 'node:crypto';

export const OPS = ['sha256_iter', 'mandelbrot', 'text_stats'];

export function canonicalJson(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return '[' + value.map(canonicalJson).join(',') + ']';
  const keys = Object.keys(value).sort();
  return '{' + keys.map((k) => JSON.stringify(k) + ':' + canonicalJson(value[k])).join(',') + '}';
}

export function resultHash(result) {
  return createHash('sha256').update(canonicalJson(result)).digest('hex');
}

const MAX_ITERATIONS = 5_000_000;

function iteratedDigest(value, count) {
  let h = createHash('sha256').update(value);
  for (let i = 1; i < count; i++) h = createHash('sha256').update(h.digest());
  return h.digest('hex');
}

// Only unambiguous, splittable jobs qualify. Ordinary execution retains its
// historical iteration coercion and clamping, including for non-integer inputs.
export function sha256CheckpointIterations(spec) {
  const { iterations = 1000 } = spec ?? {};
  return spec?.op === 'sha256_iter' && Number.isSafeInteger(iterations) &&
    iterations >= 2 && iterations <= MAX_ITERATIONS ? iterations : 0;
}

// Supervisor-only runner protocol, deliberately not an operation in OPS_FN.
// Hex is confined to the JSON pipes; each iteration hashes raw digest bytes.
export function runSha256Slice(spec, slice) {
  const iterations = sha256CheckpointIterations(spec);
  const { phase, progress, stateHex } = slice ?? {};
  if (!Number.isSafeInteger(progress) || progress <= 0 || progress >= iterations) {
    throw new Error('Invalid SHA-256 slice boundary');
  }
  if (phase === 'prefix' && Object.keys(slice).length === 2) {
    const { input = 'golden-web' } = spec;
    return { progress, stateHex: iteratedDigest(String(input), progress) };
  }
  if (phase !== 'suffix' || Object.keys(slice).length !== 3 ||
      typeof stateHex !== 'string' || !/^[a-f0-9]{64}$/.test(stateHex)) {
    throw new Error('Invalid SHA-256 slice state');
  }
  const digest = iteratedDigest(Buffer.from(stateHex, 'hex'), iterations - progress);
  const result = { digest, iterations };
  return { result, hash: resultHash(result) };
}

const OPS_FN = {
  sha256_iter({ input = 'golden-web', iterations = 1000 }) {
    const n = Math.min(Math.max(1, Number(iterations) | 0), MAX_ITERATIONS);
    return { digest: iteratedDigest(String(input), n), iterations: n };
  },
  mandelbrot({ width = 64, height = 64, iterations = 200 }) {
    const w = Math.min(Math.max(1, Number(width) | 0), 512);
    const h = Math.min(Math.max(1, Number(height) | 0), 512);
    const maxIter = Math.min(Math.max(1, Number(iterations) | 0), 5000);
    let inside = 0;
    for (let y = 0; y < h; y++) {
      const ci = (y / h) * 2 - 1;
      for (let x = 0; x < w; x++) {
        const cr = (x / w) * 3 - 2;
        let zr = 0, zi = 0, iter = 0;
        while (zr * zr + zi * zi <= 4 && iter < maxIter) {
          const t = zr * zr - zi * zi + cr;
          zi = 2 * zr * zi + ci;
          zr = t;
          iter++;
        }
        if (iter === maxIter) inside++;
      }
    }
    return { inside, width: w, height: h, iterations: maxIter };
  },
  text_stats({ text = '' }) {
    const s = String(text);
    const words = s.toLowerCase().match(/[a-z0-9']+/g) || [];
    const freq = new Map();
    for (const w of words) freq.set(w, (freq.get(w) || 0) + 1);
    let topWord = null, topCount = 0;
    for (const [w, c] of [...freq.entries()].sort((a, b) => (b[1] - a[1]) || a[0].localeCompare(b[0]))) {
      if (topWord === null || c > topCount) { topWord = w; topCount = c; }
      if (topCount >= c) break;
    }
    return { chars: s.length, words: words.length, uniqueWords: freq.size, topWord, topCount };
  },
};

// Runs one deterministic operation and returns { result, hash }.
export function runOp(spec) {
  const op = spec?.op;
  const fn = OPS_FN[op];
  if (!fn) throw new Error(`Unsupported operation: ${op}. Allowed: ${OPS.join(', ')}`);
  const result = fn(spec);
  return { result, hash: resultHash(result) };
}
