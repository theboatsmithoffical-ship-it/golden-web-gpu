import assert from 'node:assert/strict';
import { generateKeyPairSync, randomBytes } from 'node:crypto';
import https from 'node:https';
import { syncBuiltinESMExports } from 'node:module';
import { Readable, Writable } from 'node:stream';
import { test } from 'node:test';
import { rootCertificates } from 'node:tls';
import { createRamClient } from '../src/ram/client.mjs';
import { decodeFrame, encodeFrame, MAX_CHUNK } from '../src/ram/wire.mjs';

const ref = { allocationId: 'a', bootId: 'b', leaseVersion: 2, objectId: 'obj', generation: 7 };
const unavailable = { code: 'UNAVAILABLE', status: 503 };

// Substitute only the HTTP exchange: observe the exact frames and nonces the
// real transport sends, and feed back even deliberately inconsistent replies.
function requester(t, reply) {
  const calls = [];
  const request = t.mock.method(https, 'request', (_, options, respond) => new Writable({
    write(raw, encoding, done) {
      const { header, bytes } = decodeFrame(raw);
      calls.push({ header, bytes, raw, nonce: options.headers['x-gw-nonce'] });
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

function readPart(source, { offset, length }) {
  return {
    result: { objectId: ref.objectId, generation: ref.generation, sizeBytes: source.length, offset, length },
    bytes: source.subarray(offset, offset + length),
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

for (const field of ['generation', 'sizeBytes', 'offset']) {
  test(`get rejects a changed ${field} on the second chunk`, async t => {
    const source = Buffer.alloc(MAX_CHUNK + 2);
    const { client } = requester(t, h => {
      const part = readPart(source, h);
      if (h.offset === MAX_CHUNK) part.result[field]++;
      return part;
    });
    await assert.rejects(client.get({ ...ref, offset: 0, length: MAX_CHUNK + 1 }), unavailable);
  });
}

test('patch keeps one upload and object offset but uses distinct chunk IDs and contiguous bytes', async t => {
  const data = randomBytes(MAX_CHUNK + 19);
  const published = { published: true, objectId: 'obj', generation: 8, sizeBytes: data.length + 50 };
  const { client, calls } = requester(t, h => ({ result: h.chunkOffset === 0
    ? { published: false, uploadId: h.uploadId, nextOffset: MAX_CHUNK } : published }));
  assert.deepEqual(await client.patch({ ...ref, offset: 33 }, data), published);
  assert.equal(calls.length, 2);
  const [first, last] = calls.map(c => c.header);
  assert.ok(first.uploadId && first.uploadId === last.uploadId);
  assert.ok(first.requestId && last.requestId && first.requestId !== last.requestId);
  assert.deepEqual([first.chunkOffset, last.chunkOffset], [0, MAX_CHUNK]);
  for (const { header: h } of calls) {
    assert.deepEqual([h.op, h.generation, h.offset, h.totalBytes], ['patch', 7, 33, data.length]);
  }
  assert.ok(Buffer.concat(calls.map(c => c.bytes)).equals(data));
});

test('explicit call retry after a lost acknowledgement preserves the frame and refreshes the nonce', async t => {
  const header = { ...ref, op: 'put', requestId: 'retry-1', uploadId: 'upload', totalBytes: 7, offset: 0, chunkOffset: 0 };
  const chunk = Buffer.of(0, 255, 128);
  const ack = { published: false, uploadId: 'upload', nextOffset: 3 };
  const { client, calls } = requester(t, () => calls.length === 1 ? null : { result: ack });
  await assert.rejects(client.call(header, chunk), { code: 'ECONNRESET' });
  assert.deepEqual((await client.call(header, chunk)).result, ack);
  assert.equal(calls[0].header.requestId, 'retry-1');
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
