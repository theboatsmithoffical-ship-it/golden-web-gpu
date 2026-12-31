# RAM acceptance results

## Initial M4 — Windows loopback (preliminary)

The integration maintainer reported this run at `385e82c63c3bb8ace40680371ec326c904f4f525`
(`452c6fc^`), before the telemetry changes in `2dee509` and later content-integrity
upgrades. See the [pre-RAM baseline](AUDIT.md) and [acceptance procedure](TESTING.md).

**Setup:** Windows_NT 10.0.26300 x64, Node v24.24.0, freshly built debug
`gw-ram-engine.exe`. Separate local requester and provider processes connected
over verified HTTPS with an ephemeral certificate. The coordinator used in-memory SQLite.

- `npm run ram:test`: Cargo build and tests exited 0; nested RAM JavaScript tests passed 29/29.
- `npm test`: 96/96 passed.

```bash
node scripts/ram-loopback.mjs --benchmark --warmups 1 --runs 3 --sizes 65536,1048576
```

**Demo:** 1,048,579 bytes, `verified: true`. Both readbacks matched:

```text
initialSha256  3424019bf54ffb48a76ac1ef78aec2bf1da9990e1476207b7cc491b89a979c7d
patchedSha256  7e5a552de8ae8dd4b35fce23e64882fa6342ad93c85019fe7b5325b453c1381b
```

| Single demo (ms) | reserve | create | get | patch | getPatched | metadata | delete | release |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| Elapsed | 35.9375 | 190.8775 | 46.4415 | 4.0473 | 43.0388 | 4.1102 | 4.4921 | 4.7837 |

**Benchmark:** Three verified runs each at 65,536 and 1,048,576 bytes. No
benchmark latency or throughput figures were reported.

**Cleanup:** Worker `w_147125d2dd1b` reported 33,554,432 bytes each for capacity
and contribution, with `pressure: false`. Reserved, used and staged bytes were
all zero before the demo, after demo release and after benchmark release. The
worker retired with `active: false`.

This single-host run does not establish two-physical-host operation, native
macOS or Linux behavior, or acceptance of later revisions.

## M5/M6 — initial checkpoint release gate

The integration maintainer reported **234/234 tests passed**, with no failures
or skips, on frozen revision `a8eb8f5` before the final custom owner signing patch.

- `npm run ram:check`: formatting, strict Clippy and build passed; 53/53 Rust
  tests and 48/48 Node RAM integration tests passed.
- `npm test`: 133/133 passed.

**M5:** Mixed CPU/RAM execution, claim and release ordering, lease handling,
telemetry sequencing, acknowledgement retries and restart checks passed.

**M6:** All six signed CLI checkpoint scenarios passed. With the RAM provider
still available after compute worker A saved a checkpoint, worker B ran only
the remaining `sha256_iter` iterations. B recomputed from the start after
provider loss, authenticated requester release, a deliberately altered expected
envelope digest, a generation mismatch or revoked delegation. The digest test
changed metadata, not hardware. After revocation B made no checkpoint read.
Each case produced exactly one 85/15 settlement.

**Setup:** Windows 11 10.0.26300 x64, Intel Core i7-10510U @ 1.80 GHz, 8 logical
CPUs, 8,367,099,904 bytes RAM, Node 24.24.0 and Rust 1.99.1. The debug Rust
engine ran on loopback with verified HTTPS using an ephemeral certificate.

**Loopback reference:** A separate Node self-echo using 16-byte messages over
a persistent connection measured a median application RTT of **0.124 ms**
(50 warmups, 501 samples timed with `process.hrtime.bigint()`). Physical network
bandwidth was unmeasured.

[Scheduling](SCHEDULING.md) · [Checkpoints](CHECKPOINTS.md) · [Stress](STRESS.md) · [Operations](OPERATIONS.md)

## M7 — integrated Windows loopback results

