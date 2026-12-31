# Golden Web RAM v1 — M0–6 interface contract (to be verified)

Requester → HTTPS coordinator → worker-initiated HTTPS relay → private Rust process. SQLite stores control metadata only. Object bytes are volatile. Keep legacy scheduling, pricing and 85/15 settlement unchanged.

## Configuration

- Coordinator: `GW_RAM_ENABLED=1` enables routes (otherwise 404). `GW_RAM_REQUESTERS` is a JSON file path. Use existing `GW_TLS_CERT`/`GW_TLS_KEY` or `GW_TLS_SELF_SIGNED`. Fail startup on invalid enabled configuration.
- Coordinator quotas: `GW_RAM_MAX_REQUESTER_BYTES` per principal and `GW_RAM_MAX_JOB_BYTES` per `(principal,jobId)` are positive decimal safe integers, each defaulting to `Number.MAX_SAFE_INTEGER`. Count pending and active reservations across all workers. Reject a reserve that would exceed either limit with `CAPACITY` even when a worker has room.
- Worker: `--ram` / `GW_RAM_ENABLED=1`, `--ram-mb` / `GW_RAM_MB` (positive integer MiB), `--ram-bin` / `GW_RAM_BIN` (executable path), `--ram-min-free-mb` / `GW_RAM_MIN_FREE_MB` (default 512). CLI overrides environment.
- Provider mode: add `--ram-only` to `--ram` or `GW_RAM_ENABLED=1`. The worker pauses its compute slot before hello and runs the RAM relay without claiming compute tasks.
- Require verified HTTPS **from enrollment**, including registration, reconnect and relay. Use `--coordinator`, `--ca` / `GW_TLS_CA`; reject HTTP, redirects, insecure flags/environment and credentials from another origin.
- Requester file: `{"alice-key":{"principal":"alice","publicKey":"<Ed25519 SPKI PEM>","jobIds":["job_123"]}}`. Exact operator-authorized RAM namespaces, independent of legacy jobs and `x-gw-user`. Never accept caller-supplied principal.

## JS interfaces (`src/ram/`, named exports)

- `wire.mjs`: `MAX_HEADER=8192`, `MAX_CHUNK=262144`, `MAX_FRAME=270344`, `encodeFrame(header,bytes=Buffer.alloc(0))` → Buffer, `decodeFrame(buffer)` → `{header,bytes}`, `await readFrame(stream)` → exact raw HTTP body Buffer for verification before decoding.
- `coordinator.mjs`: `createRamCoordinator({db,cfg,env})` → `{handle(req,res),sweep(now),close()}`. Async handle returns boolean handled, before legacy JSON parsing. Own `ram_*` schema.
- `engine.mjs`: `await startRamEngine({bin,bootId,capacityBytes,minFreeBytes,maxPercent?,maxAllocations?,maxPressurePct?,maxLifetimeMs?})` → `{request(header,bytes),close()}`. Async request returns `{header,bytes}`.
- `relay.mjs`: `createRamRelay({coordinator,workerId,privateKey,ca,bin,capacityBytes,minFreeBytes})` → `{start(),stop(),status()}`. Start resolves after hello; independent loop until stopped.

## Framing and authentication

IPC and HTTPS: `u32be headerLength | u32be payloadLength | UTF-8 JSON object | raw bytes`. Header 2–8192 bytes, payload 0–262144. One frame per HTTP body (`application/octet-stream`), including errors. Sequential IPC frames on stdin/stdout; diagnostics only on stderr. Validate lengths before allocation; reject malformed UTF-8/JSON, truncation and trailing bytes. JS Buffer, Rust `Vec<u8>`; never base64 object data.

Unix milliseconds, nonnegative safe integers, IDs matching `^[A-Za-z0-9_-]{1,64}$`, UUIDs for generated IDs. Reject unknown command fields and unexpected payloads.

**POST only** under `/api/ram/v1`, no GET or query. Sign each request using Ed25519 over `network.mjs`'s `workerSignatureMessage('POST',path,ts,nonce,rawFrame)` (SHA-256 hex of the complete exact frame). Headers `x-gw-ts`, `x-gw-nonce`, `x-gw-sig` (base64 signature). Fresh UUID nonce, ±60000 ms skew, persist consumed nonces through expiry.

- `/request/:keyId`: verify mapped key, separate requester nonces, authorize `jobId` every call.
- `/worker/:workerId/{hello,poll,result,bye,checkpoint}`: mandatory `verifyWorkerRequest(...,60000)` against enrolled key; no token fallback.

