// --import in the two test CLI processes only. Neither the coordinator, the
// RAM provider nor the sandbox runner loads this file.
import childProcess from 'node:child_process';
import { createHash } from 'node:crypto';
import { syncBuiltinESMExports } from 'node:module';
import path from 'node:path';

// Observe the actual sandbox invocation, not just a supervisor's restore log.
// Forward stdin unchanged. Only report boundaries and a fingerprint of the
// *hex text* over test IPC (hashing the raw bytes would give the next state).
const spawn = childProcess.spawn;
childProcess.spawn = (command, args, options) => {
  const child = spawn(command, args, options);
  if (command === process.execPath && path.basename(args.at(-1)) === 'job-runner.mjs') {
    const end = child.stdin.end;
    child.stdin.end = function (payload, ...rest) {
      const { job, sha256Slice: slice } = JSON.parse(payload);
      process.send({
        phase: slice?.phase ?? 'full', progress: slice?.progress ?? 0, iterations: job.spec.iterations,
        fingerprint: slice?.stateHex ? createHash('sha256').update(slice.stateHex).digest('hex') : null,
      });
      return end.call(this, payload, ...rest);
    };
  }
  return child;
};
syncBuiltinESMExports();

// A has already reaped its prefix runner when the remote save is acknowledged.
// Keep it at that exact boundary until the parent verifies the lease and kills
// it. A timeout must never let the worker continue on to the suffix or report.
if (process.env.GW_TEST_HOLD_AFTER_SAVE === '1') {
  const log = console.log;
  console.log = (...args) => {
    log(...args);
    if (/\bRAM checkpoint saved [\w-]+ \d+$/.test(args.join(' '))) {
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 30_000);
      process.exit(86);
    }
  };
}
