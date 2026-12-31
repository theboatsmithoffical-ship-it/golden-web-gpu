import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { generateKeyPairSync, verify } from 'node:crypto';
import { once } from 'node:events';
import fs from 'node:fs';
import { createServer } from 'node:https';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { rootCertificates } from 'node:tls';
import { promisify } from 'node:util';
import { runOp } from '../src/jobs.mjs';
import { workerSignatureMessage } from '../src/network.mjs';
import { checkpointDeadlines, reportCheckpointResult } from '../src/ram/checkpoint-worker.mjs';
import { decodeFrame, encodeFrame } from '../src/ram/wire.mjs';
import { createWorker } from '../src/worker.mjs';
import { createRamTls } from './fixtures/ram-tls.mjs';

function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gw-checkpoint-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 }));
  const creds = path.join(dir, 'worker.json');
  const otherCa = path.join(dir, 'other.pem');
  fs.writeFileSync(otherCa, rootCertificates[0]);
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) =>
    /^(path|systemroot|comspec|pathext|home|userprofile|tmp|temp|tmpdir)$/i.test(k)));
  const worker = path.resolve(import.meta.dirname, '../src/worker.mjs');
  const cli = (args, extraEnv) => promisify(execFile)(process.execPath, [
    worker, '--ram-checkpoints', '--creds', creds, '--categories', 'hash', '--poll-ms', '20', ...args,
  ], { env: { ...env, GW_USE_DOCKER: '0', ...extraEnv }, timeout: 30_000, windowsHide: true });
  return { cli, dir, creds, otherCa };
}

test('checkpoint enrollment fails closed before writing credentials and can coexist with RAM sharing', async t => {
  const { cli, creds, otherCa } = fixture(t);
  const coordinator = 'https://127.0.0.1:1';
  const args = ['--coordinator', coordinator, '--ca', otherCa];
  await assert.rejects(cli(['--coordinator', 'http://127.0.0.1:1', '--ca', otherCa]), /HTTPS origin/);
  await assert.rejects(cli(['--coordinator', coordinator]), /require --ca/);
  await assert.rejects(cli([...args, '--insecure']), /insecure/);
  await assert.rejects(cli(args, { NODE_TLS_REJECT_UNAUTHORIZED: '0' }), /insecure/);
  assert.equal(fs.existsSync(creds), false);
  const status = await cli([...args, '--ram', '--ram-mb', '8', '--ram-bin', process.execPath, '--status']);
  assert.equal(JSON.parse(status.stdout).ram.capacityBytes, 8 * 1024 ** 2);
  const cached = JSON.stringify({ coordinator, workerId: 'w_cached', token: 'legacy' });
  fs.writeFileSync(creds, cached);
  await assert.rejects(cli([...args, '--register']), /Ed25519 private key/);
  assert.equal(fs.readFileSync(creds, 'utf8'), cached);
});

test('checkpoint work respects claim latency, local limits and lease expiry before retry', async () => {
  const start = performance.now();
  const short = checkpointDeadlines(start, 2, 60_000);
  assert.ok(short.computeBy > start && short.computeBy < short.reportBy);
  assert.equal(short.reportBy, start + 2000);
  assert.equal(checkpointDeadlines(start, 90, 120_000).computeBy, start + 60_000);
  assert.equal(checkpointDeadlines(start, 90, 500).computeBy, start + 500);
  for (const bad of [null, undefined, '45', 0, -1, Infinity]) assert.equal(checkpointDeadlines(start, bad, 60_000), null);
  let calls = 0;
  await assert.rejects(reportCheckpointResult(start - 1, () => { calls++; }), /expired/);
  assert.equal(calls, 0);
  await assert.rejects(reportCheckpointResult(start + 5000, () => {
    calls++;
    throw Object.assign(new Error('timeout'), { code: 'ABORT_ERR' });
  }), /timeout/);
  assert.equal(calls, 2);
});

