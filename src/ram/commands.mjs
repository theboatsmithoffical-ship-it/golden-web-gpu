import { createHash } from 'node:crypto';

const MAX_CHUNK = 262_144;
const MAX_OBJECT = 67_108_864;
const EMPTY = new Uint8Array(0);

function invalid(message) {
  throw Object.assign(new Error(message), { code: 'INVALID', status: 400 });
}

function tooLarge(message) {
  throw Object.assign(new Error(message), { code: 'TOO_LARGE', status: 413 });
}

function isRecord(value) {
  if (value === null || typeof value !== 'object') return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

export function validId(value) {
  return typeof value === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(value);
}

const uint = value => Number.isSafeInteger(value) && value >= 0;
const positive = value => uint(value) && value > 0;
const zero = value => value === 0;
const ttlMs = value => uint(value) && value >= 1000 && value <= 300_000;

const request = { requestId: validId, jobId: validId };
const lease = { ...request, allocationId: validId, bootId: validId, leaseVersion: positive };
const object = { ...lease, objectId: validId };
const versioned = { ...object, generation: positive };
const upload = { ...versioned, uploadId: validId, totalBytes: positive, offset: zero, chunkOffset: uint };
const uploadHashes = ['chunkSha256', 'uploadSha256'];

const commands = {
  reserve: { ...request, bytes: positive, ttlMs, workerId: validId },
  renew: { ...lease, ttlMs },
  release: lease,
  metadata: object,
  get: { ...versioned, offset: uint, length: positive },
  delete: versioned,
  create: { ...upload, generation: zero },
  put: upload,
  patch: { ...upload, offset: uint },
};

export function validateCommand(header, bytes = EMPTY) {
  if (!isRecord(header) || !Object.hasOwn(header, 'op') ||
      typeof header.op !== 'string' || !Object.hasOwn(commands, header.op)) {
    invalid('Invalid command operation');
  }
  const { op } = header;
  const fields = commands[op];
  const isUpload = op === 'create' || op === 'put' || op === 'patch';
  for (const key of Reflect.ownKeys(header)) {
    if (isUpload && uploadHashes.includes(key)) continue; // Check hashes after size and range errors.
    if (key !== 'op' && !Object.hasOwn(fields, key)) invalid('Unknown command field');
  }
  for (const [key, check] of Object.entries(fields)) {
    if (!Object.hasOwn(header, key)) {
      if (key === 'workerId') continue;
      invalid(`Missing ${key}`);
    }
    if (!check(header[key])) invalid(`Invalid ${key}`);
  }

  if (!(bytes instanceof Uint8Array)) invalid('Expected a byte payload');
  if (bytes.byteLength > MAX_CHUNK) tooLarge('Payload exceeds chunk limit');
  // Compare with the remaining space so even safe-integer offsets cannot overflow.
  if (isUpload) {
    if (!bytes.byteLength) invalid('Missing upload payload');
    if (header.totalBytes > MAX_OBJECT - header.offset) tooLarge('Upload exceeds object limit');
    if (header.chunkOffset > header.totalBytes - bytes.byteLength) invalid('Chunk exceeds upload size');
    for (const key of uploadHashes) {
      if (!Object.hasOwn(header, key) || typeof header[key] !== 'string' || !/^[0-9a-f]{64}$/.test(header[key])) {
        invalid(`Invalid ${key}`);
      }
    }
    if (createHash('sha256').update(bytes).digest('hex') !== header.chunkSha256) invalid('Chunk SHA-256 mismatch');
    if (bytes.byteLength === header.totalBytes && header.uploadSha256 !== header.chunkSha256) {
      invalid('Upload SHA-256 mismatch');
    }
  } else {
    if (bytes.byteLength) invalid('Unexpected payload');
    if (op === 'get' && (header.length > MAX_CHUNK || header.length > MAX_OBJECT - header.offset)) {
      tooLarge('Read exceeds chunk or object limit');
    }
  }
  return header;
}

const counters = ['capacityBytes', 'reservedBytes', 'usedBytes', 'stagedBytes', 'contributableBytes'];
const text = value => typeof value === 'string' && value.trim().length > 0;
const hostFields = {
  totalBytes: uint,
  availableBytes: uint,
  hostUsedBytes: uint,
  swapUsedBytes: value => value === null || uint(value),
  pressurePct: value => uint(value) && value <= 100,
  platform: text,
  arch: text,
  sampledAt: uint,
};

export function validateTelemetry(t) {
  if (!isRecord(t)) invalid('Invalid telemetry');
  for (const key of counters) {
    if (!Object.hasOwn(t, key) || !uint(t[key])) invalid(`Invalid ${key}`);
  }
  if (!Object.hasOwn(t, 'pressure') || typeof t.pressure !== 'boolean') invalid('Invalid pressure');
  for (const [key, check] of Object.entries(hostFields)) {
    if (!Object.hasOwn(t, key) || !check(t[key])) invalid(`Invalid ${key}`);
  }
  if (t.capacityBytes > t.totalBytes || t.availableBytes > t.totalBytes ||
      t.hostUsedBytes !== t.totalBytes - t.availableBytes) {
    invalid('Inconsistent host memory counters');
  }
  if (Object.hasOwn(t, 'hostHeadroomBytes') &&
      (!uint(t.hostHeadroomBytes) || t.hostHeadroomBytes > t.availableBytes)) {
    invalid('Invalid hostHeadroomBytes');
  }
  // Raw engine samples have neither limit. The signing worker supplies the
  // pair together, with a zero runner budget reserved for RAM-only mode.
  const hasRunner = Object.hasOwn(t, 'runnerBytes');
  const hasMax = Object.hasOwn(t, 'maxRamBytes');
  if (hasRunner || hasMax) {
    if (!hasRunner || !uint(t.runnerBytes)) invalid('Invalid runnerBytes');
    if (!hasMax || !positive(t.maxRamBytes)) invalid('Invalid maxRamBytes');
    if (t.runnerBytes > t.maxRamBytes) invalid('Runner exceeds owner RAM budget');
  }
  // A failed probe can drop capacity below live reservations until cleanup.
  // Outside pressure a negative remainder rejects even a zero contribution.
  const remaining = t.pressure ? 0 : Math.min(t.capacityBytes - t.reservedBytes, t.availableBytes);
  if (t.usedBytes > t.reservedBytes - t.stagedBytes || t.contributableBytes > remaining) {
    invalid('Inconsistent RAM accounting');
  }
  return t;
}