At `13eebf4`, **244/244 tests passed** with no skips. The run used Node v24.24.0,
offline Cargo, the local debug Rust engine and verified HTTPS with fresh certificates.

- `npm run ram:check`: formatting, strict Clippy and build passed; 54/54 Rust
  and 52/52 RAM integration tests passed. With an 80 MiB signed owner limit,
  a 64 MiB runner left exactly 16 MiB for sharing in either admission order.
  All six M6 recovery scenarios passed with one 85/15 settlement each.
- `npm test`: 138/138 passed. `npm run secret-scan`: no potential secrets found.
- `node scripts/ram-stress.mjs --cycles 12 --crashes 2`: 12/12 cycles in 23.625 s
  overall, zero failures. The 28 allocations ended in 25 releases, two crash
  losses and one expiry. Replacement reads of fresh data took 312.25 and 303.18 ms
  from crash. The run confirmed 338 operations, 12,599,752 written bytes and
  89 verified reads (18,894,932 bytes). All 12 abandoned uploads were reclaimed.
  All 17 zero-accounting checks passed; final byte counters, active ledger counts
  and extra direct child handles were zero. Both network and pressure probe closed.

At `a98a998`, `node scripts/ram-pair-benchmark.mjs` used the same debug engine
and two requesters pinned to distinct providers. Each mode excluded one warmup,
then verified five pairs (10 cycles) and both providers' cleanup. Each client
wrote and read 1 MiB per pair. At five samples, p95 and p99 both select the maximum.

| Mode | Median pair (ms) | p95 / p99 (ms) | Useful MiB/s |
| --- | ---: | ---: | ---: |
| Sequential | 1,908.83 | 2,139.87 | 2.048 |
| Parallel | 1,109.65 | 1,227.79 | 3.523 |

At `58f318b`, `node scripts/ram-loopback.mjs --demo-bytes 614400` exited 0 on
Windows with the local debug engine and verified HTTPS using an ephemeral
certificate. Worker `w_1b1763c90fd3` served 614,400 bytes (`verified: true`).
Both SHA-256 digests matched [TESTING.md](TESTING.md): initial
`956b26305d0d73e18ae0f2c3e41516b0dc5eefcb699183e4c54cbf118664ba39` and patched
`34bd2284a61ee86dce8a1628f633276a81b6e61e01f3b64935885f8b44f037fb`.
Before the demo and after release, capacity and contribution were each 33,554,432
bytes, used, reserved and staged bytes were zero, and `pressure: false`.
The worker retired with `active: false`.

See the earlier [instrumented benchmark at `a8eb8f5`](BENCHMARKS.md) and
[initial stress run at `0372866`](STRESS.md). These short single-host runs do
not establish sustained performance or physical link bandwidth. The [two-host
demo, remote benchmark and owner-stop checks](TESTING.md) remain unrun.

## M7 — expanded Windows release checks

At `be20c0e`, `node --test --test-concurrency=2 tests/ram/*.test.mjs` passed **57/57**
with zero failures or skips. `npm run secret-scan` found no potential secrets.
The 54 Rust and 138 top-level Node tests passed at `13eebf4`. Production code and
those two suites were unchanged: **249 passes across separate runs**.

New cases covered controlled slow-reader backpressure over real HTTPS, isolated active sidecar
loss, a brief provider poll interruption and heartbeat expiry. Three mixed compute-lease/RAM
churn cycles held results after the compute child exited and settled exactly once each.

[STRESS.md](STRESS.md): `node scripts/ram-stress.mjs --cycles 48 --crashes 3` ran on Windows
debug loopback at `84bf233` (identical script at `4db59bf`). In 86.489 s through process tree
exit: 48/48 cycles, 3 recoveries, 0 failures, 342 reads and 1,313 confirmed operations.
The 587 signed samples (144 during staging) showed a minimum `hostHeadroomBytes` of 1,025,073,153.
All 54 zero-accounting checks passed, with no residual charges or child handles.
Separate physical hosts, native Linux/macOS and CI remain unverified.
