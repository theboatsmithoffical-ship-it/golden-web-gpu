# M6: resume a compute task from volatile RAM

**Start the RAM provider, submit and bind the job, then start compute.** A
compute worker can claim an unbound job immediately. Once the first attempt
starts, it is too late to bind. This runbook describes expected behavior on an
integrated M6 build, not runtime acceptance. It does not use the legacy disk
checkpoint helper (`src/checkpoint.mjs`).

## 1. Prepare a private devnet and an independent provider

Follow [TESTING.md](TESTING.md) §§1–3 for the manual lab, using the same M6
revision throughout. Use Bash from the repo root, Node 24, the locked engine
build on B, and separate shells with `LAB`, `ORIGIN` and `CA` set. A runs the
coordinator, requester and observer. B provides RAM. C is a separate compute
process (it can run on A). Keep **all compute claimers stopped** until step 3.
Verify HTTPS and the CA from enrollment onward; no redirects or insecure modes.
Use consenting hosts and disposable inputs. Never log frames, state, job bodies,
keys or credentials. Keep the lab outside the checkout with owner-only access.

Use the §2 provisioning command **once**, before starting A:

```bash
node scripts/ram-provision.mjs --out "$LAB/requester" \
  --namespace demo_job --principal demo_user --key-id demo_key
```

Start A per §3 with `GW_RAM_ENABLED=1` and `GW_RAM_REQUESTERS` pointing to
`requesters.json`. Only the requester needs `requester.pem`. On B:

```bash
BIN="$PWD/ram/target/debug/gw-ram-engine"   # append .exe on Windows
node src/worker.mjs --ram --ram-only --ram-mb 64 --ram-bin "$BIN" \
  --coordinator "$ORIGIN" --ca "$CA" --creds "$LAB/provider.json" --register
```

Wait for `RAM provider <id> ready`. Use the §5 `snapshot` observer to check B is
active, fresh (report age under 25 s), not under pressure and offering capacity.
Keep B running independently of C. Share only B's public worker ID with A.

## 2. A: submit, reserve and sign the binding

- `demo_job` is the authorized RAM **namespace** (`jobId`). `computeJobId` is
  the separate `job_…` ID returned by `POST /api/jobs`. On this trusted devnet
  `x-gw-user` sets the persisted compute requester. It must exactly match the
  provisioned principal `demo_user`; the header grants no RAM authority.
- Use one `compute` or `hash` unit, explicitly **one replica**, and only
  `sha256_iter`. Supply a single string `input` or omit it for the default.
  `iterations` must be an integer from 2 through 5,000,000 (default 1,000).
- Reserve an unused, dedicated M4 allocation of **at least 256 bytes** within
  quota. No objects, staged writes or pending provider mutations. Select a TTL
  of 1,000–300,000 ms covering startup and retries. Binding pins the live boot,
  allocation and lease version. Do not renew (it changes the version), reuse
  the lease or issue requester object operations against it.

Replace B's ID below. `withRamClient` constructs `createRamClient` from the
environment and closes it on exit. It signs RAM calls with Ed25519; the bind is
a payload-free `POST /api/ram/v1/request/demo_key` with an automatic request ID.
`NODE_EXTRA_CA_CERTS` supplies trust for the separate devnet JSON calls. Use a
new submission idempotency key for each **new** job. Leave this terminal running.

```bash
export GW_COORDINATOR="$ORIGIN" GW_TLS_CA="$CA" GW_RAM_WORKER_ID='replace-with-B-id'
export GW_RAM_KEY_ID=demo_key GW_RAM_PRIVATE_KEY="$LAB/requester/requester.pem"
export GW_RAM_JOB_ID=demo_job
NODE_EXTRA_CA_CERTS="$CA" node --input-type=module <<'JS'
import { setTimeout as wait } from 'node:timers/promises';
import { check, reportError, withRamClient } from './scripts/ram-client-config.mjs';
const principal = 'demo_user';
async function api(path, body) {
  const res = await fetch(process.env.GW_COORDINATOR + path, {
    method: body ? 'POST' : 'GET', redirect: 'error', signal: AbortSignal.timeout(20000),
    headers: { 'x-gw-user': principal, 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  check(res.ok, `Compute HTTP ${res.status}`);
  return res.json();
}
await withRamClient(async client => {
  await api('/api/allowance/claim', {});
  const job = await api('/api/jobs', {
    category: 'hash', units: 1, replicas: 1, idempotencyKey: 'm6-lab-01',
    spec: { op: 'sha256_iter', iterations: 1_000_000 },
  });
  const computeJobId = job.id;
  console.log({ computeJobId, requester: job.requester });
  check(job.requester === principal && job.status === 'queued' && job.tasks.length === 1 &&
    job.tasks[0].status === 'pending' && job.tasks[0].attempts === 0, 'Ineligible job');
  const lease = await client.reserve({ workerId: process.env.GW_RAM_WORKER_ID, bytes: 256, ttlMs: 240000 });
  try {
    const binding = await client.bindCheckpoint({ ...lease, computeJobId });
    check(binding.bound === true && binding.computeJobId === computeJobId, 'Bind not confirmed');
    console.log('Bound; start C now', { computeJobId, expiresAt: lease.expiresAt });
    for (;;) {
      const { status, tasks, verifications } = await api(`/api/jobs/${computeJobId}`);
      console.log(status, tasks.map(t => [t.id, t.workerId, t.attempts, t.status]),
        verifications.map(v => v.outcome));
      if (!['queued', 'running'].includes(status)) {
        check(status === 'completed' && verifications.length === 1 &&
          verifications[0].outcome === 'verified', 'Job did not verify');
        break;
      }
      await wait(2000);
    }
  } finally {
    const { released } = await client.release(lease);
    console.log({ released });
  }
}).catch(reportError);
JS
```

