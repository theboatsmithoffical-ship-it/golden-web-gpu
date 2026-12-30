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

// Reconstruct the only possible successful reply from the *dispatched* command
// and previously acknowledged metadata. The worker doesn't choose the fence,
// lease size, range, next upload offset or generation it gets credit for.
function expectedResult({ command: c, workerId, reservedBytes, objectSize, generation, payloadSize }) {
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
    case 'metadata': return { objectId: c.objectId, generation, sizeBytes: objectSize };
    case 'get':
      return { objectId: c.objectId, generation, sizeBytes: objectSize, offset: c.offset, length: c.length };
    case 'create':
    case 'put':
    case 'patch': {
      const nextOffset = c.chunkOffset + payloadSize;
      if (nextOffset < c.totalBytes) return { published: false, uploadId: c.uploadId, nextOffset };
      return {
        published: true, objectId: c.objectId, generation: c.generation + 1,
        sizeBytes: c.op === 'patch' ? objectSize : c.totalBytes,
      };
    }
    default: throw new Error('Unknown RAM operation');
  }
}

export function confirm(slot, header, replySize) {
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
  const result = expectedResult(slot);
  fields(header.result, ...Object.keys(result));
  check(Object.entries(result).every(([key, value]) => header.result[key] === value));
  if (c.op !== 'release') check(header.telemetry.reservedBytes >= slot.reservedBytes);
  if (result.published === true) check(header.telemetry.usedBytes >= result.sizeBytes);
  if (result.published === false) check(header.telemetry.stagedBytes >= result.nextOffset);
  return { ok: true, result };
}
