# RAM discovery and admission

`gw_ram_engine::discovery::Policy::report` samples the local host on every call. It
does not allocate payload memory, reserve pages or start a background monitor.
Use `host_headroom_bytes` (`hostHeadroomBytes` in JSON) as the budget for all
**additional** host workloads combined. New shared RAM reservations also have to
fit within `contributable_bytes` (`contributableBytes`). These budgets overlap:
never add them together.
Serialize admission with accounting updates and resample before backing promises.

```rust
use gw_ram_engine::discovery::{Policy, Telemetry};

let policy = Policy {
    capacity_bytes: 512 * 1024 * 1024,
    min_free_bytes: 1024 * 1024 * 1024,
    max_percent: 10,
    max_pressure_pct: 85,
};
let snapshot: Telemetry = policy.report(0, 0, 0);
```

## Accounting

All amounts are `u64` bytes. `reserved` is the entire outstanding promise,
including disjoint `used` (committed payloads) and `staged` (in-progress payloads)
already backed by memory. Count untouched or merely pre-sized buffers as unbacked
until they actually consume memory. Moving staged data to used should not change
the total reservation.

```text
capacity = min(capacity_bytes, floor(physical_total * max_percent / 100))
unbacked = reserved - used - staged

For physical RAM and each additional OS limit:
    occupied = total - available
    last_safe = floor((total * max_pressure_pct - 1) / 100)
    budget = min(available - min_free_bytes, last_safe - occupied) - 32 MiB

hostHeadroomBytes = smallest_budget - unbacked
contributableBytes = min(max(0, capacity - reserved), hostHeadroomBytes)
```

Either zero capacity input disables sharing. `Policy::default()` is off.
A full or reduced sharing cap, or a full runtime allocation table, can set
`contributableBytes` to zero without reducing `hostHeadroomBytes` or triggering
pressure. Outstanding promises still count against host headroom.
The pressure threshold is exclusive, including after new reservations. The
32 MiB margin is extra space for transient IPC and runtime costs; the caller
must bound those costs and account separately for larger buffers. The free
floor and margin apply to every pool. Percentage products use `u128`.
Invalid percentages, a zero pressure threshold, missing required measurements,
inconsistent counts, or a negative host budget produce `pressure = true` and
zero for both discovery budgets. Equal-to-budget promises can still be backed.

Example: with the pressure threshold nonbinding, 500 MiB available, a 100 MiB
free floor and 200 MiB reserved (120 used, 30 staged), host headroom for new
work is `500 - 100 - 32 - (200 - 120 - 30) = 318 MiB`. With a 210 MiB sharing
cap, only 10 MiB of that 318 MiB can go to new shared reservations. Backing the
last 50 MiB reduces availability and unbacked promises by the same amount.

## Runtime pressure and recovery

The first unsafe or unknown sample immediately blocks new allocations, writes
and lease renewals. Existing leases drain on their current deadlines. Reads,
metadata, deletes, release and local expiry remain available under their usual
lease checks. Admission reopens only after five continuous seconds of healthy
samples. An unsafe sample or a sampling gap longer than two seconds resets
that recovery window.

During recovery the runtime can report `pressure: true` and zero
`contributableBytes` alongside a positive `hostHeadroomBytes` from a fresh,
healthy sample. Consumers must treat **both** effective budgets as zero whenever
`pressure` is true.

## Measurements

`Telemetry` serializes with camelCase keys. `totalBytes`, `availableBytes` and
`hostUsedBytes` describe physical RAM as reported by the OS; host used is total
minus available. `pressurePct` is the highest whole-percent occupancy across
physical RAM and the additional limits below. It is a utilization estimate,
not an OS stall-time metric. `pressure` also covers insufficient reserves and
invalid inputs. `swapUsedBytes` is nullable and never increases the RAM budget.
`sampledAt` is Unix milliseconds. `platform` and `arch` are Rust target names.

| Host | Physical and swap observations | Additional constraints |
| --- | --- | --- |
| Windows | `GlobalMemoryStatusEx` physical totals and availability. Swap is `null`. | The `PageFile` fields are commit limit and remaining commit, not actual swap usage. Process virtual address space is checked separately. |
| Linux | `/proc/meminfo` `MemTotal` and `MemAvailable`, in KiB. Swap is `SwapTotal - SwapFree` when known. | Resolve `/proc/self/cgroup` against `/proc/self/mountinfo` and walk visible ancestors. v2 uses the tighter finite `memory.max` / `memory.high` against `memory.current`; v1 uses memory and, if present, combined memory+swap limit/usage. |
| macOS | `hw.memsize` and Mach `free_count` times native host page size. This conservative estimate excludes inactive and compressed pages. `vm.swapusage` supplies swap when available. | Require explicit normal `kern.memorystatus_vm_pressure_level`; unknown or elevated pressure blocks contributions. |

Unsupported systems and failed physical probes report zero host counts and
100% pressure. Unknown additional limits can block admission while preserving
valid physical observations. Linux cannot observe ancestors hidden by a cgroup
namespace; ambiguous or escaped mount paths fail closed. A snapshot cannot
guarantee future availability against competing processes. Keep allocations
fallible and bounded, monitor ongoing reservations and retain OS-level limits.

## Local checks

From the repository root with dependencies cached:

```sh
cargo build --manifest-path ram/Cargo.toml --offline --locked
cargo test --manifest-path ram/Cargo.toml --offline --locked
cargo clippy --manifest-path ram/Cargo.toml --offline --locked --all-targets -- -D warnings
cargo fmt --manifest-path ram/Cargo.toml --check
```

Synthetic tests exercise accounting and Linux cgroup fixtures on every host.
The integration test samples the current OS without allocating a payload; run
it on each supported operating system to validate native behavior.
