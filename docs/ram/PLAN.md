# Golden Web RAM sharing: approved plan

> **Implementation status:** The [recorded validation](RESULTS.md) covers
> measurements taken locally over loopback on Windows. The two-host and
> cross-platform acceptance gates remain open. See the [two-host runbook](TESTING.md).
> The rest of this document preserves the original planning baseline.

**Scope extended from M4 through Milestone 7 (not yet verified).** Keep all
M0–M4 gates. The additional targets are safe mixed compute and RAM scheduling
(M5), opt-in recovery from volatile checkpoints (M6) and measured operating
limits (M7). M8 (AI) is out of scope.

**Target through Milestone 4:** an authenticated requester on one host can lease
space on a second, consenting host and store, read, change and delete volatile
objects there. The provider can stop sharing locally at any time. The proof is
a two-host round trip with byte accounting, integrity checks and cleanup.

This is the plan for the compute module at `0f2b6e6`. Milestone 0 records the
baseline in `docs/ram/AUDIT.md`. The designs, file names and examples below are
targets for implementation, not claims about available commands or APIs.

## Scope and trust boundaries

- Keep Node.js >=22.5, ES modules, the single coordinator and SQLite. Keep the
  existing compute job, signed worker and 85/15 settlement paths compatible.
  RAM jobs have their own authorization and limits. No new credit charges or
  payouts are implied by a reservation.
- Share explicit objects, never pointers, process memory, GPU VRAM, a remote
  filesystem, OS swap or transparent extensions to another machine's heap.
  Do not accept executable content as operations. A worker may offer zero RAM
  and still participate in compute.
- Trust the operator, coordinator and selected provider with plaintext for this
  milestone. TLS protects transport; checksums detect corruption. Neither hides
  data from these endpoints. Use non-sensitive, reconstructible demo inputs.
  A process exit, expiry, stop or pressure eviction can destroy every copy.

```text
Host A: requester -- authenticated HTTPS --> Node coordinator + SQLite metadata
                                                 ^
                      signed poll/report/reply   |   commands/chunks in responses
Host B: signed Node worker ----------------------+   (worker initiates TLS)
             | private, length-framed child pipes
             v
        Rust sidecar: reservations, volatile objects, guarded staging, expiry
```

The worker opens outbound connections only. No inbound port on the provider,
direct requester-to-worker connection or public sidecar. Keep the ordinary
task sandbox and runner separate from the RAM service. The coordinator relays
bounded chunks; persistent stores, logs and audits hold metadata only.

## Proposed file boundaries

| Responsibility | Existing integration points | Proposed additions |
| --- | --- | --- |
| Discovery, owner controls, worker lifecycle | `src/worker.mjs`, `src/sandbox.mjs`, `src/cpu.mjs` | `src/ram/` discovery, policy, telemetry and provider modules |
| Worker IPC and allocation | Worker startup, shutdown and status | A Node sidecar adapter and a Rust crate with `Cargo.toml`, `Cargo.lock`, `src/` and tests for framing, quotas, leases and objects |
| Enrollment, identities, TLS, route dispatch | `src/config.mjs`, `src/tls.mjs`, `src/server.mjs`, `src/network.mjs` | Dedicated RAM authentication, validation, routes and bounded relay modules under `src/ram/` |
| Transactional control state | `src/db.mjs`, `src/audit.mjs`, `src/analytics.mjs` | Additive migrations, RAM reports, jobs, reservations, lease epochs, operation receipts and cleanup; no payload columns |
| Requester and verification | `package.json`, `tests/*.test.mjs`, `docs/ram/` | Client/CLI, protocol fixtures, demo and benchmark scripts, runbook and measured results |
| Later compute integration | `src/scheduler.mjs`, `src/network.mjs`, `src/checkpoint.mjs`, `src/job-runner.mjs` | Shared admission rules and explicit resumable operations after M4 |

Define the versioned wire and IPC contracts, error names, limits, time units and
common fixtures before connecting the components. Keep migrations repeatable on
both new and existing databases. Check Node version-dependent SQLite and CA APIs
on the supported versions; document any runtime flags required.

## Milestones and acceptance gates

### M0 — audit and baseline

