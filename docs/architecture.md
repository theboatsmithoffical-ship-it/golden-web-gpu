# Golden Web architecture

## 1. Shape of the system

```text
+--------------------------- Golden Web Desktop (Electron) ---------------------------+
|  Browser chrome (web UI): tab strip, address bar, AI sidebar, panels                |
|  Native tabs: one sandboxed WebContentsView per tab (no Node, context isolated)      |
+----------------------|------------------------------------------|------------------+
                       | IPC (preload bridge, typed channels)      | HTTP (JSON)
                       v                                           v
              web/ control panel  -------------------->  src/server.mjs  (local coordinator)
                                                          |  API + static UI + worker protocol
                                                          |
     +--------------------------+-------------------------+-------------------------+
     |                          |                           |                         |
     v                          v                           v                         v
 models.mjs                network.mjs                  ledger.mjs               agents.mjs
 (router, providers)       (scheduler, verification,     (double-entry credits,    (planner, tools,
                            escrow, leases)               allowances)               approval gate)
     |                          |                           |                         |
     v                          v                           v                         v
 Ollama / free cloud       SQLite (node:sqlite)         SQLite ledger_entries      SQLite runs/steps
 providers (HTTP)          workers, jobs, tasks,        accounts, allowances       notes, provider_usage
                           verifications
                                ^
                                | HTTP worker protocol (Bearer token, x-gw-worker)
                                |
                       src/worker.mjs  ---spawn--->  src/job-runner.mjs
                       (heartbeat, claim,            (whitelisted deterministic op,
                        limits, stop)                 or local Ollama chat; memory cap,
                                                      hard timeout)
```

## 2. Components

### 2.1 Browser (`desktop/`, `web/`)
- The browser chrome is the same web UI served by the coordinator (`web/index.html`, `app.js`, `styles.css`). This keeps one code path for tabs, address bar, bookmarks, history and the AI sidebar.
- In Electron mode the preload script exposes a small API (`gw.tabs.*`, `gw.context.page`, `gw.onTabs`). Each tab is a separate `WebContentsView` with `sandbox: true`, `contextIsolation: true`, `nodeIntegration: false`. Page navigation is limited to http/https. `window.open` is turned into a new tab. All optional permissions (camera, microphone, geolocation, notifications) are denied by default.
- In plain browser mode (preview) pages open in a sandboxed iframe, and the UI says so. Some sites block frames.
- Browser data (bookmarks, history) is stored by the coordinator in SQLite; import/export of bookmarks is JSON.

### 2.2 AI (`src/models.mjs`)
- A provider is described by one record: id, local/cloud, tier, env key, base URL, default model, free limits, privacy note.
- OpenAI-compatible providers (Groq, Gemini, OpenRouter, Cloudflare Workers AI, NVIDIA NIM, Cohere) share one HTTP adapter. Ollama uses its native `/api/chat` and `/api/tags` endpoints.
- The router produces an ordered candidate list from the mode and the task type, then tries each candidate in order. Each attempt is recorded in `provider_usage` (attempts count against the daily quota counter even when they fail). The result always reports provider, model, latency and fallback count.
- Modes: `local_only`, `free_cloud`, `hybrid` (local first for simple tasks, cloud first for coding/analysis), `best_available`, `privacy_first`, `custom` (`GW_ROUTER_PREFERENCE`).

### 2.3 Agents (`src/agents.mjs`)
- Ten agent types exist in the registry. Five are active with implemented tools (`web.fetch`, `ai.answer`, `compute.submit`, `note.save`); five are listed as planned with a reason and cannot execute.
- Planner: a deterministic rule planner works with no model at all. An LLM planner is a planned upgrade; the tool allow-list is already per agent.
- Approval gate: a step is marked `needs_approval` when its tool is high risk or when a compute job costs more than the threshold. The run pauses with status `awaiting_approval`. The API records approve or reject, then continues.
- `web.fetch` blocks non-http(s) schemes, `localhost`, `.local`/`.internal` names, private IP ranges (after DNS resolution) and caps the page at 4,000 characters of text.

### 2.4 Network (`src/network.mjs`)
Job lifecycle:

```text
submitJob      requester -> escrow account (full quoted cost), tasks created = units x replicas
claimTask      worker pulls best eligible task; lease = now + leaseSeconds
completeTask   server re-runs deterministic op (oracle), stores result hash, evaluates unit
failTask       task failed, reliability penalty, unit re-evaluated
sweep          every 2 s: expire leases (retry up to maxAttempts), resolve decidable units
evaluateUnit   majority verdict, tie-break replica, settlement
finalizeJob    completed | partial | failed | cancelled
```

- Scheduling filters: category, CPU cores, GPU VRAM, RAM, worker online/fresh, free concurrency, and one worker per unit replica (a worker with a live or successful replica of that unit cannot take another).
- Verification for deterministic categories: replicas (default 2). Quorum = floor(replicas/2) + 1. The coordinator recomputes the result itself; a wrong result is rejected before voting. On mismatch a tie-break replica is spawned (up to replicas + 2 total tasks). With no majority the unit is disputed and refunded.
- Inference jobs use a single replica (models are not deterministic), recorded as `single_verified`, with reputation as the only check. Spot-check duplication is on the roadmap.
- Settlement per verified unit: 85% of the settled unit charge forms the worker reward pool, split equally among every verified replica (micro-credit remainder to the first verified replicas in task order). The remaining 15% is the network allocation. Escrow ends at zero for every unit.

