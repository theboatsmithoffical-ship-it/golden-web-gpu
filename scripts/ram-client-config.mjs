import { createHash, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';

export const clientHelp = `Requires a running HTTPS coordinator and an opted-in RAM provider.
Set GW_COORDINATOR (https://...), GW_TLS_CA (CA PEM path), GW_RAM_KEY_ID,
GW_RAM_PRIVATE_KEY (private key PEM path), GW_RAM_JOB_ID and optionally
GW_RAM_WORKER_ID to pin the provider. Each 240 s lease reserves the payload plus any staged patch.`;

const id = /^[A-Za-z0-9_-]{1,64}$/;
class CliError extends Error {}

export function check(ok, message) {
  if (!ok) throw new CliError(message);
}

export function integer(value, name, min, max) {
  const n = Number(value);
  check(/^\d+$/.test(value) && n >= min && n <= max, `${name} must be an integer in ${min}..${max}`);
  return n;
}

export function reportError(error) {
  // Never echo request details, PEM paths or arbitrary server errors.
  const code = /^[A-Z][A-Z_0-9]{1,48}$/.test(error?.code) ? ` (${error.code})` : '';
  console.error(error instanceof CliError ? error.message : `RAM CLI failed${code}. Check --help and provider availability.`);
  process.exitCode = 1;
}

export function payload(bytes) {
  return createHash('shake256', { outputLength: bytes }).update('golden-web-ram-v1').digest();
}

async function withCleanup(run, cleanup, label) {
  let completed = false;
  try {
    await run();
    completed = true;
  } finally {
    try { await cleanup(); } catch (error) {
      if (completed) throw error;
      console.error(`RAM ${label} also failed during cleanup.`);
    }
  }
}

export async function withRamClient(run) {
  const env = process.env;
  const url = URL.parse(env.GW_COORDINATOR || '');
  check(url?.protocol === 'https:' && !url.username && !url.password && !url.search && !url.hash,
    'GW_COORDINATOR must be an HTTPS URL without credentials, query or fragment');
  check(env.NODE_TLS_REJECT_UNAUTHORIZED !== '0', 'TLS verification must be enabled');
  check(env.GW_TLS_CA && env.GW_RAM_PRIVATE_KEY, 'GW_TLS_CA and GW_RAM_PRIVATE_KEY must be PEM file paths');
  for (const name of ['GW_RAM_KEY_ID', 'GW_RAM_JOB_ID', 'GW_RAM_WORKER_ID']) {
    if (name === 'GW_RAM_WORKER_ID' && !env[name]) continue;
    check(id.test(env[name] || ''), `Missing or invalid ${name}`);
  }
  const { createRamClient } = await import('../src/ram/client.mjs');
  const client = createRamClient({
    coordinator: env.GW_COORDINATOR, ca: readFileSync(env.GW_TLS_CA), keyId: env.GW_RAM_KEY_ID,
    privateKey: readFileSync(env.GW_RAM_PRIVATE_KEY, 'utf8'), jobId: env.GW_RAM_JOB_ID,
  });
  await withCleanup(() => run(client), () => client.close(), 'client close');
}

export async function withRamObject(client, bytes, run) {
  const timingsMs = {};
  async function time(name, operation) {
    const start = performance.now();
    const result = await operation();
    timingsMs[name] = performance.now() - start;
    return result;
  }
  const pin = process.env.GW_RAM_WORKER_ID;
  // Leave one minute of clock skew below the engine's maximum lease lifetime.
  const { allocationId, bootId, leaseVersion, workerId } = await time('reserve', () =>
    client.reserve({ bytes, ttlMs: 240_000, ...(pin && { workerId: pin }) }));
  const lease = { allocationId, bootId, leaseVersion };
  await withCleanup(async () => {
    check(typeof workerId === 'string' && id.test(workerId) && (!pin || pin === workerId), 'Unexpected provider ID');
    await run({ ...lease, objectId: randomUUID() }, time);
  }, () => time('release', () => client.release(lease)), 'lease release');
  return { workerId, timingsMs };
}