HTTP 200 `{ok:true,result}`; errors `{ok:false,code,error}`. 400 `INVALID`, 401 `UNAUTHORIZED`, 403 `FORBIDDEN`, 404 `NOT_FOUND`, 409 `STALE`/`CONFLICT`, 413 `TOO_LARGE`, 503 `UNAVAILABLE`/`PRESSURE`/`CAPACITY`, 504 `TIMEOUT`. JS errors expose `.code,.status`.

## Requester commands

Flat header `{op,requestId,jobId,...}`. `L={allocationId,bootId,leaseVersion}`, `O=L+{objectId}`; `+` means flattened fields.

| op | Additional fields | result |
|---|---|---|
| reserve | `bytes,ttlMs,workerId?` | `L+{workerId,bytes,expiresAt}` |
| renew | `L,ttlMs` | Updated reservation, incremented leaseVersion |
| release | `L` | `{released:true}` |
| bindCheckpoint | `L,computeJobId` | `{bound:true,computeJobId}` |
| create, put, patch | `O,generation,uploadId,totalBytes,offset,chunkOffset,chunkSha256,uploadSha256` + raw chunk | Publication below |
| metadata | `O` | `{objectId,generation,sizeBytes,objectSha256}` |
| get | `O,generation,offset,length` | Metadata plus `offset,length,chunkSha256` and raw bytes |
| delete | `O,generation` | `{deleted:true}` |

`ttlMs` 1000–300000; reservation 1 byte through advertised capacity; objects 1–67108864 bytes subject to quota. Wire get length and write chunks 1–262144. Check ranges without truncation.

Create requires unused ID and generation 0. Put replaces an existing object. Patch replaces an in-bounds range without resizing. `offset=0` except patch. `totalBytes` is entire write length. Stage contiguous chunks starting at `chunkOffset=0`, immutable upload parameters, one upload per object. Intermediate `{published:false,uploadId,nextOffset}`. Exact completion with matching digests atomically publishes and increments generation, returning `{published:true,objectId,generation,sizeBytes,objectSha256}`. Readers see committed data only. Charge staging against quota; discard incomplete uploads after 30 seconds idle, release or expiry. No deleted ID reuse within allocation.

Each integrity field is SHA-256 of raw bytes, encoded as 64 lowercase hex characters. `chunkSha256` covers only the current write chunk or returned get slice. `uploadSha256` covers the entire incoming write (only replacement bytes for patch) and stays constant across chunks. `objectSha256` covers the entire committed object, including unchanged bytes after a patch. It must match `uploadSha256` for create and put.

## Compute checkpoints (M6)

`await client.bindCheckpoint({...lease,computeJobId,requestId?})` sends a signed `POST /api/ram/v1/request/:keyId` with `{op:'bindCheckpoint',jobId,requestId,allocationId,bootId,leaseVersion,computeJobId}` and no payload. The client supplies its configured RAM namespace (`jobId`) and generates `requestId` if omitted. Success returns `{bound:true,computeJobId}` with no payload.

Only the operator-provisioned principal in the authorized RAM namespace can bind a live allocation. A new binding requires an unused allocation of at least 256 bytes on a provider with fresh telemetry, no pressure and no outstanding command. The allocation is dedicated exclusively to that job. Replaying the same binding receipt does not reset progress.

The job requester must match the principal. Bind before the first attempt, while the job is queued and its only task is pending and unassigned. Eligible jobs use `sha256_iter` in category `compute` or `hash`, with one unit, one replica and 2–5,000,000 iterations.

Compute workers opt in with `--ram-checkpoints`. Both operations use signed `POST /api/ram/v1/worker/:workerId/checkpoint`. The signing worker must be online, distinct from the bound RAM provider and hold the active task lease for the specified positive `attempt`.

| Request header | Request payload | Result and response payload |
|---|---|---|
| `{op:'checkpointSave',taskId,attempt,progress}` | Exactly 32 raw bytes | `{saved:true,progress}` with no payload |
| `{op:'checkpointLoad',taskId,attempt}` | None | `{loaded:true,progress}` with exactly 32 raw bytes, or `{loaded:false}` with no payload |

Each save must advance `progress` beyond the last confirmed value and satisfy `0 < progress < iterations`. The coordinator wraps the 32-byte state in a 65-byte object (version byte, 32-byte scope hash, state). SQLite stores metadata and the envelope digest, never the resumable state.

A load can restore only a checkpoint from an earlier attempt. The coordinator verifies the bound lease, object generation, digest and scope before returning state. Checkpoints are volatile. If a checkpoint is missing, invalid or unavailable, the worker recomputes from the start.

