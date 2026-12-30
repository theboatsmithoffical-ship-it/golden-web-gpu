// CI check: run one task through the real Docker sandbox runner.
import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { dockerAvailable, runSandboxed } from '../src/sandbox.mjs';
import { runOp } from '../src/jobs.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

if (!dockerAvailable()) {
  console.error('Docker is not available. This check needs a working Docker runtime.');
  process.exit(1);
}

const spec = { op: 'sha256_iter', input: 'docker-ci', iterations: 100 };
const expected = runOp(spec);
const out = await runSandboxed({
  runnerPath: path.join(root, 'src', 'job-runner.mjs'),
  payload: { task: { id: 'task_docker_ci' }, job: { category: 'compute', spec } },
  memoryMb: 256,
  timeoutMs: 120000,
});

assert.deepEqual(out, expected);
console.log('Docker sandbox runner completed the task inside a container.');
