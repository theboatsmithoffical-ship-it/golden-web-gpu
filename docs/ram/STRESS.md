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
