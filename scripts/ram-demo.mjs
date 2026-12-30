import { createHash } from 'node:crypto';
import { parseArgs } from 'node:util';
import { check, clientHelp, integer, payload, reportError, withRamClient, withRamObject } from './ram-client-config.mjs';

const chunk = 256 * 1024;
const sha256 = buffer => createHash('sha256').update(buffer).digest('hex');

async function main() {
  const { values } = parseArgs({ options: { help: { type: 'boolean', short: 'h' } } });
  if (values.help) return console.log(`Usage: node scripts/ram-demo.mjs [--help]
${clientHelp}
GW_RAM_DEMO_BYTES: 262145..67108864 (default 1048579).
Create, read, patch across a 256 KiB boundary, verify both reads, inspect and delete.`);

  const bytes = integer(process.env.GW_RAM_DEMO_BYTES ?? '1048579', 'GW_RAM_DEMO_BYTES', chunk + 1, 64 * 1024 ** 2);
  await withRamClient(async client => {
    const expected = payload(bytes);
    const initialSha256 = sha256(expected);
    const offset = chunk - 16;
    const patch = Buffer.from(expected.subarray(offset, offset + 32));
    for (let i = 0; i < patch.length; i++) patch[i] ^= 0xff;
    let patchedSha256;
    const result = await withRamObject(client, bytes + patch.length, async (object, time) => {
      async function verify(name, generation, hash) {
        const data = await time(name, () => client.get({ ...object, generation, offset: 0, length: bytes }));
        check(expected.equals(data) && sha256(data) === hash, `${name}: RAM content mismatch`);
      }

      const created = await time('create', () => client.create({ ...object, generation: 0 }, expected));
      await verify('get', created.generation, initialSha256);

      const updated = await time('patch', () => client.patch({ ...object, generation: created.generation, offset }, patch));
      patch.copy(expected, offset);
      patchedSha256 = sha256(expected);
      await verify('getPatched', updated.generation, patchedSha256);

      const meta = await time('metadata', () => client.metadata(object));
      check(meta.generation === updated.generation, 'Unexpected generation after patch');
      await time('delete', () => client.delete({ ...object, generation: updated.generation }));
    });
    console.log(JSON.stringify({ ...result, bytes, initialSha256, patchedSha256, verified: true }));
  });
}

await main().catch(reportError);