test('real CLI signs exact checkpoint frames, recovers, recomputes on loss and fences only opted-in reports', async t => {
  const { cli, dir, otherCa, creds } = fixture(t);
  const { keyPath, certPath } = createRamTls(dir);
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  const workerId = 'w_checkpoint';
  const jsonBase = `/api/workers/${workerId}`;
  const binaryPath = `/api/ram/v1/worker/${workerId}/checkpoint`;
  const spec = { op: 'sha256_iter', iterations: 19, input: 'private test input' };
  const progress = 9;
  const state = Buffer.from(runOp({ ...spec, iterations: progress }).result.digest, 'hex');
  const tasks = ['fresh', 'resume', 'short', 'bounds', 'offline', 'unconfirmed', 'plain', 'failure'];
  const requests = [];
  let claims = 0;
  let registrations = 0;
  const server = createServer({ key: fs.readFileSync(keyPath), cert: fs.readFileSync(certPath) }, async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = Buffer.concat(chunks);
    const json = data => res.end(JSON.stringify(data));
    if (req.url === '/api/workers/register') {
      registrations++;
      return json({ id: workerId, token: 'legacy', privateKey: privateKey.export({ type: 'pkcs8', format: 'pem' }) });
    }
    const { headers, method, url } = req;
    const message = workerSignatureMessage(method, url, headers['x-gw-ts'], headers['x-gw-nonce'], body);
    const valid = verify(null, Buffer.from(message), publicKey, Buffer.from(headers['x-gw-sig'] || '', 'base64'));
    const data = url === binaryPath ? decodeFrame(body) : JSON.parse(body);
    requests.push({ url, method, valid, data, nonce: headers['x-gw-nonce'], auth: headers.authorization });
    if (url === `${jsonBase}/status`) return json({ ok: true, status: data.status });
    if (url === `${jsonBase}/claim`) {
      const id = tasks[claims++];
      const task = { id, unit: 0, replica: 0, attempt: claims, ramCheckpoint: id !== 'plain' };
      const input = id === 'failure' ? { op: 'unsupported' } : { ...spec, ramCheckpoint: true, attempt: 999 };
      return json({ assignment: { task, job: { category: 'hash', spec: input }, leaseSeconds: 45 } });
    }
    if (url.endsWith('/resume/result') && requests.filter(r => r.url === url).length === 1) return res.destroy();
    if (url.endsWith('/short/result')) return res.writeHead(409).end();
    if (url.endsWith('/offline/result')) return res.destroy();
    if (url !== binaryPath) return json({ ok: true, accepted: true });
    const { op, taskId } = data.header;
    if (taskId === 'offline') return res.writeHead(503).end('error body must stay private');
    res.setHeader('content-type', 'application/octet-stream');
    const reply = (result, bytes) => res.end(encodeFrame({ ok: true, result }, bytes));
    if (op === 'checkpointSave') return reply({ saved: true, progress: taskId === 'fresh' ? progress : 1 });
    if (taskId === 'resume') return reply({ loaded: true, progress }, state);
    if (taskId === 'short') return reply({ loaded: true, progress }, state.subarray(1));
    if (taskId === 'bounds') return reply({ loaded: true, progress: spec.iterations }, state);
    return reply({ loaded: false });
  });
  await once(server.listen(0, '127.0.0.1'), 'listening');
  t.after(() => { server.closeAllConnections(); server.close(); });
  const coordinator = `https://127.0.0.1:${server.address().port}`;
  await assert.rejects(cli(['--coordinator', coordinator, '--ca', otherCa]), /certificate/i);
  assert.equal(fs.existsSync(creds), false);
  const args = ['--coordinator', coordinator, '--ca', certPath, '--max-tasks'];
  const first = await cli([...args, '1']);
  const cached = JSON.parse(fs.readFileSync(creds, 'utf8'));
  const worker = createWorker({ ...cached, ca: fs.readFileSync(certPath), ramCheckpoints: true, pollMs: 5 });
  worker.pause();
  const pending = worker.start();
  await new Promise(resolve => setTimeout(resolve, 50));
  await worker.stop();
  await pending;
  const restart = await cli([...args, String(tasks.length - 1)]);
  const stdout = first.stdout + restart.stdout;
  const stderr = first.stderr + restart.stderr;
  assert.equal(registrations, 1);
  assert.deepEqual(requests.filter(r => r.url.endsWith('/status')).map(r => r.data.status), ['online', 'stopped', 'online']);
  assert.match(restart.stdout, /Done: 4, failed: 2, unconfirmed: 1/);
  assert.deepEqual(requests.filter(r => r.url.endsWith('/fail')).map(r => r.url), [`${jsonBase}/tasks/failure/fail`]);
  assert.equal(claims, tasks.length);
  assert.ok(requests.every(r => r.method === 'POST' && r.valid && r.nonce && !r.auth));
  assert.equal(new Set(requests.map(r => r.nonce)).size, requests.length);
  for (const r of requests.filter(r => r.url.endsWith('/claim'))) assert.deepEqual(r.data, { ramCheckpoints: true });
  const frames = requests.filter(r => r.url === binaryPath).map(r => r.data);
  assert.equal(frames.length, 8);
  for (const [i, taskId] of tasks.entries()) {
    const attempt = i + 1;
    if (taskId === 'failure') {
      const fail = requests.find(r => r.url === `${jsonBase}/tasks/failure/fail`);
      assert.equal(fail.data.attempt, attempt);
      assert.match(fail.data.reason, /Unsupported operation/);
      continue;
    }
    const reports = requests.filter(r => r.url === `${jsonBase}/tasks/${taskId}/result`);
    assert.equal(reports.length, ['resume', 'offline'].includes(taskId) ? 2 : 1);
    for (const report of reports) assert.deepEqual(report.data, { ...runOp(spec), ...(taskId === 'plain' ? {} : { attempt }) });
    if (taskId === 'plain') continue;
    assert.deepEqual(frames.shift(), { header: { op: 'checkpointLoad', taskId, attempt }, bytes: Buffer.alloc(0) });
    if (taskId === 'fresh' || taskId === 'unconfirmed') {
      assert.deepEqual(frames.shift(), { header: { op: 'checkpointSave', taskId, attempt, progress }, bytes: state });
    }
  }
  assert.deepEqual(stdout.match(/^RAM checkpoint (?:saved|restored) .*$/gm), [
    'RAM checkpoint saved fresh 9', 'RAM checkpoint restored resume 9',
  ]);
  assert.match(stdout, /RAM checkpoint unavailable offline; recomputing from zero/);
  assert.match(stdout, /RAM checkpoint save unavailable unconfirmed; finishing locally/);
  assert.ok(!(stdout + stderr).includes(state.toString('hex')));
  assert.doesNotMatch(stdout + stderr, /PRIVATE KEY|private test input|error body must stay private/);
});
