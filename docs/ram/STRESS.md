# M7 stress: initial Windows loopback run

**Passed once at `037286629d9fc4128d3d6aef9ad755382b089f95`.** This frozen M4
snapshot predates M5/M6 integration. Two jobs competed for a 32 MiB logical
offer from one local worker over verified HTTPS with an ephemeral certificate.
The worker ran a freshly built debug Rust sidecar. A separate engine simulated
pressure by requiring an impossibly high minimum of free bytes.

| Measurement | Observed |
| --- | --- |
| Outcome | Exit 0; 12/12 cycles, 2/2 crash recoveries, 0 unexpected failures |
| Lease accounting | 28 allocations = 25 releases + 2 lost on holder crashes + 1 expired |
| Expected denials | 12 each: minimum-free policy, last-slot loser, full provider, stale generation, over-budget overwrite; 2 stale boots, 1 expired lease, 1 withdrawn provider |
| Data checks | 60 churn generations; 89 verified reads (18,894,932 bytes); 12,599,752 accepted write bytes including staging; 338 confirmed operations |
| Provider accounting | 154 samples; observed peaks of 33,554,432 reserved, 262,146 used and 262,144 staged bytes; 12/12 abandoned uploads reclaimed on release |
| Runner RSS | 38,686,720 bytes at start; 67,477,504 after first cycle; 72,089,600 after last; 82,374,656 peak. Node coordinator and requesters only; excludes worker and sidecars |
| Elapsed | 25.325 s excluding build; churn took 19.471 s (0.616 cycles/s, 0.924 verified read MiB/s including refusals, verification and release) |
| Crash to verified replacement read | 288.82 ms and 365.10 ms |
| Cleanup timing | 38.99 ms maximum cycle release; 151 ms expiry lag; 35.01 ms orderly withdrawal; 77.88 ms final close |
| Cleanup checks | 17 zero-accounting checks; reserved, used and staged bytes all zero at baseline and finish. Final ledger: 0 active providers, allocations, objects, pending requests or pending bytes |
| Process cleanup | Network and pressure probe closed; 0 extra direct child handles; post-run process check found 0 engines from this worktree |

Each crash followed confirmed publication and readback. The runner immediately
restarted the same worker identity with a new boot and wrote fresh data. These
times do not measure recovery of lost bytes or bound normal heartbeat timeout.
This short, single-host run establishes neither sustained performance nor
two-host, other-platform or later-revision behavior.

## Reproduce this snapshot

From the root of a fresh checkout of the SHA above, use Windows PowerShell,
Node v24.24.0, npm, OpenSSL and Cargo (1.99.1 here) with locked dependencies
already cached. Confirm the SHA before building. The command uses only local
fixtures and deliberately stops its own worker twice.

```powershell
git rev-parse HEAD
$env:GW_RAM_BIN = $null
$env:CARGO_NET_OFFLINE = 'true'
$env:npm_config_offline = 'true'
$env:CARGO_TARGET_DIR = Join-Path $PWD 'ram\target'
$env:CARGO_BUILD_JOBS = '2'
npm run ram:build
if ($LASTEXITCODE -ne 0) { throw 'RAM build failed' }
node scripts/ram-stress.mjs --cycles 12 --crashes 2
```

Check exit 0 and the JSON summary for `ok: true`, completed cycles and
recoveries, expected denials, zero failures and clean final counters.

## Windows loopback: 48 cycles with signed headroom sampling

**Passed once at `84bf233f4b18cec5520dc43013870cc0b9117b61`** on Windows 11
x64 (10.0.26300), Node v24.24.0, Intel Core i7-10510U (8 logical CPUs),
8,367,099,904 bytes RAM. `GW_RAM_BIN` selected a prebuilt debug Rust engine.
Two jobs competed over verified HTTPS for 32 MiB; limits were 240 s for work
and 15 s for cleanup.

```powershell
node scripts/ram-stress.mjs --cycles 48 --crashes 3
```

| Measurement | Observed |
| --- | --- |
| Outcome | Exit 0; 48/48 cycles, 3/3 crash recoveries, 0 unexpected failures. Runner 86.354 s; process tree empty at 86.489 s |
| Churn | 80.030 s, 0.600 cycles/s, 0.900 verified read MiB/s; 240 generations, 48/48 abandoned uploads reclaimed |
| Confirmed traffic | 1,313 operations; 342 verified reads (75,522,384 bytes), 50,353,952 accepted write bytes including staging; both byte totals matched the ledger |
| Leases and denials | 101 allocations = 97 releases + 3 lost + 1 expired. Expected denials: 48 each for pressure, last slot, full capacity, stale generation and overwrite; 3 stale boots, 1 expiry, 1 withdrawal |
| Accounting | 588 checkpoints; observed peaks of 33,554,432 reserved, 262,146 used and 262,144 staged bytes |
| Crash to verified fresh read | 375.186, 452.887 and 514.127 ms; the lost data was not restored |
| Cleanup | Maximum cycle release 46.306 ms, expiry lag 141 ms, withdrawal 37.400 ms, final close 85.201 ms. 54 zero checks; final counters and ledger all zero, network and probe closed, no extra direct child handles |

**Headroom:** 587 signed active-provider samples included 144 during open PUTs
across all 48 cycles. Both sets had minimum host headroom of 1,025,073,153 bytes
and minimum available RAM of 1,092,706,304 bytes (1 MiB minimum-free policy).
Maximum sample age was 28 ms; maximum gap was 4,091 ms. These are checkpoint
observations, excluding the pressure probe and retired accounting check.

**RSS:** Runner (coordinator and requesters) reported 38,756,352 bytes at start,
67,407,872 after cycle 1 and 77,832,192 after cycle 48. A private Windows Job
Object tracked only this command and its descendants. Live working sets were
sampled at process discovery and every 100 ms nominally (185 ms maximum observed
gap). OS peaks and CPU cover each process lifetime, including startup and exit.

| Process | Live samples | First / last / max live MiB | OS peak MiB | CPU s |
| --- | ---: | ---: | ---: | ---: |
| Runner | 779 | 3.05 / 82.39 / 83.95 | 84.57 | 16.641 |
| Churn worker | 724 | 20.12 / 61.28 / 73.44 | 73.50 | 5.484 |
| Churn engine | 722 | 1.86 / 5.54 / 5.56 | 5.56 | 59.078 |
| Pressure probe | 772 | 2.50 / 4.45 / 4.48 | 4.86 | 0.047 |

Replacement worker/engine peak MiB pairs in order: 56.24/4.56, 56.15/4.55,
57.53/4.95. The two shortest engines had only two live samples each. Other local
tests may have overlapped. This single bounded run cannot establish continuous
headroom, long-term RSS stability or performance on separate hosts.