Record the exact source revision, implementation boundaries, discrepancies with
the docs, toolchain probes and full `npm test` outcome. Distinguish source
inspection, local execution and unverified external capabilities. Commit the
plan and audit before implementation.

### M1 — cross-platform discovery and owner policy

Sample total and available physical memory, effective OS/container limits where
known, timestamp, source and pressure on Windows, Linux and macOS. Distinguish
free from available memory. Use bounded probes and a conservative fallback;
missing or stale safety inputs must never increase an offer. Keep legacy MiB
fields for compatibility. Use checked integer bytes for every RAM decision.

Sharing defaults **off** with zero quota. Require deliberate local opt-in, a
hard byte cap and host headroom. Honor pause, schedule, disconnect, quota
reductions and emergency stop locally. Report configured, offered, reserved,
used, staged and remaining bytes separately. Run sampling and pressure checks
independently of compute execution, relay waits and coordinator availability.
Stop admissions under pressure; drain or revoke as required to protect the
host. Require sustained recovery before reopening.

**Gate:** platform fixtures plus labeled native runs. Test invalid sizes,
overflow, unavailable probes, effective limits, pressure transitions and a
blocked compute loop. Disabled workers must allocate and advertise zero.

### M2 — authenticated registration and fresh reports

Provision requester identities and RAM job permissions through the operator.
Bind every job, reservation and object request to the authenticated principal;
never infer access from `x-gw-user`, the default user or possession of an ID.
Enforce per-principal and per-job limits, explicit worker eligibility and a
verified TLS connection. Do not allow plaintext or insecure TLS overrides for
RAM. Fail closed when credentials or trust material are absent.

After identity bootstrap, require Ed25519-signed RAM registration, reports,
polls, acknowledgements and results, even when legacy compute accepts a bearer
token. Bind method, path, timestamp, fresh nonce and exact body digest. Carry
authorization-relevant fields inside the signed path/body. Version reports by
worker session and sequence; use server receipt time for freshness. Persist
validated metadata, discard late reports, and withdraw stale, stopped or
pressured providers. Expose only the minimum public capacity summary.

**Gate:** test a migrated database, a legacy worker, denied cross-owner access,
missing/invalid credentials, wrong trust root, replay, stale/out-of-order
reports, restart and independent refresh while a long task runs.

### M3 — atomic admission and lease manager

1. In a short SQLite `BEGIN IMMEDIATE` transaction validate job, scope, fresh
   offer and all budgets. Charge pending bytes before dispatch. Reconcile each
   report with reservations it already includes so bytes are never sold twice.
2. Outside the transaction, send a bounded reservation request through the
   worker. Recheck local policy, pressure and capacity at the provider. The
   sidecar must confirm the actual reservation before the coordinator marks it
   active. A timeout or refusal cannot return a usable handle.
3. Bind commands and acknowledgements to job, worker session, lease ID and an
   increasing fence (generation). Recheck state and deadline on every operation
   at both ends. Renew only before expiry, with confirmation, bounded TTL and a
   maximum lifetime. Enforce a local monotonic deadline even when disconnected.
4. On release, cancellation, timeout, pressure, restart or worker loss, fence
   stale actions, stop serving and reclaim space. Keep uncertain reservations
   unavailable until cleanup is confirmed or safely expired. Reconcile on
   startup and periodically; never revive a handle from a SQLite row alone.

Charge pending and live reservations against owner and requester quotas.
Within a reservation, committed data plus staging must fit its byte budget;
reserve separate bounded overhead for buffers and metadata. Use scoped
idempotency keys and request fingerprints. An identical retry returns the
recorded result; a changed request with the same key conflicts. Track in-flight
RAM operations separately from compute settlement recovery.

**Gate:** race the last available bytes from multiple jobs. Verify no overcommit,
duplicate charge, stale acknowledgement, late renewal or double release under
retries, dropped replies, worker/sidecar death, partitions and coordinator restart.

### M4 — remote memory objects, demo and initial measurements

Run a supervised Rust sidecar with private framed stdin/stdout, bounded frame
sizes checked before allocation, request IDs and deadlines. Separate diagnostics
from protocol output. Handle split/coalesced frames, EOF, backpressure and
process cleanup. Never pass requester credentials or worker keys to the engine.

