# Security and threat model

Status: initial threat model for the local-development milestone. A full audit and penetration test (Phase 8) is required before any public opening.

## 1. Assets

1. Provider computer: files, browser sessions, credentials, other applications.
2. Requester data: prompts, page text, job inputs, job results.
3. Credits: ledger balances, escrow, treasury.
4. Worker identity: worker tokens.
5. AI provider keys (server environment only).
6. Browser profile: history, bookmarks, page content.

## 2. Trust boundaries

| Boundary | Current state |
|---|---|
| Browser page content <-> Golden Web UI | Sandboxed `WebContentsView` (Electron) or sandboxed iframe (preview); no Node in page |
| Browser UI <-> desktop shell | Context-isolated preload with a fixed IPC channel list |
| Worker <-> coordinator | HTTP + per-worker Bearer token (hash stored with pepper). No TLS yet: trusted/local networks only |
| Coordinator <-> AI providers | API keys from environment variables; never sent to the browser UI |
| Remote job <-> provider computer | Worker runs only three whitelisted pure functions in a child process; no shell, no file access, no arbitrary code |
| Worker <-> other workers | No direct channel; workers never see each other's jobs or data |

## 3. Threats and mitigations

### 3.1 Malicious worker (lies about results)
- **Oracle re-execution**: for deterministic operations the coordinator computes the expected answer itself. A wrong result, or a right hash on a wrong payload, is rejected before any vote and the task counts as failed.
- **Redundancy**: exact jobs run on 2+ workers; one worker cannot hold or complete two replicas of the same unit. Mismatch triggers a tie-break replica; only the matching workers are paid.
- **Withheld rewards**: a wrong worker gets nothing; its reward share stays in escrow and is swept to the treasury.
- **Reputation**: reliability falls on wrong results, failures and expired leases; the scheduler prefers reliable workers.
- **Residual risk**: inference is single-replica. A lying inference worker is not caught by the oracle. Spot-check duplication and reputation thresholds are required before inference rewards matter.

### 3.2 Malicious requester
- Job inputs are validated against a per-category operation allow-list and clamped sizes; there is no code or shell in a job spec.
- Prompt length, unit count (max 100), and priority are bounded.
- Requester must prepay full cost into escrow; cancellation refunds only unresolved units.
- **Residual risk**: prompts sent to inference workers are visible to that worker (by design). Workers are told not to keep data in violation of the terms, but this is not enforceable. End-to-end prompt privacy needs confidential computing or local-only routing.

### 3.3 Free-credit abuse and Sybil accounts
- Caps: 100 welcome credits once per member id, monthly top-up to 25 max. No purchase path exists, so the maximum extractable value per fake account is bounded.
- **Residual risk**: member identity is a header in this milestone, so fake accounts are trivial locally. Real sign-up, rate limiting, device checks and credit expiry are prerequisites for a public network.

### 3.4 Worker impersonation and token leakage
- Worker tokens are random 192-bit values; only a peppered SHA-256 hash is stored; comparison is constant time. Public worker listings never include the hash.
- The CLI writes credentials to `data/worker-creds.json` with mode 0600.
- **Residual risk**: tokens travel in plain HTTP headers until TLS is added.

### 3.5 Remote code on provider computers
- Worker only runs whitelisted operations in `src/jobs.mjs`. No user or requester input is executed as code.
- Child process runs with `--max-old-space-size` and a hard timeout (default 60 s), then is killed.
- **Not implemented yet**: OS-level CPU percentage enforcement, container/microVM isolation for future arbitrary workloads, filesystem and network restrictions for those workloads. Until then, Golden Web must not accept arbitrary code jobs.

### 3.6 SSRF through the agent fetch tool
- `web.fetch` allows http/https only, resolves the hostname, rejects localhost, `.local`, `.internal`, and private, loopback, link-local, CGNAT and reserved addresses, follows redirects with a 15 s timeout and caps the response at 200 kB raw / 4,000 characters of text.
- **Residual risk**: redirects are followed by `fetch` without re-checking each hop. A public URL that redirects to a private address could bypass the first check. Fix: manual redirect handling with per-hop validation (tracked on the roadmap).

### 3.7 Prompt injection from web pages
- Page text is only attached when the user ticks "Include current page text". Page content is inserted as user-role content, not as system instructions.
- Agents never gain new tools from a page. Tools are fixed per agent and risky tools require explicit approval.
- **Residual risk**: a model may still be influenced by page text inside the answer. The UI shows which provider answered and the agents show each step.

### 3.8 Ledger integrity
- All writes go through one SQLite transaction helper. Amounts must be positive integers; self-transfers are rejected; users cannot go negative; the treasury is the only issuer.
- Settlement is effectively once: the verification row, idempotency keys and ledger entries commit in one transaction. Repeated payments are blocked by unique ledger keys, and `reconcileSettlements` flags duplicate payments or escrow mismatches.
- Interrupted settlements recover through `recoverSettlements` on the sweep timer, which clears pending markers and re-evaluates unresolved units.
- Tests cover the invariant, overspend rejection, rollback, allowances, refunds, cheating, failure paths, repeated settlement, interrupted settlement recovery and duplicate-payment detection.

### 3.9 Browser shell
- Each tab is sandboxed with no Node integration; context isolation and web security are on.
- Non-http(s) navigation and `window.open` popups are blocked or turned into a new tab.
- All permission requests (camera, microphone, geolocation, notifications) are denied by default.
- The preload bridge exposes only tab and page-context calls; the renderer cannot ask the shell to run commands.
- **Not implemented**: per-site permissions UI, extension isolation, password storage, private windows. Planned for Phase 2b.

### 3.10 Denial of service
- Request body limit 1 MB; job unit limit 100; worker task concurrency limit; lease expiry returns abandoned tasks to the queue.
- **Residual risk**: no rate limits per member or per IP yet; the sweep runs on a timer and could slow with very large task counts. Load testing is Phase 8.

## 4. Before any public opening (minimum bar)

1. Real accounts + TLS + per-member/IP rate limits.
2. Coordinator hardened: HTTP security headers, request timeouts, reverse proxy, database backups.
3. Fix redirect hop validation in `web.fetch`.
4. Anti-Sybil controls and credit expiry.
5. Independent security audit and penetration test.
6. Sandbox design (container or microVM) before any arbitrary-code workload is accepted.
