import { createHash, randomUUID } from 'node:crypto';
import { createRamTransport } from './transport.mjs';
import { MAX_CHUNK } from './wire.mjs';

const MAX_OBJECT = 64 * 1024 * 1024;
const LEASE = ['allocationId', 'bootId', 'leaseVersion'];
const OBJECT = [...LEASE, 'objectId'];
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');
const isSha256 = value => typeof value === 'string' && /^[0-9a-f]{64}$/.test(value);
const isId = value => typeof value === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(value);
const positive = n => Number.isSafeInteger(n) && n > 0;
const record = value => value !== null && typeof value === 'object' && !Array.isArray(value) && !Buffer.isBuffer(value);

function fail(message, code = 'INVALID', status = 400) {
  throw Object.assign(new Error(message), { code, status });
}

function expectReply(ok) {
  if (!ok) fail('Inconsistent RAM response', 'UNAVAILABLE', 503);
}

function checkRange(offset, length, limit = MAX_OBJECT) {
  if (!Number.isSafeInteger(offset) || offset < 0 || !positive(length)) fail('Invalid RAM range');
  if (length > limit || offset > MAX_OBJECT - length) fail('RAM range exceeds limit', 'TOO_LARGE', 413);
}

// A reservation result can be passed directly to helpers. Never forward its
// accounting fields, or let extra arguments override the operation or job.
function pick(args, fields) {
  if (!record(args)) fail('Expected RAM arguments');
  const out = {};
  for (const key of fields) if (args[key] !== undefined) out[key] = args[key];
  return out;
}

function checkReply(h, sentLength, reply) {
  expectReply(record(reply?.result) && Buffer.isBuffer(reply.bytes));
  const { result: r, bytes } = reply;
  expectReply(h.op === 'get' || bytes.length === 0);
  switch (h.op) {
    case 'reserve':
    case 'renew':
      expectReply(isId(r.allocationId) && isId(r.bootId) && isId(r.workerId) &&
        positive(r.leaseVersion) && positive(r.bytes) && positive(r.expiresAt));
      if (h.op === 'reserve') {
        expectReply(r.leaseVersion === 1 && r.bytes === h.bytes &&
          (h.workerId === undefined || r.workerId === h.workerId));
      } else {
        expectReply(r.allocationId === h.allocationId && r.bootId === h.bootId && r.leaseVersion === h.leaseVersion + 1);
      }
      return;
    case 'release': return expectReply(r.released === true);
    case 'bindCheckpoint':
      return expectReply(r.bound === true && r.computeJobId === h.computeJobId && Object.keys(r).length === 2);
    case 'delete': return expectReply(r.deleted === true);
    case 'create':
    case 'put':
    case 'patch': {
      const next = h.chunkOffset + sentLength;
      if (next < h.totalBytes) {
        return expectReply(r.published === false && r.uploadId === h.uploadId && r.nextOffset === next);
      }
      expectReply(next === h.totalBytes && r.published === true && r.generation === h.generation + 1);
      expectReply(h.op === 'patch' ? r.sizeBytes >= h.offset + h.totalBytes : r.sizeBytes === h.totalBytes);
      // A partial patch hashes only the replacement bytes, not the resulting object.
      if (h.op !== 'patch' || (h.offset === 0 && h.totalBytes === r.sizeBytes)) {
        expectReply(r.objectSha256 === h.uploadSha256);
      }
      break;
    }
    case 'get':
      expectReply(r.generation === h.generation && r.offset === h.offset && r.length === h.length &&
        bytes.length === h.length && r.offset + r.length <= r.sizeBytes);
      expectReply(r.chunkSha256 === sha256(bytes));
      if (r.offset === 0 && r.length === r.sizeBytes) expectReply(r.objectSha256 === r.chunkSha256);
      break;
    case 'metadata': break;
    default: fail('Unknown RAM operation');
  }
  expectReply(isId(r.objectId) && r.objectId === h.objectId && positive(r.generation) &&
    positive(r.sizeBytes) && r.sizeBytes <= MAX_OBJECT && isSha256(r.objectSha256));
}

