import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { Readable } from 'node:stream';
import { test } from 'node:test';
import {
  MAX_HEADER, MAX_CHUNK, MAX_FRAME, encodeFrame, decodeFrame, readFrame,
} from '../src/ram/wire.mjs';

const invalid = { code: 'INVALID', status: 400 };
const tooLarge = { code: 'TOO_LARGE', status: 413 };

function prefix(headerLength, payloadLength) {
  const buf = Buffer.alloc(8);
  buf.writeUInt32BE(headerLength, 0);
  buf.writeUInt32BE(payloadLength, 4);
  return buf;
}

test('RAM v1 encodes byte lengths big-endian and preserves opaque binary payloads', () => {
  const header = { k: 'é' };
  const bytes = Buffer.from([0, 255, 128, 13, 10]);
  const frame = encodeFrame(header, bytes);
  assert.deepEqual(frame, Buffer.from('0000000a000000057b226b223a22c3a9227d00ff800d0a', 'hex'));
  assert.deepEqual(decodeFrame(frame), { header, bytes });
  assert.deepEqual(decodeFrame(encodeFrame({})), { header: {}, bytes: Buffer.alloc(0) });
});

test('RAM v1 accepts both exact limits and rejects overflow of either field', async () => {
  assert.deepEqual([MAX_HEADER, MAX_CHUNK, MAX_FRAME], [8192, 262144, 270344]);
  const header = { k: 'é'.repeat((MAX_HEADER - 8) / 2) };
  const bytes = Buffer.alloc(MAX_CHUNK, 0xff);
  const frame = encodeFrame(header, bytes);
  assert.equal(frame.length, MAX_FRAME);
  assert.deepEqual(decodeFrame(await readFrame(Readable.from([frame]))), { header, bytes });
  assert.throws(() => encodeFrame({ k: header.k + 'a' }), tooLarge);
  assert.throws(() => encodeFrame({}, Buffer.alloc(MAX_CHUNK + 1)), tooLarge);
  const oversized = Buffer.concat([frame, Buffer.of(0)]);
  assert.throws(() => decodeFrame(oversized), tooLarge);
  await assert.rejects(readFrame(Readable.from([oversized])), tooLarge);
});

test('RAM v1 requires object headers and binary Buffers', () => {
  for (const value of [null, undefined, [], 'object', 123, { n: 1n }]) {
    assert.throws(() => encodeFrame(value), invalid);
  }
  assert.throws(() => encodeFrame({}, 'data'), invalid);
  assert.throws(() => decodeFrame(new Uint8Array(10)), invalid);
  for (const json of ['', '{', '[]', 'null', 'true', '"text"', '12', '{x}', '{}{}', '{"x":"\xff"}']) {
    const raw = Buffer.from(json, 'latin1');
    assert.throws(() => decodeFrame(Buffer.concat([prefix(raw.length, 0), raw])), invalid);
  }
});

test('readFrame preserves signed bytes across arbitrary fragmentation without normalizing JSON', async () => {
  const json = Buffer.from(' { "op" : "put", "value" : "💾" }\n');
  const bytes = Buffer.from([255, 254, 0, 128]);
  const frame = Buffer.concat([prefix(json.length, bytes.length), json, bytes]);
  const body = await readFrame(Readable.from(Array.from(frame, b => Buffer.of(b))));
  assert.ok(Buffer.isBuffer(body));
  assert.deepEqual(body, frame);
  const { header, bytes: payload } = decodeFrame(body);
  assert.deepEqual(header, { op: 'put', value: '💾' });
  const sha256 = data => createHash('sha256').update(data).digest('hex');
  assert.equal(sha256(payload), sha256(bytes));
  for (let split = 0; split <= frame.length; split++) {
    assert.deepEqual(await readFrame([frame.subarray(0, split), frame.subarray(split)]), frame);
  }
});

test('RAM v1 rejects truncated prefixes, headers, payloads and extra frames', async () => {
  const frame = encodeFrame({ op: 'get' }, Buffer.of(0, 255));
  for (let end = 0; end < frame.length; end++) {
    const part = frame.subarray(0, end);
    assert.throws(() => decodeFrame(part), invalid);
    await assert.rejects(readFrame([part]), invalid);
  }
  for (const extra of [Buffer.of(0), frame]) {
    assert.throws(() => decodeFrame(Buffer.concat([frame, extra])), invalid);
    await assert.rejects(readFrame([frame, extra]), invalid);
  }
  await assert.rejects(readFrame(['text']), invalid);
});

test('readFrame rejects excessive declared lengths before requesting further body bytes', async () => {
  for (const raw of [prefix(MAX_HEADER + 1, 0), prefix(2, MAX_CHUNK + 1), prefix(2, 0xffffffff)]) {
    assert.throws(() => decodeFrame(raw), tooLarge);
    async function* fragments() {
      yield raw.subarray(0, 7);
      yield raw.subarray(7);
      assert.fail('read beyond oversized prefix');
    }
    await assert.rejects(readFrame(fragments()), tooLarge);
  }
  await assert.rejects(readFrame({ headers: { 'content-length': String(MAX_FRAME + 1) } }), tooLarge);
});
