# Milestone 0: Golden Web compute and RAM baseline

**Revision:** `0f2b6e662497bbe0c6376efd593f7a7482d4088b` (2026-12-31 local
audit). All paths and line numbers refer to this revision, before the RAM
changes. The original checkout was clean on `master`. Measurements below came
from a new, clean `ram/milestone-4` worktree at the same revision.

**Finding:** the coordinator can select a compute worker by its reported total
RAM and limit an individual runner. It cannot reserve RAM or store remote
objects. On this host the worker reported **7,979 MiB total** while a separate
CPU probe sampled **1,670 MiB free**. Neither number is permission to lend
memory. The default host control displayed **2,048 MiB** without reserving it.

## Evidence from the clean baseline

| Check | Observed result |
| --- | --- |
| `npm test` (`package.json:7-15`) | `node --test tests/*.test.mjs`: **56 passed / 56 tests**, 14 files, 0 failed, cancelled, skipped or todo; 7,338.4456 ms. Includes both file-backed HTTP tests in addition to the 54 previously reported tests. |
| `node --check` on each `git ls-files -- '*.mjs'` entry | 46/46 passed, including source, scripts, tests and the fixture. |
| `npm run secret-scan` | Reported no potential secrets. No dependency installation or tracked file change was needed for these checks. |
| Runtime | Windows x64, Node v24.24.0, npm 11.21.3, Node OpenSSL 3.5.10, SQLite 3.54.1. `DatabaseSync` and `tls.setDefaultCACertificates` were available here. `package.json:7` declares Node >=22.5; the minimum runtime was not exercised. |
| Hardware and schema probes | Called `detectHardware()`, `detectCpu()`, `createHostControls().getLimits()` and `openDb(':memory:')`. The worker keys were `cpuCores, ramMb, gpuModel, vramMb, gpus, hostname`. `PRAGMA table_info(workers)` had `ram_mb` and `vram_mb`; `PRAGMA table_list` showed 19 application tables, no RAM lease/object or checkpoint table on initial open. Free RAM varies over time. |
| Windows Rust toolchain | `rustc -vV` and `cargo -V`: both 1.99.1, stable `x86_64-pc-windows-msvc`. `link.exe` was not on the shell PATH, but both a direct `rustc` stdin probe and a dependency-free `cargo init --vcs none` / `cargo run --offline` compiled, linked **and ran** in disposable directories outside the repo. `rustfmt` 1.10.0-stable and Clippy 0.1.99 were available. |
| Local Cargo cache | 858 `.crate` archives under Cargo's registry cache, including `serde` 1.0.230, `serde_json` 1.0.157, `sha2` 0.10.9, `base64` 0.22.1, `windows-sys` 0.61.2 and `libc` 0.2.191. No `sysinfo` archive found. Presence is not a complete offline build of a future lockfile. |
| TLS and containers | `openssl` was absent from PATH. Both `H:\Git\usr\bin\openssl.exe version` and `H:\Git\mingw64\bin\openssl.exe version` returned OpenSSL 3.5.6. `dockerAvailable()` returned `false`; a Podman executable was present, but this code probes `docker`. No real container or TLS interoperability result is claimed. |

## What the existing system does

**Implemented** means the behavior exists in this revision; execution evidence
is listed separately. **Partial** means there is related functionality but it
does not satisfy the RAM requirement. **Missing** denotes no implementation in
the tracked export. **Planned** refers to [the roadmap](PLAN.md), and
**unverified** means this audit did not establish the behavior at runtime.

### Worker, discovery and local execution

