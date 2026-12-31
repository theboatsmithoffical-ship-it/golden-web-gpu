// Only protocol codes and checked result fields may cross back to a requester.
// In particular, never persist or forward arbitrary diagnostics from a worker.
const statuses = {
  INVALID: 400, UNAUTHORIZED: 401, FORBIDDEN: 403, NOT_FOUND: 404,
  STALE: 409, CONFLICT: 409, TOO_LARGE: 413,
  UNAVAILABLE: 503, PRESSURE: 503, CAPACITY: 503, TIMEOUT: 504,
};

export function statusOf(code) {
  return typeof code === 'string' && Object.hasOwn(statuses, code) ? statuses[code] : undefined;
}

export function check(condition, code = 'INVALID') {
  if (!condition) throw Object.assign(new Error(code), { code, status: statusOf(code) });
}

export function fields(value, ...keys) {
  check(value && typeof value === 'object' && !Array.isArray(value) &&
    Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key)));
}

export function isWrite(op) {
  return op === 'create' || op === 'put' || op === 'patch';
}

function checkedSha256(value) {
  check(typeof value === 'string' && /^[0-9a-f]{64}$/.test(value));
  return value;
}

// Reconstruct the only possible successful reply from the *dispatched* command
// and previously acknowledged metadata. The worker doesn't choose the fence,
// lease size, range, next upload offset or generation it gets credit for.
function expectedResult(slot, replySha256, patchSha256) {
  const { command: c, workerId, reservedBytes, objectSize, generation, payloadSize } = slot;
  switch (c.op) {
    case 'reserve':
    case 'renew':
      return {
        allocationId: c.allocationId, bootId: c.bootId, workerId, bytes: reservedBytes,
        leaseVersion: c.op === 'renew' ? c.leaseVersion + 1 : 1,
        expiresAt: c.op === 'renew' ? c.newExpiresAt : c.expiresAt,
      };
    case 'release': return { released: true };
    case 'delete': return { deleted: true };
    case 'metadata':
    case 'get': {
      const meta = { objectId: c.objectId, generation, sizeBytes: objectSize,
        objectSha256: checkedSha256(slot.objectSha256) };
      if (c.op === 'metadata') return meta;
      // A full read in one chunk must also reproduce the committed digest.
      if (c.offset === 0 && c.length === objectSize) check(replySha256 === meta.objectSha256);
      return { ...meta, offset: c.offset, length: c.length, chunkSha256: checkedSha256(replySha256) };
    }
    case 'create':
    case 'put':
    case 'patch': {
      const nextOffset = c.chunkOffset + payloadSize;
      if (nextOffset < c.totalBytes) return { published: false, uploadId: c.uploadId, nextOffset };
      check(nextOffset === c.totalBytes);
      return {
        published: true, objectId: c.objectId, generation: c.generation + 1,
        sizeBytes: c.op === 'patch' ? objectSize : c.totalBytes,
        // A patch upload covers only the replacement slice. Only the engine
        // has the full updated object; pin its digest for subsequent reads.
        objectSha256: checkedSha256(c.op === 'patch' ? patchSha256 : c.uploadSha256),
      };
    }
    default: throw new Error('Unknown RAM operation');
  }
}

// replySha256 comes from hashing the actual reply payload at the coordinator,
// independently of the worker's result fields and the signed frame digest.
export function confirm(slot, header, replySize, replySha256) {
  const { command: c } = slot;
  check(header.bootId === c.bootId && header.commandId === c.commandId, 'STALE');
  const common = ['bootId', 'commandId', 'ok', 'telemetry'];
  if (header.ok === false) {
    fields(header, ...common, 'code', 'error');
    check(statusOf(header.code) && typeof header.error === 'string' && replySize === 0);
    return { ok: false, code: header.code };
  }
  fields(header, ...common, 'result');
  check(header.ok === true && replySize === (c.op === 'get' ? c.length : 0));
  const result = expectedResult(slot, replySha256, header.result?.objectSha256);
  fields(header.result, ...Object.keys(result));
  check(Object.entries(result).every(([key, value]) => header.result[key] === value));
  if (c.op !== 'release') check(header.telemetry.reservedBytes >= slot.reservedBytes);
  if (result.published === true) check(header.telemetry.usedBytes >= result.sizeBytes);
  if (result.published === false) check(header.telemetry.stagedBytes >= result.nextOffset);
  return { ok: true, result };
}
