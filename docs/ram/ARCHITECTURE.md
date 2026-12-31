# RAM v1 service architecture

A requester leases a byte budget on one consenting worker and explicitly copies,
reads and changes volatile objects by ID. This service does **not** extend an OS
heap, provide swap, expose pointers or share GPU memory. Use reconstructible data:
loss of the engine destroys its objects. Sharing affects compute admission on
mixed hosts but leaves compute pricing and 85/15 settlement unchanged.

```text
A: requester (client.mjs) ── signed HTTPS POST ──► coordinator ◄── signed HTTPS POST ── B: worker (relay.mjs)
                                                   │ control metadata                    │ private stdin/stdout
                                                   ▼                                     ▼
                                                 SQLite                            gw-ram-engine (Rust)
```

Arrows show who opens connections. B needs no inbound port. There is no direct
requester-to-worker connection. Both HTTPS hops terminate at the coordinator;
the requester, coordinator and provider must all be trusted with plaintext.

## Control and transfer paths

1. **Enroll.** `src/worker.mjs` calls `src/ram/provider.mjs` to check opt-in,
   limits, executable and CA. First enrollment uses JSON `POST /api/workers/register`
   over verified HTTPS. Saved credentials bind the worker ID and Ed25519 key to
   that origin. `--ram-only` sets compute status to `paused` before RAM startup;
   in mixed mode the relay polls independently but obeys host controls.
2. **Advertise.** `src/ram/relay.mjs` creates a fresh `bootId` and starts one
   long-lived child via `src/ram/engine.mjs`. The adapter passes limits and boot
   ID, with a minimal environment and no signing keys. The relay sends local
   `stats` telemetry in `hello`, waits for acceptance, then long-polls under
   `/api/ram/v1/worker/:workerId`. Reports older than 25 seconds cannot justify
   placement. Stopping closes the engine locally and attempts `bye` even if the
   coordinator is unreachable. A host pause or disconnect, reduced host limits
   or the end of a scheduled window can withdraw RAM. So can a stop message
   over the owner's IPC channel or loss of that channel. `resume()` resumes only
   compute; sharing RAM again requires a worker restart with a new `bootId`.
3. **Authorize and dispatch.** `src/ram/client.mjs` posts to
   `/api/ram/v1/request/:keyId`. The [coordinator contract](PROTOCOL.md) maps
   that key to an operator-defined principal and checks the exact `jobId` on
   every call. A legacy job ID or `x-gw-user` grants no access. The coordinator
   sends one command at a time per worker in a `poll` **response**. A write's
   raw chunk travels with that command.
4. **Execute and reply.** The relay forwards the command over the child pipes.
   It checks the reply's boot and `commandId` and posts `result` with telemetry
   and any `get` bytes. The coordinator returns the matching outcome to the
   requester. SQLite holds control metadata, never the object payload. After a
   lost acknowledgement the relay polls again; redelivery uses the same command ID.

Both clients use `src/ram/transport.mjs`: verified TLS 1.2+, explicit CA, no
redirects or bearer fallback. Ed25519 signs method, path, timestamp, fresh nonce
and SHA-256 of the exact frame. The RAM HTTP body is one `application/octet-stream`
frame; IPC uses the same layout: two big-endian 32-bit lengths, 2–8,192 bytes of
UTF-8 JSON, then 0–262,144 raw bytes (270,344 bytes maximum overall). The adapter
allows one pending IPC request and stops the child on timeout (5 s) or bad framing.

## What the byte counters mean

| Quantity | Meaning |
| --- | --- |
| Owner cap | `--ram-mb 64` sets a 64 MiB ceiling. The minimum free-memory reserve defaults to 512 MiB. Pressure blocks new reservations, renewals and writes. |
| M5 mixed admission | `hostHeadroomBytes` covers additional local work and RAM promises together. `contributableBytes` is the offer for new leases **after** reported reservations. Never add the two. Remote objects cannot satisfy local RAM or GPU VRAM requirements. |
| `reservedBytes` | Sum of live logical lease budgets in `ram/src/leases.rs`. Reserving does not allocate or pin that many physical bytes. A full lease table blocks new reservations even with spare bytes and no pressure. |
| `usedBytes` and `stagedBytes` | Committed objects and unfinished uploads in `ram/src/objects.rs`. Per lease, committed + staged + incoming chunk must fit its budget, even on the publishing chunk. |
| RSS | Actual resident memory of each process. Measure separately: allocator and metadata overhead, protocol buffers and client copies are outside the logical byte counters. |

Before staging each chunk, the engine also checks that the original object (zero
bytes for `create`), other uploads' staged bytes and this upload's full declared
size fit the lease together.

For example, replacing a 4 MiB object with another 4 MiB object needs 8 MiB of
lease space while the original remains readable. After publication, 4 MiB is
used and zero staged; the reservation stays at 8 MiB until release or expiry.

## Handles and client use

From `src/ram/client.mjs`, call `createRamClient({coordinator, ca, keyId,
privateKey, jobId})` with an HTTPS origin, CA PEM **Buffer** and requester
Ed25519 private key. The helpers take flat arguments. For example, given this
`client`, an optional `workerId` and a nonempty `Buffer` named `input` up to 8 MiB:

```js
import { randomUUID } from 'node:crypto';
try {
  const lease = await client.reserve({ bytes: 8 * 1024 ** 2, ttlMs: 60000, workerId });
  try {
    const object = { ...lease, objectId: randomUUID() };
    const { generation } = await client.create({ ...object, generation: 0 }, input);
    const data = await client.get({ ...object, generation, offset: 0, length: input.length });
    if (!input.equals(data)) throw new Error('Readback mismatch');
    await client.delete({ ...object, generation });
  } finally { await client.release(lease); }
} finally { client.close(); }
```

- **Boot:** restarting B with the same worker credentials creates a new `bootId`.
  Old allocations cannot be recovered from the worker ID or database.
- **Lease:** `allocationId` is bound to principal, job, boot and live `leaseVersion`.
  TTL is 1–300 seconds. `renew({...lease, ttlMs})` must extend expiry within the
  original lifetime limit (default one hour). Use its incremented version on all
  subsequent operations. Local expiry or release drops the allocation's data.
- **Object:** `metadata` reports size and generation. `create` starts at generation
  0; `put` replaces and `patch` updates an in-bounds range without resizing.
  Each completed write publishes atomically and advances generation. One upload
  per object uses contiguous chunks, one `uploadId` and distinct `requestId`s.
  Idle staging expires after 30 seconds. `get` pins one generation across chunks
  and assembles a Buffer. Objects are 1 byte–64 MiB subject to quota. Each
  allocation allows `min(quotaBytes, 4096)` IDs, including pending creates and
  tombstones. `delete` frees bytes but retires the ID for the allocation's lifetime.

For CLI use, [TESTING.md](TESTING.md) covers key provisioning, `npm start` with
`GW_RAM_ENABLED=1` and `GW_RAM_REQUESTERS`, worker enrollment with
`--ram-only --ram --ram-mb 64 --ram-bin`, and `node scripts/ram-demo.mjs` over
verified HTTPS. The [protocol](PROTOCOL.md) specifies fields, errors and retries.

## Compute integration and evidence

M6 [checkpoints](CHECKPOINTS.md) use a dedicated lease on a separate provider
for explicitly bound `sha256_iter` work. Other object I/O remains explicit.

See [operations](OPERATIONS.md) for M7 benchmark and stress tooling and
[results](RESULTS.md) for measurements and unverified cases. AI integration
(M8) remains outside the [approved scope](PLAN.md).
