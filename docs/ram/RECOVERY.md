# RAM recovery

**Keep an authorized external copy.** Only the provider's Rust process owns the volatile objects. SQLite holds RAM control metadata. Provision the requester's key, principal and allowed `jobIds` in `GW_RAM_REQUESTERS`; a RAM job namespace cannot be recovered from the legacy compute table.

## Incident response — [v1 protocol](PROTOCOL.md)

- **Compute worker loss:** [M6 checkpoint resume](CHECKPOINTS.md) is limited to `sha256_iter` jobs with one unit and one replica, explicitly bound before execution. A replacement worker can resume from a valid checkpoint on the surviving provider. Otherwise recompute from the original input at iteration zero. The legacy SQLite `checkpoints.state` disk store is separate and provides no fallback for RAM objects.
- **Dropped ACK or timeout:** The 15-second command deadline does not prove failure. Retry the identical frame with the same `requestId`, principal and job, but a fresh timestamp, nonce and signature. The coordinator must replay the recorded outcome; changed content under that ID conflicts. Relay redelivery keeps `commandId`. Use a new `requestId` for each new operation, including each new chunk. A replayed success does not prove the lease is still live.
- **Network interruption:** A shutdown `bye` is best effort; silence does not release capacity. Exclude telemetry older than 25 seconds from placement. Resume only after confirming the same `bootId`, live `allocationId`, current `leaseVersion` and object `generation`. Never count uncertain capacity as free or let old and replacement writers both serve the job.
- **Owner withdrawal:** Host pause or disconnect, reduced host limits, schedule expiry, a `gw-ram-stop` message or loss of the owner IPC channel can revoke RAM. `resume()` affects only compute. Restart the worker under an eligible policy and follow the new-boot procedure below.
- **Engine exit or new boot:** Contents are lost. Fence the old boot and reject late results. **Treat coordinator restart as loss too**, even if worker memory survives. Stop using old handles, let unreachable leases expire, then reserve afresh. The requester must repopulate from the authorized source and verify a generation-pinned readback against its SHA-256 before resuming.

## What the local stores enforce

- **Lease:** Wire TTL is 1–300 seconds. Version starts at 1; renew before expiry to extend and increment it, within the original local lifetime limit. Every timed lease call checks expiry first. Release or expiry drops the whole store and returns the reservation once. Only the same principal, job and final version can repeat a successful release. Expired leases return `STALE`; retired IDs are held for 300 seconds, then may return `NOT_FOUND`. New reservations return `CAPACITY` at `maxAllocations` live leases or `maxAllocations + 4096` live plus retired entries, even with spare bytes and no pressure.
- **Upload:** Start `create` at generation 0. Use one `uploadId` per write and follow `nextOffset`. Only completion publishes and increments generation. After 30 seconds without an accepted chunk, upload cleanup discards staging, preserving any previous publication. Check metadata and restart at offset zero with a fresh upload ID.
- **Object limits:** Live IDs, pending creates and tombstones share `min(quotaBytes, 4096)` slots. Deleted IDs stay retired for the allocation. Objects are limited to 64 MiB and chunks to 256 KiB. Before staging each chunk, the engine checks that the original object (zero bytes for `create`), bytes staged for other uploads and the full declared upload fit together. All committed and staged bytes plus the incoming chunk must also fit the quota.
- **Clock:** The stores take caller-supplied Unix milliseconds. Drive both expiry routines even while disconnected; idle cleanup needs a local sweep. Use nondecreasing time anchored to a monotonic clock. Clock jumps or suspension can affect deadlines; synchronize hosts (signed request skew ±60 seconds) and renew early.

## Validate

Windows standalone `rustc --edition 2021 --test` results: `ram/src/leases.rs` (`9119da6`) 8/8; `ram/src/objects.rs` (`6fc2616`) 12/12. These cover local behavior only.

Deployment drill: drop a final-chunk ACK and retry; check for one generation increment. Interrupt the network mid-upload with the engine running, then check `stagedBytes` falls after idle cleanup and `reservedBytes` falls once at lease expiry. Restart the engine and coordinator separately; verify old handles fail and restored bytes match the source hash.
