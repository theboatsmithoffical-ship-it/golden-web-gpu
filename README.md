# Golden Web GPU/CPU/RAM Compute Sharing

Share spare CPU, GPU and RAM with a coordinator. Workers run only whitelisted operations. Tasks run in a Docker container when a runtime is available, with a child-process fallback.

This repository is a focused export of the Golden Web compute-sharing module. It keeps the worker runtime, GPU and CPU detection, scheduler, sandbox, checkpointing, coordinator API, ledger and the related tests.

## Requirements

- Node.js 22.5 or newer
- Optional: Docker or Podman for container isolation

## Quick start

```bash
npm start
node src/worker.mjs --coordinator http://localhost:3000 --cpu-pct 50 --max-concurrent 1
npm test
```

## RAM objects: local quick start

RAM sharing is **off by default**. A lease reserves a byte budget for volatile objects, not OS memory or swap. Committed bytes and staged writes share that budget. Release, expiry or worker shutdown discards the data.

Install Rust/Cargo and OpenSSL. The loopback demo starts its own verified HTTPS coordinator and RAM-only worker on this machine (default cap: 32 MiB), checks readback and verifies cleanup.

```bash
npm run ram:build
npm run ram:test
node scripts/ram-loopback.mjs
# Optional local benchmark (sizes in bytes)
node scripts/ram-loopback.mjs --benchmark --warmups 1 --runs 5 --sizes 65536,1048576
```

For [manual or two-host setup](docs/ram/TESTING.md), providers opt in with `--ram` and a positive `--ram-mb` cap. RAM requires verified HTTPS from enrollment onward. Operators authorize requester keys for specific RAM job IDs, independently of compute jobs.

### Mixed workloads and recovery

- **M5 — mixed admission.** On workers running both compute and RAM, admission checks available host memory for task working sets alongside shared object reservations. GPU VRAM is accounted for separately.
- **M6 — [checkpoints](docs/ram/CHECKPOINTS.md).** Compute workers opt in with `--ram-checkpoints`. Before a deterministic `sha256_iter` job starts, its requester binds a dedicated M4 lease with `await client.bindCheckpoint({ ...lease, computeJobId })`. Only one unit and one replica are supported. If the volatile checkpoint is unavailable, the worker recomputes from the start.

### M7: local checks, benchmark and stress

```bash
npm run ram:check
npm run ram:loopback -- --demo-bytes 614400 --benchmark --warmups 1 --runs 5 --sizes 65536,1048576
npm run ram:stress -- --cycles 12 --crashes 2
```

[Operations](docs/ram/OPERATIONS.md) · [Recorded results](docs/ram/RESULTS.md)

[Architecture](docs/ram/ARCHITECTURE.md) · [Memory model](docs/ram/MEMORY_MODEL.md) · [Protocol](docs/ram/PROTOCOL.md) · [Security](docs/ram/SECURITY.md) · [Recovery](docs/ram/RECOVERY.md) · [Plan](docs/ram/PLAN.md) · [Baseline audit](docs/ram/AUDIT.md)

## Worker identities

Registration creates an Ed25519 keypair. The server stores the public key and returns the private key once. The worker signs heartbeats, claims, results, failures and status updates. Token auth still works during migration.

## Safety

- Only built-in operations from `src/jobs.mjs` run on workers.
- Each task gets a private temp directory and a scrubbed environment.
- Network access is off by default.
- Docker runs with a read-only root, dropped capabilities, no new privileges and resource limits.
- Without Docker, the child-process fallback prints a warning. It is not OS-level isolation.

See [SECURITY.md](SECURITY.md) and [docs/ISOLATION.md](docs/ISOLATION.md).

## Push to GitHub

```bash
gh auth login
gh repo create golden-web-gpu --public --source=. --remote=origin --push
```
