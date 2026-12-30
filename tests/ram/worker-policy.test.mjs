import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash, generateKeyPairSync, verify } from 'node:crypto';
import { once } from 'node:events';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { createServer as httpsServer } from 'node:https';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { json } from 'node:stream/consumers';
import { test } from 'node:test';
import { workerSignatureMessage } from '../../src/network.mjs';
import { decodeFrame, encodeFrame, readFrame } from '../../src/ram/wire.mjs';
import { createRamTls } from '../fixtures/ram-tls.mjs';

const root = resolve(import.meta.dirname, '../..');
const bin = process.env.GW_RAM_BIN || join(root, 'ram/target/debug', process.platform === 'win32' ? 'gw-ram-engine.exe' : 'gw-ram-engine');
const mib = 1024 ** 2;
const sha = text => createHash('sha256').update(text).digest('hex');

// A loopback coordinator deliberately ignores the compute charge, as after
// cancellation. Hold a real child at a local inference stub, then at result ACK.
async function launch(t, leaseSeconds) {
  const dir = mkdtempSync(join(tmpdir(), 'gw-policy-'));
  const { certPath, keyPath } = createRamTls(dir);
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const running = Promise.withResolvers(), reporting = Promise.withResolvers();
  const reports = [], failures = [];
  let poll = Promise.withResolvers(), result, claims = 0, child;
  const model = createServer((req, res) => { req.resume(); running.resolve(res); });
  const server = httpsServer({ cert: readFileSync(certPath), key: readFileSync(keyPath) }, async (req, res) => {
    const action = req.url.split('/').at(-1);
    if (req.url.startsWith('/api/workers/')) {
      const body = await json(req);
      if (action === 'claim') return res.end(JSON.stringify({ assignment: {
        task: { id: `t${++claims}` }, job: { category: 'inference', spec: { model: 'stub' } }, leaseSeconds,
      } }));
      if (action === 'result') return reporting.resolve(res);
      if (action === 'fail') failures.push(body.reason);
      return res.end(JSON.stringify({ ok: true, status: body.status }));
    }
    const raw = await readFrame(req);
    const { header } = decodeFrame(raw);
    const { 'x-gw-ts': ts, 'x-gw-nonce': nonce, 'x-gw-sig': sig } = req.headers;
    const message = workerSignatureMessage(req.method, req.url, ts, nonce, raw);
    reports.push({ action, signed: verify(null, Buffer.from(message), publicKey, Buffer.from(sig, 'base64')), ...header });
    const reply = (value, bytes) => res.writeHead(200, { 'content-type': 'application/octet-stream' })
      .end(encodeFrame({ ok: true, result: value }, bytes));
    if (action === 'poll') return poll.resolve({ reply, bootId: header.bootId });
    if (action === 'result') {
      result.resolve(header);
      if (result.dropAck) return res.destroy();
    }
    reply({ accepted: true });
  });
  t.after(() => {
    if (child?.exitCode === null) child.kill('SIGKILL');
    for (const s of [server, model]) { s.close(); s.closeAllConnections(); }
    rmSync(dir, { recursive: true, force: true });
  });
  await Promise.all([server, model].map(s => once(s.listen(0, '127.0.0.1'), 'listening')));
  const coordinator = `https://127.0.0.1:${server.address().port}`;
  const creds = join(dir, 'worker.json');
  writeFileSync(creds, JSON.stringify({ workerId: 'w', coordinator,
    privateKey: privateKey.export({ format: 'pem', type: 'pkcs8' }) }), { mode: 0o600 });
  child = spawn(process.execPath, ['src/worker.mjs', '--ram', '--ram-bin', bin, '--ram-mb', '32',
    '--memory-mb', '64', '--max-ram-mb', '80', '--ram-min-free-mb', '1', '--ram-max-pressure-pct', '100',
    '--coordinator', coordinator, '--ca', certPath, '--creds', creds, '--max-tasks', '2'], {
    cwd: root, env: { SystemRoot: process.env.SystemRoot, TEMP: dir, TMP: dir, TMPDIR: dir,
      GW_USE_DOCKER: '0', OLLAMA_URL: `http://127.0.0.1:${model.address().port}` },
  });
  const exit = once(child, 'close');
  async function send(command, bytes, dropAck = false) {
    const { reply, bootId } = await poll.promise;
    poll = Promise.withResolvers();
    result = { ...Promise.withResolvers(), dropAck };
    reply({ command: { ...command, bootId } }, bytes);
    return result.promise;
  }
  return { send, running: running.promise, reporting: reporting.promise, reports, failures, exit };
}

test('mixed CLI signs policy, shares 16 MiB during execution and 32 MiB once idle', { timeout: 25_000 }, async t => {
  const { send, running, reporting, reports, failures, exit } = await launch(t, 20);
  const model = await running;
  const lease = { allocationId: 'a', principal: 'p', jobId: 'j', leaseVersion: 1 };
  const reserve = (id, bytes) => ({ ...lease, allocationId: id, commandId: id, requestId: id, op: 'reserve',
    bytes, workerId: 'w', ttlMs: 60_000, expiresAt: Date.now() + 60_000 });
  const fit = reserve('a', 16 * mib);
  const first = await send(fit, undefined, true);
  assert.equal(first.ok, true);
  assert.deepEqual((await send(fit)).result, first.result);
  const staged = await send({ ...lease, op: 'create', commandId: 'c', requestId: 'c', objectId: 'o',
    generation: 0, uploadId: 'u', totalBytes: 2, offset: 0, chunkOffset: 0,
    chunkSha256: sha('a'), uploadSha256: sha('ab') }, Buffer.from('a'));
  assert.equal(staged.telemetry.stagedBytes, 1);
  const over = reserve('b', 1);
  assert.equal((await send(over)).code, 'CAPACITY');
  model.end(JSON.stringify({ message: { content: 'ok' } }));
  const ack = await reporting;
  assert.equal((await send(over)).code, 'CAPACITY'); // Same rejected mutation, now idle.
  assert.equal((await send(reserve('d', 16 * mib))).telemetry.reservedBytes, 32 * mib);
  ack.end(JSON.stringify({ accepted: true }));
  assert.deepEqual(await exit, [0, null]);
  assert.deepEqual(failures, ['Insufficient local RAM for runner']); // Reverse admission order.
  assert.equal(reports.at(-1).action, 'bye');
  assert.equal(reports[0].action, 'hello');
  for (const [i, { signed, telemetry }] of reports.slice(0, -1).entries()) {
    assert.ok(signed);
    assert.equal(telemetry.reportSeq, i + 1);
    assert.equal(telemetry.runnerBytes, 67_108_864);
    assert.equal(telemetry.maxRamBytes, 83_886_080);
  }
});

test('ordinary mixed timeout reserves reporting time and withdraws before claiming again', { timeout: 10_000 }, async t => {
  const { exit, failures, reports } = await launch(t, 2);
  assert.deepEqual(await exit, [0, null]);
  assert.equal(failures.length, 1);
  const ms = Number(/^Task timed out after (\d+) ms$/.exec(failures[0])?.[1]);
  assert.ok(ms > 0 && ms <= 1600, failures[0]);
  assert.equal(reports.at(-1).action, 'bye');
});