| Status | Source at baseline | Behavior and boundary |
| --- | --- | --- |
| Partial: inventory | `src/worker.mjs:17-43`, `src/worker.mjs:207-242` | Fresh enrollment takes CPU count, `floor(os.totalmem()/2^20)`, GPU fields, categories and concurrency. Stored credentials skip that path. No available-memory estimate, owner quota, pressure, session generation or capacity refresh goes with the report. |
| Partial: CPU and RAM | `src/cpu.mjs:29-95`, `src/cpu.mjs:109-134` | Linux `/proc`, macOS `sysctl`, Windows `wmic` and `node:os` fallbacks. The CPU profile includes total/free MiB. Utilization uses cumulative CPU times. `availableCapacity` is a CPU fraction with an 80% busy cutoff and a >512 MiB free-memory test, not a byte offer. |
| Implemented: GPU inventory | `src/gpu.mjs:24-85`, `src/gpu.mjs:87-112` | NVIDIA, AMD and Intel probes, backend tool checks and largest-VRAM selection. `detectNode` also records total system RAM. Detection does not demonstrate GPU execution or turn VRAM into host RAM. |
| Partial: liveness and controls | `src/worker.mjs:60-68`, `src/worker.mjs:110-182`, `src/worker.mjs:243-268`, `src/sandbox.mjs:169-207` | One loop checks host controls, rotates tokens, sends an empty heartbeat (10 s default), claims and awaits execution/result before looping. Pause or a long task delays heartbeats. `canAcceptWork()` checks connection, pause and schedule only. `--max-ram-mb`, CPU and bandwidth controls store limits; there is no aggregate byte enforcement. `stop()` attempts a status update; `disconnect()` is local. |
| Implemented: task dispatch | `src/worker.mjs:45-58`, `src/jobs.mjs:6-68`, `src/job-runner.mjs:7-53`, `src/network.mjs:13-20`, `src/network.mjs:213-222` | One JSON task per runner. `sha256_iter`, `mandelbrot` and `text_stats` are deterministic built-ins. Inference uses the local Ollama API and permits network access. No object commands, arbitrary job code or long-lived allocator in this path. |
| Partial: isolation | `src/sandbox.mjs:16-61`, `src/sandbox.mjs:63-119`, `src/sandbox.mjs:121-166`, `src/worker.mjs:245-246` | Temp directories, environment filtering, timeout, cleanup and Docker flags for memory/swap, CPU, PIDs, mounts, privileges and network. The fallback uses Node old-space (64 MiB floor; CLI `--memory-mb` defaults to 512) and a network environment flag. Those are not an RSS cap, an OS network boundary or a provider-wide quota. The runner accumulates output before JSON parsing. |

### Coordinator, authentication and storage

| Status | Source at baseline | Behavior and boundary |
| --- | --- | --- |
| Implemented: HTTP API | `src/server.mjs:25-63`, `src/server.mjs:181-201`, `src/server.mjs:232-298`, `src/server.mjs:435-458` | JSON API, 1,000,000-byte raw body ceiling, health, audit, marketplace, jobs, worker registration and pull protocol. The heartbeat route parses the body but passes no telemetry to `heartbeat`. A timer invokes settlement recovery. No object stream or worker relay. |
| Partial: transport and members | `src/config.mjs:4-27`, `src/tls.mjs:7-38`, `src/worker.mjs:195-207`, `src/server.mjs:128-139`, `src/server.mjs:241-269` | Defaults are HTTP, server bind `0.0.0.0`, local member or `x-gw-user`. The latter supplies requester/owner labels, not authentication. Optional TLS loads key/cert files or invokes `openssl` by name for a local demo. The worker supports custom CA and an insecure override. RAM needs verified TLS and independent operator-provisioned authorization. |
| Implemented: worker identity | `src/network.mjs:35-101`, `src/network.mjs:103-131`, `src/worker.mjs:70-108`, `src/worker.mjs:228-242`, `src/db.mjs:38-45` | Registration creates an Ed25519 pair, stores the public key and peppered token hash, returns private credentials once. CLI requests sign method, path without query, timestamp, nonce and SHA-256 body digest. Server checks clock skew (default five minutes), signature and per-worker nonce uniqueness. Rotatable tokens remain accepted unless strict signing is enabled. Registration itself is bootstrap, not a signed RAM enrollment. |
| Implemented: SQLite | `src/db.mjs:6-45`, `src/db.mjs:56-133`, `src/db.mjs:203-253`, `src/adapters/storage.mjs:5-18` | Synchronous `node:sqlite`, WAL for files, additive migrations, non-nested `BEGIN IMMEDIATE` via `withTx`. Workers have static RAM, jobs hold JSON specs, tasks have attempts/lease expiry and results. Keep network waits outside transactions. The storage adapter wraps the same database. |
| Partial: observability | `src/network.mjs:133-175`, `src/network.mjs:181-191`, `src/analytics.mjs:30-50`, `src/analytics.mjs:73-97`, `src/audit.mjs:1-24`, `src/redact.mjs:1-56` | Heartbeat updates `last_seen`; online status uses 30 s freshness. Demand and utilization count slots and tasks. Audit serializes supplied details, while error redaction is pattern-based. No RAM time series, pressure history or byte counters. Keep data and credentials out of audit fields. |