export function createRamClient({ coordinator, ca, keyId, privateKey, jobId }) {
  if (!isId(keyId) || !isId(jobId)) fail('Invalid RAM key or job ID');
  const path = `/api/ram/v1/request/${keyId}`;
  const transport = createRamTransport({ coordinator, ca, privateKey });

  async function call(header, bytes = Buffer.alloc(0)) {
    if (!record(header) || !Buffer.isBuffer(bytes)) fail('Expected RAM header and binary payload');
    if (header.jobId !== undefined && header.jobId !== jobId) fail('RAM job ID mismatch');
    const { requestId = randomUUID() } = header;
    if (!isId(requestId)) fail('Invalid RAM request ID');
    if (bytes.length > MAX_CHUNK) fail('RAM chunk exceeds limit', 'TOO_LARGE', 413);
    const command = { ...header, requestId, jobId };
    if (command.op === 'bindCheckpoint' && (bytes.length || !isId(command.computeJobId) ||
        !isId(command.allocationId) || !isId(command.bootId) || !positive(command.leaseVersion) ||
        Object.keys(command).length !== 7)) fail('Invalid RAM checkpoint binding');
    if (command.op === 'get') checkRange(command.offset, command.length, MAX_CHUNK);
    if (command.op === 'create' || command.op === 'put' || command.op === 'patch') {
      const needChunk = command.chunkSha256 === undefined;
      const needUpload = command.uploadSha256 === undefined;
      if (needUpload && (command.chunkOffset !== 0 || command.totalBytes !== bytes.length)) {
        fail('Multi-chunk RAM writes require uploadSha256');
      }
      if (needChunk || needUpload) {
        const digest = sha256(bytes);
        if (needChunk) command.chunkSha256 = digest;
        if (needUpload) command.uploadSha256 = digest;
      }
    }
    // One ID per logical frame, assigned before the transport can retry it.
    const reply = await transport.post(path, command, bytes);
    checkReply(command, bytes.length, reply);
    return { result: reply.result, bytes: reply.bytes };
  }

  async function single(op, args, fields) {
    const { result } = await call({ op, ...pick(args, [...fields, 'requestId']) });
    return result;
  }

  async function upload(op, args, bytes) {
    const ref = pick(args, OBJECT);
    if (!Buffer.isBuffer(bytes)) fail('Expected RAM upload Buffer');
    const generation = op === 'create' && args.generation === undefined ? 0 : args.generation;
    if (op === 'create' ? generation !== 0 : !positive(generation)) fail('Invalid RAM write generation');
    const offset = op === 'patch' ? args.offset : 0;
    const totalBytes = bytes.length;
    checkRange(offset, totalBytes);
    const uploadId = randomUUID();
    const header = { op, ...ref, generation, uploadId, totalBytes, offset };
    // For a single chunk call() computes both digests in one pass.
    if (totalBytes > MAX_CHUNK) header.uploadSha256 = sha256(bytes);
    let result;
    for (let chunkOffset = 0; chunkOffset < totalBytes; chunkOffset += MAX_CHUNK) {
      const chunk = bytes.subarray(chunkOffset, chunkOffset + MAX_CHUNK);
      ({ result } = await call({ ...header, chunkOffset }, chunk));
    }
    return result;
  }

  async function get(args) {
    const ref = pick(args, OBJECT);
    const { generation, offset, length } = args;
    if (!positive(generation)) fail('Invalid RAM read generation');
    checkRange(offset, length);
    let output, sizeBytes, objectSha256;
    for (let done = 0; done < length; done += MAX_CHUNK) {
      const { result, bytes } = await call({
        op: 'get', ...ref, generation, offset: offset + done, length: Math.min(MAX_CHUNK, length - done),
      });
      if (done === 0) {
        sizeBytes = result.sizeBytes;
        objectSha256 = result.objectSha256;
        // call() validated this chunk. The full caller range may still overrun the object.
        if (offset + length > sizeBytes) fail('RAM read exceeds object size');
        output = Buffer.alloc(length);
      } else {
        expectReply(result.sizeBytes === sizeBytes && result.objectSha256 === objectSha256);
      }
      output.set(bytes, done);
    }
    // checkReply already verifies whole objects returned in one frame.
    if (offset === 0 && length === sizeBytes && length > MAX_CHUNK) expectReply(sha256(output) === objectSha256);
    return output;
  }

  return {
    call,
    reserve: args => single('reserve', args, ['bytes', 'ttlMs', 'workerId']),
    renew: args => single('renew', args, [...LEASE, 'ttlMs']),
    release: args => single('release', args, LEASE),
    bindCheckpoint: args => single('bindCheckpoint', args, ['computeJobId', ...LEASE]),
    metadata: args => single('metadata', args, OBJECT),
    delete: args => single('delete', args, [...OBJECT, 'generation']),
    create: (args, bytes) => upload('create', args, bytes),
    put: (args, bytes) => upload('put', args, bytes),
    patch: (args, bytes) => upload('patch', args, bytes),
    get,
    close: () => transport.close(),
  };
}
