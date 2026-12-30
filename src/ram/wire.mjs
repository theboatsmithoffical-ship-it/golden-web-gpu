// RAM v1: two unsigned big-endian byte lengths, UTF-8 JSON, then opaque bytes.
const PREFIX = 8;
export const MAX_HEADER = 8192;
export const MAX_CHUNK = 256 * 1024;
export const MAX_FRAME = PREFIX + MAX_HEADER + MAX_CHUNK;

const utf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

class FrameError extends Error {
  constructor(message, status = 400) {
    super(message);
    this.status = status;
    this.code = status === 413 ? 'TOO_LARGE' : 'INVALID';
  }
}

function frameSize(headerLength, payloadLength) {
  if (headerLength > MAX_HEADER || payloadLength > MAX_CHUNK) {
    throw new FrameError('RAM header or payload exceeds limit', 413);
  }
  if (headerLength < 2) throw new FrameError('Missing RAM header');
  return PREFIX + headerLength + payloadLength;
}

export function encodeFrame(header, bytes = Buffer.alloc(0)) {
  if (!Buffer.isBuffer(bytes)) throw new FrameError('RAM payload must be a Buffer');
  let json;
  try { json = JSON.stringify(header); }
  catch { throw new FrameError('Cannot serialize RAM header'); }
  if (json?.[0] !== '{') throw new FrameError('RAM header must be a JSON object');

  const headerLength = Buffer.byteLength(json);
  const frame = Buffer.alloc(frameSize(headerLength, bytes.length));
  frame.writeUInt32BE(headerLength, 0);
  frame.writeUInt32BE(bytes.length, 4);
  frame.write(json, PREFIX, headerLength, 'utf8');
  frame.set(bytes, PREFIX + headerLength);
  return frame;
}

export function decodeFrame(buffer) {
  if (!Buffer.isBuffer(buffer)) throw new FrameError('RAM frame must be a Buffer');
  if (buffer.length > MAX_FRAME) throw new FrameError('RAM frame exceeds limit', 413);
  if (buffer.length < PREFIX) throw new FrameError('Truncated RAM prefix');
  const headerLength = buffer.readUInt32BE(0);
  if (buffer.length !== frameSize(headerLength, buffer.readUInt32BE(4))) {
    throw new FrameError('RAM frame length mismatch');
  }
  const end = PREFIX + headerLength;
  let header;
  try { header = JSON.parse(utf8.decode(buffer.subarray(PREFIX, end))); }
  catch { throw new FrameError('Invalid UTF-8 or JSON in RAM header'); }
  if (header === null || typeof header !== 'object' || Array.isArray(header)) {
    throw new FrameError('RAM header must be a JSON object');
  }
  return { header, bytes: buffer.subarray(end) };
}

// Read exactly one HTTP body. Keep the signed representation intact for the
// caller to authenticate before decoding. Never accumulate a list of fragments.
export async function readFrame(stream) {
  if (Number(stream.headers?.['content-length']) > MAX_FRAME) {
    throw new FrameError('RAM body exceeds limit', 413);
  }
  // Leave the HTTP socket available for an error response on early rejection.
  const chunks = stream.iterator?.({ destroyOnReturn: false }) ?? stream;
  const prefix = Buffer.alloc(PREFIX);
  let frame;
  let used = 0;
  for await (let chunk of chunks) {
    if (!(chunk instanceof Uint8Array)) throw new FrameError('Expected binary RAM body');
    if (used + chunk.length > MAX_FRAME) throw new FrameError('RAM body exceeds limit', 413);
    if (!frame) {
      const n = Math.min(PREFIX - used, chunk.length);
      prefix.set(chunk.subarray(0, n), used);
      used += n;
      if (used < PREFIX) continue;
      frame = Buffer.alloc(frameSize(prefix.readUInt32BE(0), prefix.readUInt32BE(4)));
      frame.set(prefix);
      chunk = chunk.subarray(n);
    }
    if (used + chunk.length > frame.length) throw new FrameError('Trailing RAM body bytes');
    frame.set(chunk, used);
    used += chunk.length;
  }
  if (!frame || used !== frame.length) throw new FrameError('Truncated RAM body');
  return frame;
}
