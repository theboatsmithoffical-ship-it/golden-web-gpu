// Loopback only: one TLS coordinator, an independent RAM-only worker + Rust
// engine, and two signed compute CLI processes with separate credentials.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash, randomUUID, sign } from 'node:crypto';
import fs from 'node:fs';
import { request } from 'node:https';
import os from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { test } from 'node:test';
import { runOp } from '../../src/jobs.mjs';
import { balance, TREASURY } from '../../src/ledger.mjs';
import { getJob, recoverSettlements, sweep, workerSignatureMessage } from '../../src/network.mjs';
import { createRamTransport } from '../../src/ram/transport.mjs';
import { startRamNetwork } from '../fixtures/ram-network.mjs';

const ROOT = path.resolve(import.meta.dirname, '../..');
const iterations = 40_001; // Unequal prefix and suffix lengths.
const progress = Math.floor(iterations / 2);
const hash = value => createHash('sha256').update(value).digest('hex');

async function post(net, endpoint, body, status, worker) {
  const raw = JSON.stringify(body);
  const headers = { 'content-type': 'application/json' };
  if (worker) {
    const ts = String(Date.now()), nonce = randomUUID();
    const message = workerSignatureMessage('POST', endpoint, ts, nonce, raw);
    headers['x-gw-ts'] = ts;
    headers['x-gw-nonce'] = nonce;
    headers['x-gw-sig'] = sign(null, Buffer.from(message), worker.privateKey).toString('base64');
  } else {
    headers['x-gw-user'] = 'alice'; // Legacy compute requester, not RAM authority.
  }
  const res = await new Promise((resolve, reject) => {
    const req = request(net.coordinator + endpoint, {
      method: 'POST', agent: false, ca: fs.readFileSync(net.caPath), rejectUnauthorized: true,
      headers, signal: AbortSignal.timeout(10_000),
    }, resolve);
    req.on('error', reject);
    req.end(raw);
  });
  let text = '';
  for await (const chunk of res) text += chunk;
  assert.equal(res.statusCode, status, endpoint);
  return JSON.parse(text);
}

async function compute(net, dir, name, onSaved) {
  const creds = path.join(dir, `${name}.json`);
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) =>
    /^(path|systemroot|comspec|pathext|home|userprofile)$/i.test(k)));
  Object.assign(env, { GW_USE_DOCKER: '0', TMPDIR: dir, TEMP: dir, TMP: dir });
  if (onSaved) env.GW_TEST_HOLD_AFTER_SAVE = '1';
  const child = spawn(process.execPath, [
    '--import', './tests/ram/checkpoint-probe.mjs', 'src/worker.mjs', '--ram-checkpoints',
    '--coordinator', net.coordinator, '--ca', net.caPath, '--creds', creds, '--register',
    '--name', name, '--categories', 'hash', '--max-tasks', '1', '--poll-ms', '100',
  ], { cwd: ROOT, env, stdio: ['ignore', 'pipe', 'pipe', 'ipc'], windowsHide: true,
    timeout: 45_000, killSignal: 'SIGKILL' });
  const saved = Promise.withResolvers();
  const slices = [], logs = [];
  child.on('message', slice => slices.push(slice));
  for (const input of [child.stdout, child.stderr]) {
    createInterface({ input, crlfDelay: Infinity }).on('line', line => {
      logs.push(line);
      if (input === child.stdout && line.includes('RAM checkpoint saved ')) saved.resolve(line);
    });
  }
  let error;
  child.on('error', err => { error = err; });
  const closed = new Promise(resolve => child.once('close', (code, signal) => resolve({ code, signal })));
  const identity = () => JSON.parse(fs.readFileSync(creds, 'utf8'));
  try {
    if (onSaved) {
      const line = await Promise.race([saved.promise, closed]);
      assert.equal(typeof line, 'string', 'A exited before acknowledging a remote checkpoint');
      onSaved(identity(), line);
      assert.ok(child.kill('SIGKILL'), 'A must still be at the save barrier');
    }
    const exit = await closed;
    if (error) throw error;
    assert.deepEqual(exit, onSaved ? { code: null, signal: 'SIGKILL' } : { code: 0, signal: null });
    return { ...identity(), slices, logs: logs.join('\n') };
  } finally {
    if (child.pid && child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    await closed;
  }
}