### Scheduling, leases, recovery and economics

| Status | Source at baseline | Behavior and boundary |
| --- | --- | --- |
| Partial: scheduling | `src/scheduler.mjs:10-53`, `src/adapters/compute.mjs:19-34`, `src/network.mjs:337-411`, `src/network.mjs:512-525` | Standalone profiles and ranking use CPU capacity and free RAM for some backends. The live claim path uses `network.mjs`, not that ranking helper. It checks online/fresh status, leased slots, category, cores, GPU/VRAM, priority, creation order and replica separation. Only `high_mem` compares **total** `ram_mb` to `minRamMb` (default 8,192 MiB). No subtraction for other work. |
| Partial: leases | `src/config.mjs:13-15`, `src/network.mjs:387-409`, `src/network.mjs:434-444`, `src/network.mjs:472-484`, `src/network.mjs:660-692` | Claims assign a task and expiry, increment attempts and return lease seconds. Defaults: 45 s, 3 attempts, 2 s sweep. Completion/failure check worker and leased status. Sweeping requeues or fails expired tasks. No provider-confirmed bytes, independent renewal or per-operation generation/deadline check. |
| Implemented: verification | `src/network.mjs:228-279`, `src/network.mjs:418-469`, `src/network.mjs:499-508`, `src/network.mjs:577-642` | Submission hashes the spec, funds escrow and creates replicas. Completion checks input identity, recomputes deterministic outputs and checks result hashes. Quorum, replacements and tiebreaks resolve units. Inference accepts a nonempty text result on the single-replica path. None verifies stored chunks or versions. |
| Partial: checkpointing | `src/checkpoint.mjs:8-54`, `src/network.mjs:665-687`, `tests/checkpoint.test.mjs:9-34` | A standalone module creates its table on demand, stores JSON state and progress, loads/clears it and can reset a leased task to pending. No worker, claim, runner or sweep integration imports it. Retrying a task does not resume a checkpoint or restore volatile data. |
| Implemented: pricing and ledger | `src/pricing.mjs:3-39`, `src/pricing.mjs:46-85`, `src/ledger.mjs:23-33`, `src/ledger.mjs:67-120`, `src/ledger.mjs:148-168` | Integer micro-credits, one 100-credit welcome grant, no recurring top-up. Quotes use demand, hardware (`high_mem` factor 1.25), priority, complexity and replica count. Worker pool is `floor(unitCharge * 8500 / 10000)`; treasury gets the remainder (85/15). No RAM byte-time tariff. |
| Implemented: settlement and recovery | `src/network.mjs:527-575`, `src/network.mjs:660-665`, `src/network.mjs:694-756`, `src/network.mjs:768-794`, `src/ledger.mjs:122-146` | All matching verified replicas share the pool, with integer remainders in task order. Verification and keyed ledger legs guard repeats; refunds, owner payout, recovery and escrow reconciliation exist. Compute recovery clears pending idempotency markers. Long-lived RAM operations need separate durable metadata and retry semantics. |

AI routing, agent actions and the optional MCP adapter are adjacent features
(`src/models.mjs:246-277`, `src/agents.mjs:186-231`, `src/adapters/tools.mjs:44-88`).
The compute adapter invokes the existing scheduler. There is no AI use of leased
remote RAM in these paths.

