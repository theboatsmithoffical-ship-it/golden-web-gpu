import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import path from 'node:path';
import { test } from 'node:test';
import { runOp, runSha256Slice, sha256CheckpointIterations } from '../src/jobs.mjs';
import { runSandboxed } from '../src/sandbox.mjs';
import { executeAssignment } from '../src/worker.mjs';

const runnerPath = path.resolve(import.meta.dirname, '../src/job-runner.mjs');
const spec = { op: 'sha256_iter', input: 'checkpoint α\0β', iterations: 17 };

function digest(input, count) {
  let value = input;
  for (let i = 0; i < count; i++) value = createHash('sha256').update(value).digest();
  return value.toString('hex');
}

test('SHA-256 continuation hashes only raw digest bytes after the completed iteration', () => {
  for (const [job, progress] of [
    [{ ...spec, iterations: 2, input: '' }, 1], [spec, 1], [spec, 8], [spec, 16], [{ op: spec.op }, 500],
  ]) {
    const first = runSha256Slice(job, { phase: 'prefix', progress });
    assert.deepEqual(first, { progress, stateHex: digest(job.input ?? 'golden-web', progress) });
    const suffix = runSha256Slice({ ...job, input: 'ignored on restore' }, { phase: 'suffix', ...first });
    assert.deepEqual(suffix, runOp(job));
    assert.equal(suffix.result.digest, digest(job.input ?? 'golden-web', job.iterations ?? 1000));
  }
});

test('slices reject malformed state, unsupported operations and out-of-range work before hashing', () => {
  const prefix = { phase: 'prefix', progress: 1 };
  const suffix = { phase: 'suffix', progress: 1, stateHex: 'ab'.repeat(32) };
  for (const progress of [-1, 0, 0.5, '2', null, undefined, spec.iterations, spec.iterations + 1, Number.MAX_VALUE]) {
    for (const slice of [prefix, suffix]) {
      assert.throws(() => runSha256Slice(spec, { ...slice, progress }), /slice boundary/);
    }
  }
  for (const stateHex of [null, {}, [], 'ab'.repeat(31), 'ab'.repeat(33), 'g'.repeat(64), 'A'.repeat(64)]) {
    assert.throws(() => runSha256Slice(spec, { ...suffix, stateHex }), /slice state/);
  }
  for (const slice of [null, {}, { ...prefix, stateHex: suffix.stateHex }, { ...prefix, phase: 'suffix' },
    { ...suffix, phase: 'other' }, { ...suffix, iterations: 1 }]) {
    assert.throws(() => runSha256Slice(spec, slice), /Invalid SHA-256 slice/);
  }
  for (const iterations of [null, 0, 1, '4', 2.1, 5_000_001, Infinity]) {
    assert.throws(() => runSha256Slice({ ...spec, iterations }, prefix), /slice boundary/);
  }
  assert.equal(sha256CheckpointIterations({ ...spec, iterations: 5_000_000 }), 5_000_000);
  assert.throws(() => runSha256Slice({ ...spec, op: 'mandelbrot' }, suffix), /slice boundary/);
  assert.throws(() => runOp({ ...spec, op: 'sha256Slice' }), /Unsupported operation/);
  assert.deepEqual(runOp({ ...spec, iterations: '4' }), runOp({ ...spec, iterations: 4 }));
});

test('real sandbox boundary accepts supervisor slices but ignores controls in a normal assignment', async () => {
  const job = { category: 'hash', spec };
  const run = (sha256Slice, input = job) => runSandboxed({ runnerPath, payload: { job: input, sha256Slice } });
  const first = await run({ phase: 'prefix', progress: 8 });
  assert.deepEqual(first, { progress: 8, stateHex: digest(spec.input, 8) });
  const suffix = { phase: 'suffix', ...first };
  assert.deepEqual(await run(suffix, { ...job, spec: { ...spec, input: 'different' } }), runOp(spec));
  await assert.rejects(run({ ...suffix, stateHex: first.stateHex.slice(2) }), /slice state/);
  await assert.rejects(run({ ...suffix, progress: spec.iterations }), /slice boundary/);
  await assert.rejects(run(suffix, { ...job, category: 'inference' }), /slice category/);

  const injected = { phase: 'suffix', progress: 16, stateHex: '00'.repeat(32) };
  const controls = { ...injected, sha256Slice: injected, ramCheckpoint: true, attempt: 3 };
  const assignment = { ...controls, task: controls, job: { ...job, ...controls, spec: { ...spec, ...controls } } };
  assert.deepEqual(await executeAssignment(assignment), runOp(spec));
});
