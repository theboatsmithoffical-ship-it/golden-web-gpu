import assert from 'node:assert/strict';
import { generateKeyPairSync, hash, randomBytes } from 'node:crypto';
import https from 'node:https';
import { syncBuiltinESMExports } from 'node:module';
import { Readable, Writable } from 'node:stream';
import { test } from 'node:test';
import { rootCertificates } from 'node:tls';
import { createRamClient } from '../src/ram/client.mjs';
import { decodeFrame, encodeFrame, MAX_CHUNK } from '../src/ram/wire.mjs';

const ref = { allocationId: 'a', bootId: 'b', leaseVersion: 2, objectId: 'obj', generation: 7 };
const unavailable = { code: 'UNAVAILABLE', status: 503 };
const digest = bytes => hash('sha256', bytes, 'hex');

// Substitute only the HTTP exchange: observe the exact frames and nonces the
// real transport sends, and feed back even deliberately inconsistent replies.
function requester(t, reply) {
  const calls = [];
  const request = t.mock.method(https, 'request', (_, options, respond) => new Writable({
    write(raw, encoding, done) {
      const { header, bytes } = decodeFrame(raw);
      calls.push({ header, bytes, raw, path: options.path, nonce: options.headers['x-gw-nonce'] });
      const response = reply(header, bytes);
      if (response === null) return done(Object.assign(new Error('Lost acknowledgement'), { code: 'ECONNRESET' }));
      const frame = encodeFrame({ ok: true, result: response.result }, response.bytes);
      respond(Object.assign(Readable.from([frame]), {
        statusCode: 200, headers: { 'content-type': 'application/octet-stream' },
      }));
      done();
    },
  }));
  syncBuiltinESMExports();
  t.after(() => { request.mock.restore(); syncBuiltinESMExports(); });
  const client = createRamClient({
    coordinator: 'https://coordinator.test', ca: Buffer.from(rootCertificates[0]),
    keyId: 'key', jobId: 'job', privateKey: generateKeyPairSync('ed25519').privateKey,
  });
  t.after(() => client.close());
  return { client, calls };
}

test('bindCheckpoint retries send the same lease-only binding on the requester route', async t => {
  const result = { bound: true, computeJobId: 'compute_1' };
  const { client, calls } = requester(t, () => ({ result }));
  const args = { ...ref, computeJobId: 'compute_1', requestId: 'bind_1', bytes: 4096, workerId: 'w', jobId: 'ignored' };
  assert.deepEqual(await client.bindCheckpoint(args), result);
  await client.bindCheckpoint(args);
  assert.equal(calls[0].path, '/api/ram/v1/request/key');
  assert.deepEqual(calls[0].header, {
    op: 'bindCheckpoint', computeJobId: 'compute_1', allocationId: 'a', bootId: 'b',
    leaseVersion: 2, requestId: 'bind_1', jobId: 'job',
  });
  assert.equal(calls[0].bytes.length, 0);
  assert.deepEqual(calls[1].raw, calls[0].raw);
  assert.notEqual(calls[1].nonce, calls[0].nonce);
});

test('bindCheckpoint rejects a mismatched job, unsuccessful binding or unexpected bytes', async t => {
  const result = { bound: true, computeJobId: 'compute_1' };
  const replies = [{ result: { ...result, computeJobId: 'other' } }, { result: { ...result, bound: false } },
    { result, bytes: Buffer.alloc(32) }];
  const { client } = requester(t, () => replies.shift());
  while (replies.length) {
    await assert.rejects(client.bindCheckpoint({ ...ref, computeJobId: 'compute_1' }), unavailable);
  }
});

function readPart(source, { offset, length }) {
  const bytes = source.subarray(offset, offset + length);
  return {
    result: {
      objectId: ref.objectId, generation: ref.generation, sizeBytes: source.length, offset, length,
      objectSha256: digest(source), chunkSha256: digest(bytes),
    },
    bytes,
  };
}