## Test coverage and limits of the evidence

| Tests at the audited revision | Count | Scope |
| --- | ---: | --- |
| `tests/cpu.test.mjs:6-49`, `tests/gpu.test.mjs:5-27` | 9 | Hardware shapes, utilization, backend selection and sorting, not all platforms or GPU execution. |
| `tests/network.test.mjs:47-290` | 11 | Worker registry, escrow, rewards for 1–5 replicas, wrong results, retries, expiry, cancellation, task matching and marketplace. The expiry test reclaims with the same worker. |
| `tests/worker-identity.test.mjs:9-95`, `tests/redact.test.mjs:6-32` | 11 | Signature, nonce, skew, token migration/rotation and redaction checks. |
| `tests/analytics.test.mjs:26-90`, `tests/ledger.test.mjs:10-85`, `tests/pricing.test.mjs:8-111`, `tests/settlement.test.mjs:22-97`, `tests/launch-upgrades.test.mjs:24-88` | 19 | Analytics, micro-credit arithmetic, 85/15 rounding, repeated and interrupted settlement, submission retries, withdrawals, health and audit. |
| `tests/checkpoint.test.mjs:9-34`, `tests/sandbox-docker.test.mjs:19-43` | 4 | Checkpoint helpers and Docker argument construction only. |
| `tests/e2e.test.mjs:26-130`, `tests/worker-recovery.test.mjs:27-106` | 2 | Local HTTP, real child workers and file databases. The recovery test kills `wa` after **any** task is leased or complete; it does not require `wa` to hold that lease. Passing establishes completion, not a guaranteed mid-lease crash, checkpoint restore or two physical hosts. |

## Documentation and tooling checks

- `README.md:1-10` describes a focused compute export. `docs/architecture.md:5-41`
  also describes a desktop and web UI; `git ls-files` contains no `desktop/`,
  `web/` or `sim/` trees despite references in `package.json:14-15` and
  `src/server.mjs:25-27`. The network/economy description and member-auth caveat
  in `docs/architecture.md:55-85` and `docs/architecture.md:110-118` are relevant.
- `SECURITY.md:14-21` and `docs/ISOLATION.md:23-52` describe broader limits
  than the host-control checks enforce. `SECURITY.md:69-72` describes optional
  TLS and Docker more accurately than `docs/security-threat-model.md:14-23`.
  The older withheld-reward and monthly-grant descriptions in
  `docs/security-threat-model.md:27-42` differ from current settlement and grant code.
- `scripts/secret-scan.mjs:10-70`, `.githooks/pre-commit:1-8` and
  `.github/workflows/secret-scan.yml:7-15` provide local/staged and CI checks.
  `scripts/docker-sandbox-check.mjs:10-25` and
  `.github/workflows/docker-sandbox.yml:7-19` provide a separate real-container
  check. Neither workflow runs the full Node suite. `scripts/backup.mjs:13-23`
  copies a database file; live WAL-consistent recovery was not tested.

## Handoff

**Missing at baseline:** tracked Rust crate or sidecar, framed memory IPC,
owner-authorized byte offers, independent pressure reporting, authenticated RAM
jobs, reservation acknowledgements, renewable fenced RAM leases, chunk relay,
versioned objects, bounded staging, remote-memory client, demo and benchmarks.

**Planned:** M1 discovery and owner policy; M2 authenticated reporting; M3
transactional reservation and lease lifecycle; M4 volatile objects, demo and
measurements. M5 scheduling, M6 resumable checkpoints, M7 hardening and M8 AI
are later milestones. See [PLAN.md](PLAN.md) for acceptance criteria.

**Unverified here:** minimum Node version, Linux and macOS behavior, physical
GPU workloads, real Docker isolation, HTTPS across hosts, future Rust dependency
resolution, multi-host RAM performance, memory pressure and recovery. Baseline
test timings measure the existing suite only.