If binding fails, **do not start C**. Check the requester, namespace, untouched
task and live reservation. Release does not cancel compute or refund escrow.
To abandon an open lab job, use `POST /api/jobs/:id/cancel` as the same requester
over verified HTTPS. Check job status before resubmitting after an uncertain reply.

## 3. C: start compute only after `Bound; start C now`

Use a clean shell with `GW_RAM_ENABLED` unset and a fresh credential path.
`--ram-checkpoints` takes no value. C needs neither `--ram` nor a Rust engine.

```bash
node src/worker.mjs --ram-checkpoints --categories hash --max-tasks 1 \
  --coordinator "$ORIGIN" --ca "$CA" --creds "$LAB/compute.json" --register
```

Only a signed, opted-in HTTPS worker **other than B** can claim this bound job.
The supervisor signs `checkpointLoad` and `checkpointSave` on
`POST /api/ram/v1/worker/:workerId/checkpoint`. The current task lease and
attempt fence checkpoint access and result/failure reports. The compute lease
(default 45 s) is separate from the RAM TTL. Transfers and sandbox runs share
one worker timeout; allow time for the result to reach A before lease expiry.

## 4. Observe recovery, settlement and release

- **Save:** On a clean miss C runs to `floor(iterations / 2)`. Look for
  `RAM checkpoint saved <taskId> 500000`. The worker sends 32 raw state bytes.
  B holds a **65-byte** envelope (version byte, 32-byte scope hash, 32-byte
  state). SQLite records binding and integrity metadata, not the resume state.
  If saving fails, C finishes from its local prefix.
- **Restore drill:** With consent, stop only C after save but before completion.
  Keep A, the requester and B alive. Wait for the expired task lease to be swept
  back to pending, then run step 3 with a fresh `--creds "$LAB/replacement.json"`.
  Require the same task, a later attempt on another worker, and `RAM checkpoint
  restored <taskId> 500000`. A checks scope, generation, length and digest before
  returning state from an earlier attempt. Completion alone does not prove restore.
  Only a retry of the same task after lease expiry can resume. A replacement
  task after an explicit failure or a tiebreak starts from zero.
- **Fallback drill:** In a separate run, also stop B before replacement. Missing,
  stale, corrupt or unavailable state means recompute from zero. Look for
  `RAM checkpoint unavailable` on retry. The binding still requires an opted-in
  worker; restarting B or reserving elsewhere cannot restore the old boot.

On A, substitute the printed compute ID and inspect only metadata, read-only:

```bash
JOB='replace-with-compute-job-id'
node --input-type=module - "$LAB/coordinator.db" "$JOB" <<'JS'
import { DatabaseSync } from 'node:sqlite';
const [, , file, id] = process.argv;
const db = new DatabaseSync(file, { readOnly: true });
console.log(db.prepare(`SELECT generation, size_bytes, progress, source_attempt,
  restored_attempt, restored_progress FROM ram_checkpoint_bindings WHERE job_id=?`).get(id));
console.table(db.prepare('SELECT tx_id, kind, amount FROM ledger_entries WHERE from_acct=?').all(`job:${id}`));
db.close();
JS
```

For restore, compare `restored_attempt > source_attempt` and matching progress
with the worker logs. For either successful path require `completed`, one
`verified` unit and **one settlement**: one transaction with `worker_reward`
(85% rounded down) and `network_fee` (remainder). A still verifies the full
result. No payment per checkpoint, retry or RAM provider. Recheck `/api/health`
as in §3 of [TESTING.md](TESTING.md) for successful reconciliation.

Completion does **not** free the reservation. The requester's `finally` releases
it after completion or on error. Expect `released: true` and zero reserved,
used and staged bytes on idle B via `snapshot`. If B stopped or the lease
expired, record the loss/expiry and release error separately from compute status.

**Retention:** Release frees the volatile bytes. After release or loss, the old
references grant no access. A retains one metadata-only binding per bound compute
job, with no TTL or automatic pruning. It keeps retries opt-in, excludes B,
rejects stale attempts and lets A acknowledge an identical signed result replay
within the same valid attempt without paying twice.

Stop B with Ctrl+C, confirm retirement, then stop A and clean up the private lab.
For automated checks see `tests/ram/checkpoints.test.mjs` (delivered separately)
and the [wire contract](PROTOCOL.md). Record only checks actually run.
