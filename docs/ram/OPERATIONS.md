# RAM operations (M5–M7)

Keep an authorized copy of the original input. Objects and opt-in M6 checkpoints
are volatile: expiry, withdrawal or process loss can force recomputation from
zero. The OS may page bytes to disk or include them in dumps. Use non-sensitive
data on trusted hosts and agree on limits, duration and an owner stop control.

**Recorded:** [RESULTS.md](RESULTS.md) reports preliminary M4 Windows loopback
with a 32 MiB cap, one warmup and three verified runs each at 64 KiB and 1 MiB.
It reports no benchmark rates. The settings below are suggested starting points,
not measured M5–M7 limits.

## Set budgets before startup

Follow [TESTING.md](TESTING.md) for verified HTTPS, grants, enrollment and the
read-only `snapshot` helper. Use the same integrated build on both hosts.

- **Coordinator:** before `npm start`, export `GW_RAM_MAX_REQUESTER_BYTES=16777216`
  per principal across jobs and `GW_RAM_MAX_JOB_BYTES=8388608` per principal/job.
  Both count pending and active reservations across providers. Use positive
  decimal bytes; unset limits default to `9007199254740991` each.
- **Owner:** start with `--ram-only --ram --ram-mb 32 --ram-min-free-mb 512`.
  The cap is a ceiling; increase the free floor for competing workloads. Omit
  `--ram-only` only for an approved mixed run. Budget space for staging alongside
  the original object, including the full replacement for `put`.
- **Mixed admission (M5):** `hostHeadroomBytes` covers additional local work and
  RAM promises together. `contributableBytes` is the narrower offer for new
  leases, already net of reported reservations. Never add them or subtract those
  reservations twice. Allow for pending promises and runner growth. Remote bytes
  cannot meet local RAM or device VRAM requirements. See [MEMORY_MODEL.md](MEMORY_MODEL.md).

## Watch the provider

Run `snapshot` before, during and after load. Include `hostHeadroomBytes` from
`ram_providers.telemetry` on mixed hosts. Match worker and boot IDs; require
`active: 1` and a future `fresh_until` (25 s freshness window). Check
`usedBytes + stagedBytes <= reservedBytes <= capacityBytes`. Compare active
`ram_allocations` and `ram_receipts.pending_bytes` with the pre-run baseline.

| Signal | Action |
| --- | --- |
| `PRESSURE` or unsafe/unknown sample | Treat both budgets as zero. Stop reserves, writes and renewals. Read, delete or release live data while leases drain on existing deadlines (at most 300 s). Wait for five continuous seconds of healthy samples and a fresh clear report. An unsafe sample or gap over two seconds resets recovery. |
| `CAPACITY` or zero offer without pressure | Check both coordinator budgets, staging, owner cap and lease slots. Full slots block new reservations, not writes within existing leases. Reduce demand or wait for cleanup. |
| `UNAVAILABLE` | Check freshness and back off. One command at a time per provider means concurrent cycles pinned to one worker can be refused even with spare bytes. |
| Timeout, `STALE` or checksum mismatch | Stop using suspect data. Reconcile uncertain operations before retrying; discard lost handles and verify restored bytes against the source. See [RECOVERY.md](RECOVERY.md). |

## Measure and stress

From the repo root with OpenSSL available, run these isolated loopback exercises
separately. The stress runner deliberately crashes its own worker. Stop on a
digest mismatch, broken accounting or failure to reclaim resources.

```bash
npm run ram:build
npm run ram:loopback -- --benchmark --warmups 1 --runs 10 --sizes 65536,1048576 --concurrency 1
npm run ram:stress -- --cycles 12 --crashes 2
```

For **two physical hosts**, run requester and coordinator on A. Pin the only
provider on B with `GW_RAM_WORKER_ID` in A's configured requester shell. Supply
the actual network label and retain independent timestamped evidence from both
hosts. A topology label alone cannot establish a two-host run.

```bash
npm run ram:benchmark -- --topology remote --network wired-lan --warmups 1 --runs 10 --sizes 65536,1048576 --concurrency 1
```

Compare sequential local `Buffer.from` copies with signed HTTPS cycles using
the same bytes. Each HTTPS cycle leases the payload size for 240 s, creates, reads,
verifies, deletes and releases. Try `--concurrency 2` separately within budgets
to observe backpressure. Runs are total per size across lanes. Keep failures:
the benchmark does not retry samples and exits nonzero on error or timeout.

- Save sanitized JSON, exit codes, revision/build, commands, caps, host roles,
  hardware, OS, versions, network RTT/bandwidth, worker IDs, hashes and duration.
  Separate warmups. Report attempts, verified runs, `errorsByCode`, `errorsByStage`,
  `peakInFlight`, `releasedLeases` and cleanup time. With ten successes, nearest-rank
  p95 and p99 both equal the maximum; emphasize counts, median and phase
  `usefulMiBps` (verified round-trip MiB over wall time including failures and
  cleanup). Operation rates use summed operation times for successful cycles.
- Benchmark `cpuUs` is per requester phase; `requester.peakRssBytes` is the
  requester high-water mark since startup. Stress RSS combines requester and
  coordinator only. Sample CPU/RSS separately for coordinator, worker, engine
  and runners; note intervals. Sampled staging and RSS can miss peaks.
- Require stress `ok: true`, expected denials, zero outstanding ledger charges
  and closed children. Record `recoveryMs`, `peak` and `cleanup`. Its separate
  min-free probe tests refusal, not recovery from real host pressure.

## Stop, restart or roll back

1. Stop new work. Delete objects and release each known lease before closing
   clients. Confirm released status and baseline counters (zero on an idle lab
   provider). Silence or an inactive row does not prove reclamation.
2. Stop the worker with Ctrl+C or owner IPC `gw-ram-stop`. Keep the coordinator
   up for the best-effort signed `bye`; check child exit and provider retirement
   before stopping the coordinator. For immediate owner withdrawal, stop first
   and treat outstanding handles as lost.
3. **Restart:** pause, tighter host limits, schedule cutoff, disconnect or owner
   IPC loss can withdraw RAM. `resume()` only resumes compute. With renewed
   consent reuse the origin and credentials without `--register`. Require a new
   boot, fresh zero counters and a verified pinned demo before admitting load.
4. **Rollback:** after draining, unset `GW_RAM_ENABLED` on coordinator and workers,
   remove worker RAM flags and restart in compute-only mode. Verify RAM admission
   is disabled and ordinary compute still works. Preserve the jobs and credit ledger.
