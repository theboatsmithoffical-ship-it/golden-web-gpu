import { generateKeyPairSync, randomUUID } from 'node:crypto';
import { closeSync, mkdirSync, openSync, rmdirSync, unlinkSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';

const usage = `Usage: node scripts/ram-provision.mjs --out <new-directory> [--namespace <jobId>] [--principal <id>] [--key-id <id>]
Create one dev requester in a NEW directory under an existing private parent.
On Windows, restrict the parent's inherited permissions before provisioning.
IDs use 1..64 letters, digits, _ or - and default to independent UUIDs.
Files: requester.pem (GW_RAM_PRIVATE_KEY), requesters.json (GW_RAM_REQUESTERS).
Prints only the public identifiers.`;

function provision(dir, { keyId, principal, jobId }) {
  const { privateKey, publicKey } = generateKeyPairSync('ed25519', {
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
    publicKeyEncoding: { type: 'spki', format: 'pem' },
  });
  const requesters = { [keyId]: { principal, publicKey, jobIds: [jobId] } };
  const created = [];
  function write(name, data) {
    const file = join(dir, name);
    const fd = openSync(file, 'wx', 0o600);
    created.push(file);
    try { writeFileSync(fd, data); } finally { closeSync(fd); }
  }

  // Never reuse an existing directory or remove files we didn't create.
  mkdirSync(dir, { mode: 0o700 });
  try {
    write('requester.pem', privateKey);
    write('requesters.json', `${JSON.stringify(requesters, null, 2)}\n`);
  } catch (error) {
    for (const file of created) {
      try { unlinkSync(file); } catch { /* rmdir below detects leftovers */ }
    }
    try { rmdirSync(dir); } catch { console.error('Cleanup incomplete. Inspect the output directory for partial files.'); }
    throw error;
  }
}

function main() {
  const { values } = parseArgs({ options: {
    help: { type: 'boolean', short: 'h' }, out: { type: 'string' },
    namespace: { type: 'string' }, principal: { type: 'string' }, 'key-id': { type: 'string' },
  } });
  if (values.help) return console.log(usage);
  const { out, namespace: jobId = randomUUID(), principal = randomUUID(), 'key-id': keyId = randomUUID() } = values;
  const ids = { keyId, principal, jobId };
  if (!out?.trim() || !Object.values(ids).every(id => /^[A-Za-z0-9_-]{1,64}$/.test(id))) {
    console.error(usage);
    process.exitCode = 1;
    return;
  }
  provision(resolve(out), ids);
  console.log(JSON.stringify(ids));
}

try { main(); } catch (error) {
  // Avoid echoing arbitrary arguments, paths or key material on failure.
  if (error.code?.startsWith('ERR_PARSE_ARGS')) console.error(usage);
  else if (error.code === 'EEXIST') console.error('Output already exists. Choose a new directory.');
  else console.error('Provisioning failed. Check the parent directory, permissions and available space.');
  process.exitCode = 1;
}