test('get assembles a nonzero range through EOF with one pinned generation', async t => {
  const source = randomBytes(2 * MAX_CHUNK + 41);
  const { client, calls } = requester(t, h => readPart(source, h));
  const data = await client.get({ ...ref, offset: 13, length: source.length - 13 });
  assert.ok(data.equals(source.subarray(13)));
  assert.deepEqual(calls.map(({ header: h }) => [h.generation, h.offset, h.length]), [
    [7, 13, MAX_CHUNK], [7, 13 + MAX_CHUNK, MAX_CHUNK], [7, 13 + 2 * MAX_CHUNK, 28],
  ]);
});

test('get rejects a total range past EOF after one valid chunk as a caller error', async t => {
  const source = Buffer.alloc(MAX_CHUNK + 10);
  const { client, calls } = requester(t, h => readPart(source, h));
  await assert.rejects(client.get({ ...ref, offset: 10, length: MAX_CHUNK + 1 }), { code: 'INVALID', status: 400 });
  assert.equal(calls.length, 1);
});

test('get treats a first chunk contradicting its own size as a malformed reply', async t => {
  const source = Buffer.alloc(MAX_CHUNK + 1);
  const { client } = requester(t, h => {
    const part = readPart(source, h);
    part.result.sizeBytes = MAX_CHUNK - 1;
    return part;
  });
  await assert.rejects(client.get({ ...ref, offset: 0, length: source.length }), unavailable);
});

for (const field of ['generation', 'sizeBytes', 'offset', 'objectSha256']) {
  test(`get rejects a changed ${field} on the second chunk`, async t => {
    const source = Buffer.alloc(MAX_CHUNK + 2);
    const { client } = requester(t, h => {
      const part = readPart(source, h);
      if (h.offset === MAX_CHUNK) {
        if (field === 'objectSha256') part.result.objectSha256 = '0'.repeat(64);
        else part.result[field]++;
      }
      return part;
    });
    await assert.rejects(client.get({ ...ref, offset: 0, length: MAX_CHUNK + 1 }), unavailable);
  });
}

test('raw get rejects a corrupted partial slice before returning any bytes', async t => {
  const { client } = requester(t, h => {
    const part = readPart(Buffer.of(0, 255, 128, 1), h);
    part.bytes[0] ^= 1;
    return part;
  });
  await assert.rejects(client.call({ op: 'get', ...ref, offset: 1, length: 2 }), unavailable);
});

for (const length of [13, MAX_CHUNK + 13]) {
  test(`whole get verifies the object digest even with valid chunk hashes (${length} bytes)`, async t => {
    const source = randomBytes(length);
    let wrongDigest = false;
    const { client } = requester(t, h => {
      const part = readPart(source, h);
      if (wrongDigest) part.result.objectSha256 = '0'.repeat(64);
      return part;
    });
    const range = { ...ref, offset: 0, length };
    assert.ok((await client.get(range)).equals(source));
    wrongDigest = true;
    await assert.rejects(client.get(range), unavailable);
  });
}

test('metadata exposes a required lowercase object digest', async t => {
  const result = { objectId: ref.objectId, generation: ref.generation, sizeBytes: 3 };
  const { client } = requester(t, () => ({ result }));
  await assert.rejects(client.metadata(ref), unavailable);
  result.objectSha256 = 'A'.repeat(64);
  await assert.rejects(client.metadata(ref), unavailable);
  result.objectSha256 = digest(Buffer.from('abc'));
  assert.deepEqual(await client.metadata(ref), result);
});

