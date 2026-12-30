import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { buildDockerArgs } from '../src/sandbox.mjs';

const dir = path.join('/tmp', 'gw-task');
const base = {
  runnerPath: path.join('/app', 'src', 'job-runner.mjs'),
  dir,
  envFile: path.join(dir, '.env'),
  containerName: 'gw-task-test',
  image: 'node:22',
};

function valueAfter(args, flag) {
  return args[args.indexOf(flag) + 1];
}

test('docker runner: hardens the container and disables network by default', () => {
  const args = buildDockerArgs({ ...base, memoryMb: 512 });

  assert.deepEqual(args.slice(0, 3), ['run', '--rm', '-i']);
  assert.equal(valueAfter(args, '--name'), 'gw-task-test');
  assert.equal(valueAfter(args, '--network'), 'none');
  assert.equal(valueAfter(args, '--tmpfs'), '/tmp:rw,noexec,nosuid,size=64m');
  assert.equal(valueAfter(args, '--env-file'), base.envFile);
  assert.equal(valueAfter(args, '-w'), '/task');
  for (const flag of [
    '--memory=512m', '--memory-swap=512m', '--pids-limit=64', '--cpus=1',
    '--cap-drop=ALL', '--security-opt=no-new-privileges', '--read-only',
  ]) assert.ok(args.includes(flag), flag);
  assert.deepEqual(args.slice(-3), ['node:22', 'node', '/app/src/job-runner.mjs']);

  const volumes = args.filter((_, i) => args[i - 1] === '-v');
  assert.deepEqual(volumes, [`${path.dirname(base.runnerPath)}:/app/src:ro`, `${dir}:/task:rw`]);
});

test('docker runner: allows bridge network only when asked and floors memory at 64m', () => {
  const args = buildDockerArgs({ ...base, memoryMb: 16, allowNetwork: true });
  assert.equal(valueAfter(args, '--network'), 'bridge');
  assert.ok(args.includes('--memory=64m'));
  assert.ok(args.includes('--memory-swap=64m'));
});