## Engine and relay

`ram/Cargo.toml`, binary `gw-ram-engine[.exe]`, private child without listener. Args `--boot-id UUID --capacity-bytes N --min-free-bytes N`; optional `--max-percent`, `--max-allocations`, `--max-pressure-pct`, `--max-lifetime-ms` each take an integer.

Local IPC `{op:"stats",bootId,commandId}` samples telemetry. Otherwise the IPC header is the poll command: requester fields plus `{commandId,principal,bootId}`. On reserve, `workerId` is optional for the requester; the coordinator always dispatches `{workerId,allocationId,leaseVersion:1,expiresAt}` for the selected worker. Renew adds `{newExpiresAt}`.

- hello `{bootId,telemetry}` → `{ok:true,result:{accepted:true}}`. Fresh engine boot retires previous boot and allocations; reject retired boots.
- poll `{bootId,telemetry}` → `{ok:true,result:{command}}` plus optional raw payload; `command:null` after 10 seconds idle.
- result request **and IPC reply** `{bootId,commandId,ok,result?,code?,error?,telemetry}` plus optional get bytes. HTTP acknowledgement `{ok:true,result:{accepted:true}}`.
- bye: on shutdown after hello, send signed `POST /api/ram/v1/worker/:workerId/bye` with `{bootId}` → `{ok:true,result:{accepted:true}}`. Retire only the matching boot and its allocations.

Telemetry `{capacityBytes,reservedBytes,usedBytes,stagedBytes,pressure,totalBytes,availableBytes,hostUsedBytes,contributableBytes,swapUsedBytes,platform,arch,sampledAt,pressurePct}`; swap nullable, extra fields allowed. Refresh after every mutation including writes and releases.

Signed hello, poll and result reports carry these additional `telemetry` fields. Raw Rust IPC does not require them:

- `reportSeq` (required): a positive safe integer added by the relay, strictly increasing across reports within a boot.
- `hostHeadroomBytes` (optional, M5): host memory headroom in bytes.
- `runnerBytes`: the worker's memory budget for the compute runner, zero in RAM-only mode.
- `maxRamBytes`: the local owner's total cap on the combined working sets and shared RAM.

`runnerBytes` and `maxRamBytes` are worker policy limits, distinct from physical memory measurements such as `totalBytes` and `availableBytes`. Mixed compute requires positive `runnerBytes` and a valid owner policy for `maxRamBytes`.

Order reports by sequence, allowing equal `sampledAt` timestamps. Require receipt freshness separately: no placement 25 seconds after the last accepted report.

Under pressure or probe failure, `contributableBytes` is zero. Live reservations may remain even if `capacityBytes` falls to zero. Block new reservations and writes; allow cleanup, including delete and release. Exhausted lease slots independently force a zero offer even with free memory. Fail closed on engine death, invalid frames or uncertain state.

One outstanding command per worker, 15-second deadline. Fence principal/job, boot, live lease/version and generation at coordinator and engine. Expire locally even disconnected. Deduplicate mutations by `(principal,jobId,requestId)` and exact request digest; identical retries return recorded outcomes, differing reuse conflicts. Redelivery preserves `commandId`; engine deduplicates. Acknowledge mutations only after matching success.

## Client and QA

`client.mjs`: `createRamClient({coordinator,ca,keyId,privateKey,jobId})`. Async `call(header,bytes?)` → `{result,bytes}`, generating missing requestId. For writes it fills missing `chunkSha256` and, for single-chunk writes, `uploadSha256`. Raw multi-chunk callers supply `uploadSha256` on every chunk. Explicit digests and request IDs are preserved.

Async `reserve(args),renew(args),release(args),metadata(args),delete(args),create(args,bytes),put(args,bytes),patch(args,bytes),get(args)` accept flattened allocation fields and strip extras. Write helpers hash the upload once and auto-chunk with one uploadId and distinct requestIds. `get` takes `O,generation,offset,length`, checks bounds before assembly (maximum 67108864 bytes), pins generation, size and object digest, verifies each range and chunk digest, and checks whole reads against `objectSha256` before returning a Buffer. Other helpers return the final result. Inconsistent replies fail with `UNAVAILABLE` (503).

`tests/fixtures/ram-tls.mjs`: synchronous `createRamTls(dir)` → `{certPath,keyPath,caPath}`, temporary localhost/IP SAN certificate. Use `ca=readFileSync(caPath)` with verified TLS.