test('patch keeps one upload and object offset but uses distinct chunk IDs and contiguous bytes', async t => {
  const data = randomBytes(MAX_CHUNK + 19);
  const object = Buffer.alloc(data.length + 50);
  object.set(data, 33);
  const published = { published: true, objectId: 'obj', generation: 8, sizeBytes: object.length, objectSha256: digest(object) };
  const { client, calls } = requester(t, h => ({ result: h.chunkOffset === 0
    ? { published: false, uploadId: h.uploadId, nextOffset: MAX_CHUNK } : published }));
  assert.deepEqual(await client.patch({ ...ref, offset: 33 }, data), published);
  assert.equal(calls.length, 2);
  const [first, last] = calls.map(c => c.header);
  assert.ok(first.uploadId && first.uploadId === last.uploadId);
  assert.ok(first.requestId && last.requestId && first.requestId !== last.requestId);
  assert.deepEqual([first.chunkOffset, last.chunkOffset], [0, MAX_CHUNK]);
  for (const { header: h, bytes } of calls) {
    assert.deepEqual([h.op, h.generation, h.offset, h.totalBytes], ['patch', 7, 33, data.length]);
    assert.equal(h.chunkSha256, digest(bytes));
    assert.equal(h.uploadSha256, digest(data));
  }
  assert.ok(Buffer.concat(calls.map(c => c.bytes)).equals(data));
});

test('single-chunk call fills missing digests and preserves explicit digests on the wire', async t => {
  const data = Buffer.of(0, 128, 255);
  const header = { op: 'put', ...ref, uploadId: 'u', offset: 0, chunkOffset: 0, totalBytes: data.length };
  const result = { published: true, objectId: 'obj', generation: 8, sizeBytes: data.length, objectSha256: digest(data) };
  const { client, calls } = requester(t, () => ({ result }));
  assert.deepEqual((await client.call(header, data)).result, result);
  assert.equal(calls[0].header.chunkSha256, digest(data));
  assert.equal(calls[0].header.uploadSha256, digest(data));
  const explicit = { ...header, chunkSha256: '1'.repeat(64), uploadSha256: '2'.repeat(64) };
  await assert.rejects(client.call(explicit, data), unavailable);
  assert.equal(calls[1].header.chunkSha256, explicit.chunkSha256);
  assert.equal(calls[1].header.uploadSha256, explicit.uploadSha256);
});

test('create and put reject publication of a different object with the expected size', async t => {
  const data = randomBytes(MAX_CHUNK + 3);
  const { client } = requester(t, h => ({ result: h.chunkOffset === 0
    ? { published: false, uploadId: h.uploadId, nextOffset: MAX_CHUNK }
    : { published: true, objectId: 'obj', generation: h.generation + 1, sizeBytes: data.length, objectSha256: h.chunkSha256 } }));
  await assert.rejects(client.create({ ...ref, generation: 0 }, data), unavailable);
  await assert.rejects(client.put(ref, data), unavailable);
});

test('explicit call retry after a lost acknowledgement preserves the frame and refreshes the nonce', async t => {
  const data = Buffer.of(0, 255, 128, 1, 2, 3, 4);
  const header = { ...ref, op: 'put', requestId: 'retry-1', uploadId: 'upload', totalBytes: data.length,
    offset: 0, chunkOffset: 0, uploadSha256: digest(data) };
  const chunk = data.subarray(0, 3);
  const ack = { published: false, uploadId: 'upload', nextOffset: 3 };
  const { client, calls } = requester(t, () => calls.length === 1 ? null : { result: ack });
  await assert.rejects(client.call({ ...header, uploadSha256: undefined }, chunk), { code: 'INVALID', status: 400 });
  assert.equal(calls.length, 0);
  await assert.rejects(client.call(header, chunk), { code: 'ECONNRESET' });
  assert.deepEqual((await client.call(header, chunk)).result, ack);
  assert.equal(calls[0].header.requestId, 'retry-1');
  assert.equal(calls[0].header.chunkSha256, digest(chunk));
  assert.equal(calls[0].header.uploadSha256, digest(data));
  assert.deepEqual(calls[1].raw, calls[0].raw);
  assert.notEqual(calls[1].nonce, calls[0].nonce);
});

test('put stops on a noncontiguous acknowledgement before sending another chunk', async t => {
  const { client, calls } = requester(t, h => ({
    result: { published: false, uploadId: h.uploadId, nextOffset: MAX_CHUNK - 1 },
  }));
  await assert.rejects(client.put(ref, Buffer.alloc(MAX_CHUNK + 1)), unavailable);
  assert.equal(calls.length, 1);
});
