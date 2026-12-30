# Security policy

## Reporting a vulnerability

If you find a security issue in Golden Web, do not open a public issue.
Email the maintainers or use GitHub's private vulnerability reporting.

## Supported versions

Only the latest version on the main branch is supported.

## Security measures

- Secrets are never committed to the repository.
- Worker tokens are hashed (SHA-256) before storage.
- Task execution uses a container runtime (Docker) with resource limits and network disabled by default when available. When no container runtime is present, it falls back to a child process with a scrubbed environment and a timeout. The fallback is NOT container isolation.
- Network access is disabled by default in the sandbox.
- Temporary task directories are cleaned up after execution.
- Resource limits (memory, timeout, CPU, RAM, bandwidth) are enforced.

## Known limitations

- HTTP only (no TLS) in the current version.
- Process-level isolation (no containers/VMs).
- Worker tokens are long-lived (not auto-rotated).
- No signed commits or releases.
