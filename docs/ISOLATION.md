# Host privacy, isolation and security (Golden Web)

Golden Web borrows processing power, never the computer itself.

## What the network may use

Only explicitly authorized resources: CPU cores/threads, GPU, RAM, bandwidth, and
a private temporary directory. Nothing else.

## What the network may never do

- Open, control or interact with the host browser.
- View tabs, history, cookies or saved passwords.
- Access desktop, screen, keyboard or mouse.
- Read personal files or folders.
- Access personal accounts or applications.
- Retrieve saved credentials, tokens or authentication information.
- Install software or execute arbitrary commands.
- Access webcams, microphones or other peripherals.
- Control the host operating system.
- Access files outside the authorized task storage.

## How isolation is implemented

- Each task runs in a separate child process (`src/sandbox.mjs`).
- The child gets a scrubbed environment: host secrets/tokens are removed.
- Network access is disabled by default (`GW_NO_NETWORK=1`) unless a task
  explicitly requires it.
- A private temp directory is created per task and deleted after completion.
- Memory is capped via `--max-old-space-size`.
- A hard timeout kills runaway tasks.
- The worker never receives OS-level control; it only claims tasks and reports
  results.

## Stronger isolation (recommended for production)

The process-level sandbox is a baseline. For stronger guarantees use:
- Linux: containers (Docker/Podman) or gVisor/Firecracker.
- Windows: Windows Sandbox or Hyper-V isolated containers.
- macOS: sandbox-exec profiles or virtual machines.

## Host owner controls

The worker CLI supports:
- `--cpu-pct`, `--max-ram-mb`, `--max-bandwidth-kbps`, `--max-concurrent`
- `--schedule` (planned) for participation windows
- Pause/resume via SIGSTOP-friendly `pause()`/`resume()` (API)
- Immediate disconnect: `worker.disconnect()` or Ctrl+C (stops and deregisters)
- `--status` prints current host control state and exits

When disconnected, the worker stops polling and reports `stopped` to the
coordinator. The coordinator's lease expiry then reassigns in-flight tasks.
