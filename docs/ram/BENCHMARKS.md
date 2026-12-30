# M7 RAM benchmark — Windows loopback

**Verified throughput: 2.198 MiB/s over signed HTTPS vs 541.955 MiB/s for local
buffer copies.** Each path verified 30/30 cycles (190,054,400 bytes counting both
directions). Measured phases totaled 82,476.217 ms over HTTPS and 334.438 ms
locally. These rates divide total verified bytes by summed phase wall time.

## Run and method

- Revision `a8eb8f55ea2da793b5117c2309232f729bee6358`, 2026-12-30 23:35 UTC.
- Windows 11 x64 (10.0.26300), Intel Core i7-10510U, 8 logical CPUs,
  8,367,099,904 bytes RAM, Node v24.24.0, rustc 1.99.1.
- Offline locked Rust dev build (unoptimized, debug info), no binary or owner
  overrides. In-memory SQLite, verified TLS, one pinned 32 MiB provider.

```sh
npm run ram:build
node scripts/ram-loopback.mjs --demo-bytes 614400 --benchmark --warmups 1 --runs 10 --sizes 65536,1048576,8388608 --concurrency 1 --timeout-ms 840000
```

Per size and path: one excluded warmup, then 10 measured cycles, one at a time.
Both paths used identical `SHAKE256(golden-web-ram-v1)` payloads. Local write/read
used `Buffer.from`; HTTPS used a fresh 240 s lease, create/get through the relay
and Rust engine, delete and release. Both checked bytes and SHA-256. Phase time
includes verification and applicable lease and cleanup work. Write/read rates use
only the summed times for each operation.

## Measured results

Latencies are **p50 / p95 / p99 in ms**. The median averages the middle pair.
At n=10 both nearest-rank tails select the maximum; they do not establish a
stable tail estimate. The runner did not emit raw samples for pooled percentiles.

| Size | Path | Write | Read | Cleanup (delete + release) |
| --- | --- | ---: | ---: | ---: |
| 64 KiB | Local | 0.03625 / 0.05590 / 0.05590 | 0.03510 / 0.04570 / 0.04570 | — |
| 64 KiB | HTTPS | 35.211 / 43.439 / 43.439 | 25.933 / 39.057 / 39.057 | 12.207 / 16.537 / 16.537 |
| 1 MiB | Local | 0.24465 / 0.31700 / 0.31700 | 0.20405 / 0.23920 / 0.23920 | — |
| 1 MiB | HTTPS | 607.735 / 720.614 / 720.614 | 337.552 / 369.092 / 369.092 | 8.981 / 14.985 / 14.985 |
| 8 MiB | Local | 2.2201 / 7.5341 / 7.5341 | 2.2089 / 3.8420 / 3.8420 | — |
| 8 MiB | HTTPS | 4477.332 / 5299.924 / 5299.924 | 2595.259 / 3042.929 / 3042.929 | 13.672 / 37.297 / 37.297 |

| Size | Path | Write / read MiB/s | Phase MiB/s | Wall ms | Requester CPU ms (user / system) |
| --- | --- | ---: | ---: | ---: | ---: |
| 64 KiB | Local | 1651.691 / 1729.864 | 448.543 | 2.787 | 0 / 0 |
| 64 KiB | HTTPS | 1.704 / 2.238 | 1.493 | 837.239 | 78 / 0 |
| 1 MiB | Local | 4221.369 / 4773.270 | 688.428 | 29.052 | 31 / 0 |
| 1 MiB | HTTPS | 1.602 / 2.967 | 2.041 | 9800.399 | 391 / 62 |
| 8 MiB | Local | 2803.653 / 3226.093 | 528.752 | 302.599 | 250 / 47 |
| 8 MiB | HTTPS | 1.767 / 3.064 | 2.227 | 71838.579 | 2828 / 484 |

Requester CPU is per measured phase; short phases can register zero. Requester
peak RSS since startup after each size was 54,763,520, 85,528,576 and 164,827,136
bytes respectively.

## Process lifetimes and cleanup

A private Windows Job Object tracked the launcher and its descendants only.
Discovery ran every 50 ms. Retained process handles supplied lifetime CPU
(`GetProcessTimes`) and OS peak working set (`K32GetProcessMemoryInfo`) after
exit. Service totals include startup, demo, warmups, benchmark and shutdown.

| Process | CPU ms (user / kernel) | Total CPU ms | Peak RSS bytes |
| --- | ---: | ---: | ---: |
| Coordinator / launcher | 6390.625 / 1046.875 | 7437.500 | 79,720,448 |
| Worker | 3015.625 / 1500.000 | 4515.625 | 81,350,656 |
| Rust engine | 78109.375 / 1375.000 | 79484.375 | 14,266,368 |
| Demo requester | 187.500 / 62.500 | 250.000 | 58,208,256 |
| Benchmark requester | 4125.000 / 781.250 | 4906.250 | 164,827,136 |

The 614,400-byte demo verified both reads across a 32-byte patch. All warmups
passed; no errors, retries or timeouts. All 30 measured leases released.
Reserved, used and staged bytes were zero with no pressure before the demo and
after each release checkpoint. From receipt of the final size row, the zero
report arrived in 40.922 ms and retirement (`active: false`) another 83.167 ms
later. The job was observed empty at +186.749 ms (93.447 s total, exit 0).

**Limits:** The debug engine used the most CPU. Staging peaks and continuous
host headroom were unmeasured. A separate 16-byte loopback TCP application echo
had a 0.124 ms median RTT (501 samples after 50 warmups); it measures neither
HTTPS nor a physical link. Bandwidth, two-host operation, higher concurrency,
optimized builds, sustained load and other platforms remain unverified.
