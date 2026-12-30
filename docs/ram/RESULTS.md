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
