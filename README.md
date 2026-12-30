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