Support **create, write, read, update and delete** by opaque object ID within a
live lease. Validate lengths, offsets and expected version. Transfer at most
**256 KiB (262,144 bytes)** of raw data per chunk; account for encoding and
envelope overhead separately. Check each chunk and the assembled object against
digests. Pin reads to one version. Stage bounded writes, verify completeness and
publish a new version atomically. Failed updates preserve the previous version.
Delete invalidates the handle and frees its bytes. Reclaim partial transfers on
timeout or abort. Bound the number, total bytes and lifetime of queued commands,
staging buffers and retry records across all jobs. Apply backpressure instead of
buffering entire objects in Node or writing them to disk.

**Illustrative two-host acceptance run** (operations, not CLI syntax):

```text
A: provision a requester and job, configure a trusted coordinator certificate
B: opt in to a 64 MiB cap with host headroom; start worker and sidecar
A: request 8 MiB; wait for provider confirmation and a live fenced lease
A: create object; write 600 KiB as 256 + 256 + 88 KiB; verify read + digest
A: update at the observed version; read the new version; reject a stale update
A: retry the same update ID; confirm no extra version or bytes charged
A: renew within bounds; delete; verify absence; release; verify zero reservation
B: stop during another lease; A must see loss/expiry, never fabricated data
```

**Gate:** test zero/boundary/oversized chunks, invalid ranges, corruption,
duplicate and missing chunks, competing updates, slow readers, aborts and
restarts. Run the real client, coordinator, signed worker and Rust binary over
verified TLS. Record host roles, commands, versions, object hashes and before/
after counters. Label loopback separately; it cannot prove two-host operation.
Measure latency and throughput with reproducible payloads and report failures.

### M5 — RAM-aware compute scheduling

Use one resource-fit rule in `src/scheduler.mjs` (`chooseBackend`, `rankNodes`)
and `src/network.mjs` (`claimTask`, `hasEligibleWorker`). Convert MiB inputs to
checked bytes. Require the local working set on every backend, including GPU
fallbacks; preserve the `high_mem` default. Check VRAM on the selected device
separately. Only an authorized object lease can supply remote bytes. They cannot
satisfy `minRamMb` or `minVramMb`. Keep compute-only workers eligible without
sharing, and exclude RAM-only workers from compute claims.

On a mixed host, derive headroom from fresh availability and effective OS limits,
owner caps, the free floor, pressure threshold and runtime overhead. Budget all
concurrent runners, including growth beyond current RSS. A Node heap limit is
not an RSS cap. Reconcile pending and live promises in `src/ram/store.mjs` with
the [memory model](MEMORY_MODEL.md): used and staged bytes sit inside reserved
bytes; `contributableBytes` is already net of reported reservations and is not
the host's compute budget.

Recheck and charge slots and bytes atomically with each task lease or RAM
reservation. Serialize local checks before runner launch and object admission;
block unsafe mixed admissions on stale reports or pressure. Keep the relay and
pressure checks running during compute. Fence late attempts and reclaim each
charge once on refusal, completion, failure, cancellation or expiry. Do not
reuse uncertain capacity until cleanup or safe expiry.

**Gate:** compare scheduler decisions with real worker claims on the same
inputs, including insufficient local RAM with ample VRAM or remote capacity.
Race the last bytes in both admission orders with a live runner and staged
update. Test exact fit, one byte over, pressure, stop, retries and lease loss.
Require no overcommit or leaked charges. Skip non-fitting tasks while preserving
priority, age, replica separation and fair payment to verified replicas. Check
unchanged quotes, 85/15 settlement and refunds; no RAM charge or reward.

### M6 — opt-in recovery from remote checkpoints

1. Support at least one deterministic built-in from `src/jobs.mjs`, for example
   `sha256_iter` at completed iteration boundaries. Add bounded progress and
   resume input to `src/job-runner.mjs` and `src/worker.mjs`. Keep ordinary
   execution for unsupported jobs and when checkpointing is off.
2. Require explicit requester authorization linking the compute task to a RAM
   principal and job. Scope signed worker access to the current assignment over
   verified TLS. A compute identity or job ID alone grants no RAM access. Keep
   requester keys off workers, worker keys separate, and all credentials out of
   the sandbox, sidecar and checkpoint. The worker supervisor handles I/O.