// Reconstruct the v1 integrity hash from the clean prefix and the scope. The
// last 32 bytes are resumable state, NOT the digest SQLite is allowed to store.
function envelopeHash(b, state) {
  const scope = JSON.stringify(['sha256_iter', b.job_id, b.task_id, b.unit, b.replica, b.category,
    b.input_hash, b.principal, b.ram_job_id, b.worker_id, b.allocation_id, b.boot_id, b.lease_version,
    b.object_id, b.generation, b.progress, b.source_attempt]);
  return hash(Buffer.concat([Buffer.from([1]), Buffer.from(hash(scope), 'hex'), state]));
}

function checkPrivacy(db, state, ...workers) {
  // Include receipts, audits, legacy JSON checkpoints, and even deleted WAL
  // records. Never print the offending buffer or credentials on assertion failure.
  const { file } = db.prepare("SELECT file FROM pragma_database_list WHERE name='main'").get();
  const sources = [fs.readFileSync(file), ...workers.map(w => Buffer.from(w.logs))];
  if (fs.existsSync(`${file}-wal`)) sources.push(fs.readFileSync(`${file}-wal`));
  for (const data of sources) {
    for (const forbidden of [state, state.toString('hex'), state.toString('base64'), JSON.stringify([...state]),
      'PRIVATE KEY-----', ...workers.map(w => w.token).filter(Boolean)]) {
      assert.ok(!data.includes(forbidden), 'checkpoint state or credentials leaked to SQLite or CLI logs');
    }
  }
}

async function denied(net, worker, taskId, attempt, state, code) {
  const transport = createRamTransport({ coordinator: net.coordinator, ca: fs.readFileSync(net.caPath),
    privateKey: worker.privateKey });
  const endpoint = `/api/ram/v1/worker/${worker.workerId}/checkpoint`;
  try {
    await assert.rejects(transport.post(endpoint, { op: 'checkpointLoad', taskId, attempt }), { code });
    // A valid, newer boundary so rejection cannot be due to non-increasing progress.
    await assert.rejects(transport.post(endpoint, { op: 'checkpointSave', taskId, attempt, progress: progress + 1 },
      createHash('sha256').update(state).digest()), { code });
  } finally { transport.close(); }
}

function checkSettlement(db, job, before, oracle, winner) {
  const done = getJob(db, job.id);
  assert.equal(done.status, 'completed');
  assert.equal(done.tasks.length, 1);
  const [task] = done.tasks;
  assert.equal(task.id, job.tasks[0].id);
  assert.equal(task.workerId, winner);
  assert.equal(task.attempts, 2);
  assert.equal(task.status, 'completed');
  assert.deepEqual(task.result, oracle.result);
  assert.equal(task.resultHash, oracle.hash);
  assert.equal(done.verifications.length, 1);
  const [verification] = done.verifications;
  assert.equal(verification.outcome, 'verified');
  assert.equal(verification.canonicalHash, oracle.hash);
  assert.equal(verification.detail.verifiedReplicas, 1);

  const total = job.quote.total, reward = Math.floor(total * 0.85);
  const entries = db.prepare(`SELECT kind, from_acct, to_acct, amount FROM ledger_entries
    WHERE kind != 'welcome_grant' ORDER BY kind`).all();
  assert.deepEqual(entries.map(e => [e.kind, e.from_acct, e.to_acct, e.amount]), [
    ['job_escrow', 'alice', job.escrowAcct, total],
    ['network_fee', job.escrowAcct, TREASURY, total - reward],
    ['worker_reward', job.escrowAcct, `worker:${winner}`, reward],
  ]);
  assert.equal(balance(db, job.escrowAcct), 0);
  assert.equal(balance(db, 'alice'), before - total);
  assert.equal(balance(db, `worker:${winner}`), reward);
}

async function fault(net, lease, b, mode) {
  if (mode === 'lost') {
    await net.crashWorker();
    await net.startWorker(); // Signed hello retires the old boot without a heartbeat race.
    assert.equal(net.allocationStatus(lease.allocationId), 'lost');
    assert.notEqual(net.db.prepare('SELECT boot_id FROM ram_providers WHERE worker_id=?').get(net.workerId).boot_id, b.boot_id);
  } else if (mode === 'released') {
    assert.deepEqual(await net.client.release(lease), { released: true });
    assert.equal(net.allocationStatus(lease.allocationId), 'released');
  } else if (mode === 'corrupt') {
    const changed = (b.digest[0] === '0' ? '1' : '0') + b.digest.slice(1);
    net.db.prepare('UPDATE ram_checkpoint_bindings SET digest=? WHERE job_id=?').run(changed, b.job_id);
  } else if (mode === 'generation') {
    net.db.prepare('UPDATE ram_checkpoint_bindings SET generation=generation+1 WHERE job_id=?').run(b.job_id);
  } else if (mode === 'revoked') {
    // Simulate a withdrawn delegation: the bound principal no longer matches
    // either the compute requester or the still-live lease owner.
    net.db.prepare("UPDATE ram_checkpoint_bindings SET principal='bob' WHERE job_id=?").run(b.job_id);
  }
}

