# Security policy

## Reporting a vulnerability

If you find a security issue in Golden Web, do not open a public issue.
Email the maintainers or use GitHub's private vulnerability reporting.

## Supported versions

Only the latest version on the main branch is supported.

## Security measures

- Secrets are never committed to the repository.
- Worker tokens are hashed (SHA-256) before storage. They expire after 30 days by default and rotate near expiry. Set `GW_WORKER_TOKEN_TTL_SECONDS` to change the lifetime.
- Worker identities use Ed25519 keys. The server stores the public key and returns the private key once. Signed requests include a nonce to block replay. Set `GW_REQUIRE_SIGNED_WORKERS=1` to disable token auth after migration.
- Task execution uses a container runtime (Docker) with a read-only root, dropped capabilities, no new privileges, resource limits and network disabled by default when available. When no container runtime is present, it falls back to a child process with a scrubbed environment and a timeout. The fallback is NOT container isolation.
- Network access is disabled by default in the sandbox.
- Temporary task directories are cleaned up after execution.
- Resource limits (memory, timeout, CPU, RAM, bandwidth) are enforced.
- Logs, errors and API error messages pass through the redactor in `src/redact.mjs`.

## Handling credentials

### Where credentials may live

- Local environment variables or a `.env` file that is ignored by git.
- The operating system keyring or a secret manager.
- The worker credentials file (`data/worker-creds.json` by default), written with mode `0600`.

Never put credentials in source files, tests, docs, commit messages, issue text, screenshots or logs.

### Protected files

`.gitignore` excludes `.env`, `.env.*`, `*.pem`, `*.key`, `*.p12`, `*.pfx`, `worker-creds.json`, `*.creds`, `secrets/`, `data/`, `backups/` and log files. Check that these files stay ignored before you add a new one.

### Redaction

`src/redact.mjs` removes API keys, bearer tokens, private key blocks, URL credentials, secret query parameters and secret-like `key=value` pairs from:

- server error logs and JSON error responses
- worker logs and CLI errors
- job-runner stderr
- sandbox runner errors

Redaction is best-effort. Do not log raw configuration or request bodies.

### Blocking secret commits

Two checks block commits with likely secrets:

1. Local pre-commit hook: `.githooks/pre-commit` runs `node scripts/secret-scan.mjs --staged`.
   Enable it once per clone with `npm run hooks`.
2. CI check: `.github/workflows/secret-scan.yml` runs `node scripts/secret-scan.mjs` on every push and pull request.

Run the scan yourself with `npm run secret-scan`. A false positive can be accepted with the marker `secret-scan: ignore-file` in the file, but review it first.

### Rotation and incident response

If a secret reaches the repository or a log:

1. Revoke and rotate the credential immediately. Assume it is compromised even if the commit is deleted.
2. Remove the secret from the working tree and from git history.
3. Review access logs for misuse.
4. Record what happened, what was rotated and who was told.

Tokens and keys pasted into chat, tickets or screenshots count as exposed. Rotate them too.

## Transport and isolation

- HTTP is the default for local use. HTTPS/TLS is opt-in with `GW_TLS_SELF_SIGNED=1` or `GW_TLS_CERT` and `GW_TLS_KEY`.
- Docker containers are the primary task sandbox when a runtime is available. Without one, the worker falls back to a child process and warns clearly. The fallback is not OS-level isolation.

## Signed commits and releases

Repository commits are signed with an SSH signing key. Release tags should be signed with the same key.

## Known limitations

- Redaction is pattern-based and cannot catch every custom secret format.
- Without Docker, task isolation is process-level only.