3. Write through the M4 relay to a consenting, independent provider's supervised
   Rust engine. Keep its bounded lease alive across compute reassignment. Publish
   a reference only after confirmed, atomic publication. In `src/checkpoint.mjs`
   retain only metadata: task, replica, attempt, input hash, format, progress,
   provider boot, allocation, lease version, object ID, generation, length and
   digest. Never put checkpoint payloads in SQLite (including the legacy JSON
   state), logs, receipts or files.
4. Fence superseded writers. On reclaim, reauthorize the new attempt and read
   the pinned generation. Check scope, freshness, format, input, length, digest
   and valid progress before resuming. For missing, expired, corrupt, stale or
   unauthorized state, discard the reference and recompute from the original
   input without widening access. Delete and release on completion or cancellation;
   bound orphan cleanup by expiry.

**Gate:** observe worker A holding the actual task lease and a confirmed
checkpoint strictly between start and finish. Kill A, keep the remote provider
alive, and let the normal sweep and claim path assign the task to worker B.
Verify the saved progress against a clean run and trace B reading that generation
and executing only the remaining steps. Repeat with provider loss, corruption
and revoked access; require a restart at zero. In each case compare the final
result and hash with the deterministic oracle. Replay late results and settlement
recovery; require one verification and one set of ledger entries per unit,
balanced escrow and no payout for partial work. Inspect the database and logs
for checkpoint payloads and secrets, and confirm resource cleanup.

### M7 — sustained hardening and benchmarks

Run repeatable, bounded soaks on Windows, Linux and macOS. Record the seed,
duration, operation and byte limits, concurrency, abort thresholds and cleanup
deadline up front. Exercise multiple lease and pressure/recovery cycles with
mixed compute, allocation and object churn. Test below, at and above quota
using small owner caps, not host exhaustion. Include stalled transfers, lost
acknowledgements, partitions, owner stop, worker and engine death, coordinator
restart and stale retries. Keep an independent stop control.

**Safety gate:** check digests and sampled host headroom throughout. Require
bounded queues, staging, retry state and RSS across cycles, timely backpressure,
no stale handle success or duplicate settlement, and recovery only after fresh
healthy reports. Time cleanup to confirmed baseline counters and child exit
where applicable. A missing report is not proof of reclamation.

Extend `scripts/ram-benchmark.mjs` and the [test runbook](TESTING.md) to compare:

- Local buffer copy as a reference, without attributing service costs to it.
- Single-host loopback through the real signed HTTPS relay and Rust engine.
- Two distinct physical hosts with owner consent: requester and coordinator on
  A, pinned provider on B. Record independent evidence from both hosts; a CLI
  topology label or two processes on one host cannot establish this result.

Use identical reproducible payloads (e.g. 64 KiB, 1 MiB and 8 MiB) at one and
multiple concurrent clients within the agreed budget. Verify readbacks. Record
revision, build, commands, hardware, OS, network type, bandwidth and RTT, caps,
warmups excluded, duration and sample counts per size, concurrency and operation.
Report p50/p95/p99 latency with percentile method and small-sample caveats,
useful MiB/s from verified bytes over elapsed wall time, CPU time and peak RSS
per process, staging high-water mark, errors by type, retries and cleanup time.
Document sampling intervals and distinguish snapshots from measured peaks.

**Evidence gate:** publish sanitized results including failures, measured limits,
bottlenecks and risks from volatile loss, pressure and relay overhead. Give
operators tested settings for caps, headroom, concurrency and TTL, plus monitoring,
stop, recovery and rollback steps. Mark missing platforms, metrics or two-host
runs unverified; do not extrapolate from fixtures or loopback.

## Release checks and risks

At each milestone run the relevant Node syntax checks, focused tests, full
`npm test` and `npm run secret-scan`. Once the crate exists, run Rust formatting,
build, tests and lint against the locked dependencies. Exercise migrations,
disabled mode and mixed worker versions. Keep a record of unrun gates.

The main risks are host pressure despite optimistic telemetry, extra memory
copies in the relay, delayed replies after a lease changes hands, and mistaken
durability or privacy assumptions. Test actual peak memory beside the logical
counters, fence every state transition, and expose loss clearly to callers.
Rollback must disable new admissions, invalidate active handles, release local
buffers and leave existing compute jobs and credits usable.