for (const [mode, description] of [
  ['resume', 'B runs only the suffix from A’s pinned generation'],
  ['lost', 'B recomputes after provider loss'],
  ['released', 'B recomputes after requester release'],
  ['corrupt', 'B recomputes on a corrupt envelope digest'],
  ['generation', 'B recomputes on a generation mismatch'],
  ['revoked', 'B recomputes without reading after delegation loss'],
]) {
  test(`RAM HTTPS checkpoints: ${description}; one 85/15 settlement`, async t => {
    const net = await startRamNetwork();
    t.after(net.close);
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gw-m6-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 }));
    const { db, workerId, client } = net;
    const spec = { op: 'sha256_iter', input: `checkpoint-${mode}`, iterations };
    const oracle = runOp(spec);
    const state = Buffer.from(runOp({ ...spec, iterations: progress }).result.digest, 'hex');
    const prefix = { phase: 'prefix', progress, iterations, fingerprint: null };
    const suffix = { phase: 'suffix', progress, iterations, fingerprint: hash(state.toString('hex')) };
    const { balanceMicro } = await post(net, '/api/allowance/claim', {}, 200);
    const job = await post(net, '/api/jobs', { category: 'hash', units: 1, replicas: 1, spec }, 201);
    assert.equal(job.requester, 'alice');
    assert.equal(job.tasks.length, 1);
    const taskId = job.tasks[0].id;
    const reserve = { workerId, bytes: 512, ttlMs: 180_000 };
    if (mode === 'resume') {
      // Bob is provisioned for this same RAM job and owns this lease. Neither
      // property authorizes binding Alice's compute job.
      const bob = net.clientFor({ keyId: net.otherKeyId });
      const other = await bob.reserve(reserve);
      await assert.rejects(bob.bindCheckpoint({ ...other, computeJobId: job.id }), { code: 'FORBIDDEN', status: 403 });
      await bob.release(other);
    }
    const lease = await client.reserve(reserve);
    const { allocationId } = lease;
    const binding = () => db.prepare('SELECT * FROM ram_checkpoint_bindings WHERE job_id=?').get(job.id);
    const allocation = () => db.prepare('SELECT * FROM ram_allocations WHERE allocation_id=?').get(allocationId);
    const task = () => db.prepare('SELECT * FROM tasks WHERE id=?').get(taskId);
    assert.deepEqual(await client.bindCheckpoint({ ...lease, computeJobId: job.id }), { bound: true, computeJobId: job.id });
    assert.equal(binding().progress, 0);
    assert.equal(task().attempts, 0);

    const a = await compute(net, dir, 'source', (identity, line) => {
      assert.ok(line.endsWith(`RAM checkpoint saved ${taskId} ${progress}`));
      const held = task(), b = binding();
      assert.notEqual(identity.workerId, workerId);
      assert.equal(held.worker_id, identity.workerId);
      assert.equal(held.status, 'leased');
      assert.ok(held.lease_expires > Date.now());
      assert.equal(held.attempts, 1);
      assert.equal(held.result, null);
      assert.equal(b.source_attempt, held.attempts);
      assert.equal(b.restored_attempt, null);
      assert.equal(b.task_id, taskId);
      assert.equal(b.progress, progress);
      assert.equal(b.generation, 1);
      assert.equal(b.size_bytes, 65);
      assert.equal(b.worker_id, workerId);
      assert.equal(b.allocation_id, allocationId);
      assert.equal(b.boot_id, lease.bootId);
      assert.equal(b.lease_version, lease.leaseVersion);
      assert.equal(b.digest, envelopeHash(b, state));
      const object = db.prepare('SELECT * FROM ram_objects WHERE allocation_id=?').get(allocationId);
      assert.equal(object.object_id, b.object_id);
      assert.equal(object.generation, b.generation);
      assert.equal(object.size_bytes, b.size_bytes);
      assert.equal(net.allocationStatus(allocationId), 'active');
      assert.equal(allocation().written_bytes, b.size_bytes);
      assert.equal(net.telemetry().usedBytes, b.size_bytes);
      assert.equal(net.telemetry().stagedBytes, 0);
    });
    assert.deepEqual(a.slices, [prefix]);
    checkPrivacy(db, state, a);
    const saved = binding();
    if (mode === 'resume') {
      const outsider = await post(net, '/api/workers/register', { name: 'unassigned', categories: ['hash'] }, 201);
      await denied(net, { ...outsider, workerId: outsider.id }, taskId, 1, state, 'FORBIDDEN');
    }

    // Advance only the public compute sweeper's clock, as in network.test.mjs.
    // No task reassignment SQL, invented claim, or change to the RAM clock.
    sweep(db, task().lease_expires + 1);
    assert.equal(task().status, 'pending');
    assert.equal(task().worker_id, null);
    assert.equal(task().attempts, 1);
    await denied(net, a, taskId, 1, state, 'STALE');
    assert.equal(getJob(db, job.id).verifications.length, 0);
    assert.equal(balance(db, job.escrowAcct), job.quote.total);
    assert.deepEqual(binding(), saved);
    assert.equal(allocation().read_bytes, 0);
    await fault(net, lease, saved, mode);

    // Observe confirmed restores as they happen, including any transient restore
    // on a denied path. Keep only metadata, in TEMP.
    db.exec(`CREATE TEMP TABLE restores (attempt, progress, generation, object_id);
      CREATE TEMP TRIGGER capture_restore AFTER UPDATE OF restored_attempt ON main.ram_checkpoint_bindings
      WHEN NEW.restored_attempt IS NOT NULL AND NEW.restored_attempt IS NOT OLD.restored_attempt BEGIN
        INSERT INTO restores VALUES (NEW.restored_attempt, NEW.restored_progress, NEW.generation, NEW.object_id);
      END;`);
    const b = await compute(net, dir, 'replacement');
    assert.equal(new Set([workerId, a.workerId, b.workerId]).size, 3);
    checkPrivacy(db, state, a, b);
    const restores = db.prepare('SELECT * FROM restores').all();
    if (mode === 'resume') {
      assert.equal(allocation().read_bytes, saved.size_bytes);
      assert.equal(restores.length, 1);
      assert.equal(restores[0].attempt, 2);
      assert.equal(restores[0].progress, progress);
      assert.equal(restores[0].generation, saved.generation);
      assert.equal(restores[0].object_id, saved.object_id);
      assert.ok(b.logs.includes(`RAM checkpoint restored ${taskId} ${progress}`));
      assert.deepEqual(b.slices, [suffix]);
    } else {
      assert.equal(restores.length, 0);
      assert.ok(!b.logs.includes('RAM checkpoint restored'));
      assert.equal(allocation().read_bytes, mode === 'corrupt' ? saved.size_bytes : 0);
      if (b.slices[0]?.phase === 'full') {
        assert.deepEqual(b.slices, [{ phase: 'full', progress: 0, iterations, fingerprint: null }]);
      } else assert.deepEqual(b.slices, [prefix, suffix]);
    }
    checkSettlement(db, job, balanceMicro, oracle, b.workerId);
    // Even an oracle-correct result from the old signer cannot earn a second payout.
    await post(net, `/api/workers/${a.workerId}/tasks/${taskId}/result`, { ...oracle, attempt: 1 }, 409, a);
    for (let i = 0; i < 2; i++) assert.equal(recoverSettlements(db).reconciliation.ok, true);
    checkSettlement(db, job, balanceMicro, oracle, b.workerId);
    assert.equal(balance(db, `worker:${a.workerId}`), 0);
    assert.equal(balance(db, `worker:${workerId}`), 0);

    // Compute settlement doesn't own this lease. Check the actual fault state
    // first: a lost boot, early release or unexpected expiry must not be masked.
    const expected = mode === 'lost' ? 'lost' : mode === 'released' ? 'released' : 'active';
    assert.equal(net.allocationStatus(allocationId), expected);
    if (expected === 'active') {
      assert.ok(allocation().expires_at > Date.now());
      assert.equal(allocation().principal, 'alice');
      if (mode === 'revoked') assert.equal(binding().principal, 'bob');
      assert.equal(net.telemetry().reservedBytes, lease.bytes);
      assert.equal(net.telemetry().usedBytes, saved.size_bytes);
      assert.deepEqual(await client.release(lease), { released: true });
    }
    assert.equal(net.allocationStatus(allocationId), mode === 'lost' ? 'lost' : 'released');
    assert.equal(db.prepare('SELECT 1 FROM ram_objects WHERE allocation_id=?').get(allocationId), undefined);
    assert.equal(net.telemetry().usedBytes, 0);
    assert.equal(net.telemetry().stagedBytes, 0);
    assert.equal(net.telemetry().reservedBytes, 0);
  });
}
