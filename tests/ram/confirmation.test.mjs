import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { openDb } from '../../src/db.mjs';
import { confirm } from '../../src/ram/confirmation.mjs';
import { createRamStore } from '../../src/ram/store.mjs';

const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');
const invalid = { code: 'INVALID', status: 400 };
const fence = { bootId: 'boot', commandId: 'command' };
const objectId = 'example';
const telemetry = { reservedBytes: 16, usedBytes: 4, stagedBytes: 2 };

function reply(slot, result, length = 0, replySha256) {
  const header = { ...fence, ok: true, result, telemetry };
  return confirm({ reservedBytes: 16, ...slot }, header, length, replySha256);
}

test('create and put publish the entire upload digest, never the last chunk digest', () => {
  for (const op of ['create', 'put']) {
    const generation = op === 'create' ? 0 : 1;
    const command = { ...fence, op, objectId, generation, offset: 0, uploadId: 'u', totalBytes: 4,
      chunkOffset: 0, chunkSha256: sha256('ab'), uploadSha256: sha256('abcd') };
    const first = { command, payloadSize: 2 };
    const pending = { published: false, uploadId: 'u', nextOffset: 2 };
    assert.deepEqual(reply(first, pending), { ok: true, result: pending });
    assert.throws(() => reply(first, { ...pending, objectSha256: command.uploadSha256 }), invalid);

    const last = { command: { ...command, chunkOffset: 2, chunkSha256: sha256('cd') }, payloadSize: 2 };
    const published = { published: true, objectId, generation: generation + 1, sizeBytes: 4 };
    assert.throws(() => reply(last, published), invalid);
    assert.throws(() => reply(last, { ...published, objectSha256: last.command.chunkSha256 }), invalid);
    const result = { ...published, objectSha256: command.uploadSha256 };
    assert.throws(() => reply(last, { ...result, chunkSha256: last.command.chunkSha256 }), invalid);
    assert.deepEqual(reply(last, result), { ok: true, result });
  }
});

test('patch requires a canonical full-object digest distinct from the slice in this update', () => {
  const command = { ...fence, op: 'patch', objectId, generation: 1, offset: 1, uploadId: 'u', totalBytes: 2,
    chunkOffset: 0, chunkSha256: sha256('XY'), uploadSha256: sha256('XY') };
  const slot = { command, objectSize: 4, objectSha256: sha256('abcd'), payloadSize: 2 };
  const published = { published: true, objectId, generation: 2, sizeBytes: 4 };
  assert.throws(() => reply(slot, published), invalid);
  const updated = sha256('aXYd');
  for (const objectSha256 of [null, [updated], updated.toUpperCase(), updated.slice(1), updated + '0', 'g'.repeat(64)]) {
    assert.throws(() => reply(slot, { ...published, objectSha256 }), invalid);
  }
  const result = { ...published, objectSha256: updated };
  assert.deepEqual(reply(slot, result), { ok: true, result });
});

test('metadata and partial gets must match the stored digest even at the same generation', () => {
  const objectSha256 = sha256('abcd');
  const stored = { generation: 1, objectSize: 4, objectSha256 };
  const metadata = { ...stored, command: { ...fence, op: 'metadata', objectId } };
  const meta = { objectId, generation: 1, sizeBytes: 4, objectSha256 };
  assert.deepEqual(reply(metadata, meta), { ok: true, result: meta });
  assert.throws(() => reply(metadata, { ...meta, objectSha256: sha256('old!') }), invalid);
  assert.throws(() => reply(metadata, { ...meta, chunkSha256: objectSha256 }), invalid);
  assert.throws(() => reply({ ...metadata, objectSha256: null }, { ...meta, objectSha256: null }), invalid);

  const range = { offset: 1, length: 2 };
  const get = { ...stored, command: { ...fence, op: 'get', objectId, generation: 1, ...range } };
  const actual = sha256(Buffer.from('bc'));
  const result = { ...meta, ...range, chunkSha256: actual };
  assert.throws(() => reply(get, result, 2), invalid);
  assert.throws(() => reply(get, { ...meta, ...range }, 2, actual), invalid);
  assert.throws(() => reply(get, { ...result, objectSha256: sha256('old!') }, 2, actual), invalid);
  assert.throws(() => reply(get, { ...result, chunkSha256: objectSha256 }, 2, actual), invalid);
  assert.deepEqual(reply(get, result, 2, actual), { ok: true, result });
});

test('a matching chunk digest cannot excuse corrupt bytes on a full-object get', () => {
  const objectSha256 = sha256('abcd');
  const command = { ...fence, op: 'get', objectId, generation: 1, offset: 0, length: 4 };
  const slot = { command, objectSize: 4, generation: 1, objectSha256 };
  const result = { objectId, generation: 1, sizeBytes: 4, objectSha256, offset: 0, length: 4, chunkSha256: objectSha256 };
  const corrupt = sha256(Buffer.from('abce'));
  assert.throws(() => reply(slot, { ...result, chunkSha256: corrupt }, 4, corrupt), invalid);
  assert.deepEqual(reply(slot, result, 4, objectSha256), { ok: true, result });
});

test('startup adds the digest to the legacy object table once and can reopen it', t => {
  const db = openDb(':memory:');
  t.after(() => db.close());
  db.exec(`CREATE TABLE ram_objects (
    allocation_id TEXT NOT NULL REFERENCES ram_allocations(allocation_id) ON DELETE CASCADE,
    object_id TEXT NOT NULL, generation INTEGER NOT NULL, size_bytes INTEGER NOT NULL,
    PRIMARY KEY(allocation_id, object_id)
  )`);
  createRamStore(db).close();
  createRamStore(db).close();
  assert.deepEqual(db.prepare('PRAGMA table_info(ram_objects)').all().map(col => col.name),
    ['allocation_id', 'object_id', 'generation', 'size_bytes', 'object_sha256']);
});
