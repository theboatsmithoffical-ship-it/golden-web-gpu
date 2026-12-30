# M5: scheduling compute beside RAM objects

A task must fit on the worker that will run it. A remote lease holds explicit
objects; it adds **zero** bytes to the worker's physical RAM or GPU VRAM. On a
host doing both kinds of work, a task lease and a pending object reservation
compete for the same local headroom.

## Which tasks fit?

`claimTask` and the quorum check `hasEligibleWorker` in `src/network.mjs` use
`workerProfile` from `src/ram/admission.mjs` and the same `chooseBackend` as
`rankNodes` in `src/scheduler.mjs`. Use the coordinator profile for comparisons:
standalone `nodeProfile()` samples local free RAM and CPU utilization, without
access to the coordinator's leases. Ranking sorts fitting profiles by descending
capacity, preserving input order for equal scores. It does not reserve a slot.

The worker must be online, seen within 30 seconds, support the category and
have fewer leased tasks than `maxConcurrent`. A RAM-only worker pauses its
compute status. A fresh RAM poll does not refresh the compute heartbeat.

Put `hardware` on the job and the following requirements in `spec`. Sizes are
positive safe integers. Use **one** unit per resource: `Mb` means MiB
(1,048,576 bytes); the converted byte count must also be a safe integer.

| Requirement | Admission rule |
| --- | --- |
| `minCpuCores` | 1–256, default 1. Every backend needs host cores. This checks inventory; concurrency is controlled by slots. |
| `minRamBytes` or `minRamMb` | Local working set on every backend. Default 8,192 MiB for `high_mem`, otherwise no explicit minimum. A mixed worker also applies the runner floor below. |
| `minVramBytes` or `minVramMb` | A positive request needs a GPU. `hardware: "gpu"` or `requireGpu: true` defaults to 1,024 MiB. Maximum 1,000,000 MiB. The scheduler's `cpu+gpu` choice also requires both resources. |

One reported device must cover the requested VRAM plus all leased VRAM on
that worker. The scheduler falls back to the primary inventory field if no
device list is available. This conservative check neither pools boards nor
tracks actual per-device occupancy. A GPU cannot bypass a failed local check.

## Which memory budget applies?

- **Compute only:** When `GW_RAM_ENABLED` is not `1`, the provider table is
  absent, or the worker has no provider row, use registered RAM minus leased
  local requirements. Old provider rows are ignored when disabled. There is
  no mixed runner floor or live OS headroom check on this path.
- **Mixed:** With RAM enabled and a provider row, require the current active
  boot, valid telemetry, no pressure and positive `hostHeadroomBytes` bounded
  by physical availability. A stale or retired boot cannot fall back to static
  inventory. The signed report path orders reports by increasing `reportSeq`
  within a boot. Freshness ends 25 seconds after the earlier of sampling and
  coordinator receipt. Missing or stale headroom or worker limits block new
  compute claims and new object reservations alongside leased compute tasks.

The worker signs two limits alongside the engine's headroom measurement:

- `--memory-mb` (default **512 MiB**) sets the per-runner `runnerBytes` budget.
  Each mixed task reserves the largest of its local requirement, `runnerBytes`
  and the sandbox minimum of 64 MiB. A RAM-only worker reports `runnerBytes = 0`,
  which blocks compute even if its registry status still says online.
- `--max-ram-mb` (default **2,048 MiB**) sets `maxRamBytes`, the owner's ceiling
  for all runner and object commitments combined. The runner budget cannot exceed
  it. `--ram-mb` separately caps the portion offered for object storage.

These defaults apply at worker startup. The coordinator does not substitute
them for missing signed fields. The scheduler accounts for logical working sets.
Docker enforces a hard per-container memory limit; the local Node fallback caps
only V8 old space, not process RSS. A lease transition does not prove that a
child process has exited.

## Reconciling the two admission orders

The engine computes a budget for physical RAM and each effective OS limit.
For each pool, `occupied = total - available` and the last safe occupancy is
`floor((total * maxPressurePct - 1) / 100)`. Take the smaller of availability
above the owner's free floor and room below that occupancy limit, then reserve
32 MiB for runtime and IPC. From the smallest pool budget subtract only
`reservedBytes - usedBytes - stagedBytes`. The result is `hostHeadroomBytes`
before sharing caps. Invalid inputs or pressure close admission. See the
[memory model](MEMORY_MODEL.md) for the platform measurements.

`usedBytes` and `stagedBytes` are disjoint, already backed parts of a reservation.
They already reduce observed availability. `hostHeadroomBytes` covers additional
local work and RAM promises together. `contributableBytes` is the narrower offer
for **new object reservations**; a full sharing quota can reduce it to zero while
local compute still fits. Never add the two counters.

**Object first.** In the SQLite write transaction that leases a task, let `L`
be active, unexpired allocation bytes on this worker and boot, `P` the worker's
unresolved pending reserve bytes, and `C` the sum of leased local working sets
including runner floors. All terms below are bytes:

```text
R = max(reservedBytes, L + P)
unbacked = R - usedBytes - stagedBytes
limit = min(registered RAM, maxRamBytes)
room = min(hostHeadroomBytes - (R - reservedBytes),
           availableBytes - unbacked,
           limit - R)
remaining = max(0, room - C)
```

The new task must fit in `remaining`. Taking the maximum avoids charging a
pending reservation twice if a poll already includes it. Subtracting all of
`C` allows for runner growth and can be conservative when RSS is already in
the sample. For example, with 768 MiB of headroom, no existing charges and
nonbinding other limits, an unseen 256 MiB promise leaves exactly 512 MiB.
One more byte prevents a default mixed runner from starting.

**Compute first.** The RAM store checks the offer at placement and again before
first delivery. Start with the smaller of `contributableBytes` and the sharing
cap minus `max(L, reservedBytes)`. The cap is `capacityBytes`, further limited
by `maxRamBytes` when present. With leased tasks, also cap the offer by the
formula above using `P = 0`: one command exclusively occupies the provider,
so delivery must not subtract its own pending receipt. With no leased tasks,
the sharing offer suffices, including for RAM-only providers.

Placement charges the pending bytes before dispatch. Active and pending
reservations count against both the authenticated principal's quota and that
principal's RAM job quota. A matching retry reuses the receipt. Confirmation
replaces the pending charge with a live allocation; refusal clears it. A lost
delivered command retires the uncertain boot. Compute commitments come from
`leased` tasks: an expired but unswept lease still counts until requeued or
made terminal. Completion, failure and cancellation also remove that charge.

## Selection, authorization and payment

Claims scan high priority first, then oldest job and oldest task, skipping
non-fitting candidates. Equal timestamps have no further ordering guarantee.
A worker with a leased or completed replica of the same unit cannot take
another. Failed attempts can be replaced; tiebreak replicas use the same fit
checks. At quorum, leased base replicas still matter, and eligible pending base
replicas can delay settlement within the existing grace period. RAM reservations
add no charge or reward. Verified workers share the existing 85% pool, rounded
down in micro-credits; the network receives the remainder.

`spec.remoteObjectBytes` is rejected. A requester label, job spec or object ID
does not grant RAM access. The separate M6 checkpoint binding requires an
authorized requester, an opted-in signed HTTPS compute worker distinct from
the storage provider, and attempt checks on reports. Losing the checkpoint
does not turn remote capacity into a prerequisite for recomputation.

## Focused check

```sh
node --test tests/ram-admission.test.mjs
```

These seven SQLite tests exercise coordinator decisions with fixture telemetry.
They do not measure native runner memory, verify transport, or establish
two-host behavior.