### 2.5 Economy (`src/ledger.mjs`, `src/pricing.mjs`)
- Amounts are integer micro-credits (1 credit = 1,000,000). No floating point in the ledger.
- Every record is one debit and one credit. User accounts cannot go negative. The treasury may go negative: the negative treasury balance is the credit supply issued into circulation.
- Accounts: `treasury`, member names, `worker:<id>`, `job:<id>` (escrow).
- Allowances: 100 credit welcome once. There is no monthly top-up or other recurring allowance.
- Pricing: `unitPrice = base x demandMultiplier x hardwareFactor x priority x complexity`, `costPerUnit = unitPrice x (1 + 0.9 x (replicas - 1))`, `rewardPool = floor(0.85 x costPerUnit)`, `networkAllocation = costPerUnit - rewardPool`. All verified replicas split `rewardPool` equally. The demand ratio is pending tasks divided by available worker slots, mapped to 0.75 / 1.0 / 1.5 / 2.0 and clamped.

### 2.6 Effectively-once settlement (`src/ledger.mjs`, `src/network.mjs`)
- Settlement runs in one SQLite transaction with the verification row, the idempotency key and all ledger entries. A crash rolls back the whole transaction.
- Each unit has one settlement key (`settle:<job>:<unit>`) and one key per payment leg: reward, fee and refund. Cancel refunds use `cancel:<job>:<unit>`. Ledger entries store the key in `idem_key` with a unique index, so a repeated post returns the first transaction and writes no new row.
- `reconcileSettlements` checks the ledger invariant, duplicate keys, duplicate reward/fee/refund payments, pending keys and the escrow balance of every job against the resolved unit count.
- `recoverSettlements` clears leftover pending markers, re-runs unit resolution and finalizes jobs whose units are all resolved. The server sweep timer calls it, so recovery also runs after a restart.
- Tests in `tests/settlement.test.mjs` cover repeated ledger posts, repeated recovery, interrupted settlements with no verification row, and duplicate-payment detection.

## 3. Data model (SQLite)

accounts, ledger_entries, allowances, workers, jobs, tasks, verifications, idempotency_keys, worker_nonces, provider_usage, conversations, messages, agent_runs, agent_steps, notes, bookmarks, history.

Ledger entries are append-only from the application's point of view. Verification rows are one per (job, unit), and settlement payment legs carry unique idempotency keys. Together they make settlement effectively once.

## 4. HTTP API (summary)

| Method and path | Purpose |
|---|---|
| `GET /api/status`, `GET /api/health`, `GET /api/dashboard` | health and settlement reconciliation, balance, flow, demand, workers, jobs |
| `GET /api/audit` | recent audit log entries |
| `POST /api/allowance/claim` | claim the one-time welcome allowance |
| `GET /api/ledger`, `GET /api/notes` | wallet history, saved notes |
| `GET /api/marketplace`, `GET /api/workers` | pricing, demand, public worker list |
| `POST /api/quote`, `POST /api/jobs`, `GET /api/jobs[/:id]`, `POST /api/jobs/:id/cancel` | pricing and job lifecycle |
| `POST /api/workers/register`, `/api/workers/:id/{heartbeat,status,claim,token/rotate}`, `/api/workers/:id/tasks/:tid/{result,fail}` | worker protocol (signed request or Bearer token) |
| `POST /api/workers/:id/withdraw` | worker owner withdraws earned credits to their account |
| `GET /api/ai/providers`, `POST /api/ai/chat`, `GET /api/ai/conversations[/:id]` | AI routing and history |
| `GET /api/agents`, `POST /api/agents/run`, `GET /api/agents/runs[/:id]`, `POST /api/agents/runs/:id/steps/:idx/decision` | agents and approvals |
| `GET /api/mcp`, `GET /api/mcp/tools`, `POST /api/mcp/kill`, `POST /api/mcp/reset` | MCP servers: shows configuration, lists tools, kill switch, reset |
| `GET/POST/DELETE /api/bookmarks`, `GET/POST/DELETE /api/history` | browser data |

The member is taken from the `x-gw-user` header, defaulting to the local member. This is a development shortcut, not authentication.

## 5. Key decisions

1. **One process, one SQLite file.** A coordinator with synchronous SQLite transactions removes locking races and lets tests run the whole network in memory. PostgreSQL and a message queue are deferred until a real multi-node coordinator exists.
2. **Whitelisted operations instead of arbitrary code.** A worker that can only run three pure functions has no need for a container, and a remote job cannot touch the provider's files. Arbitrary containerised workloads are Phase 8 work, behind a sandbox design.
3. **Tie-break instead of "first answer wins".** Matches BOINC replication practice and Golem's redundancy verification. A single lying worker cannot take a reward, and an honest worker is not punished for a liar's mismatch.
4. **Escrow per job, settlement per unit.** No account goes negative, refunds are simple, and each ledger outcome is auditable.
5. **Server-side oracle for deterministic work.** In this milestone every verifiable job is cheap enough to recompute centrally. Expensive workloads will need result-based verification (spot checks, redundancy only).
6. **Electron for the browser shell.** Real web pages, real tabs, multi-platform, JavaScript end to end (see technology choices).
