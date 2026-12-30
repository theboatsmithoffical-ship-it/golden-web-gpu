# RAM v1: loopback and two-host acceptance

Run in order: **A starts the coordinator, B opts in, A runs the requester**.
For loopback, use three terminals on one machine. For remote acceptance, A and B
must be distinct physical machines; run the only provider on B. A loopback pass
does not establish two-host operation. These are instructions and expected
outcomes, not recorded test results.

Obtain the provider owner's explicit consent for the cap, duration and stop test.
The owner can press Ctrl+C at any time. Use disposable, non-sensitive bytes:
the requester, coordinator and worker can see plaintext. Expiry, stop or process
loss can destroy all objects. No swap, shared pointers or durable storage.

## 1. Prepare the lab

Use the same integrated M4 revision on both hosts. Examples use Bash from the
repo root, Node 24 with `node:sqlite`, npm, stable Rust/Cargo, OpenSSL and curl.
Synchronize clocks (signed requests allow 60 seconds of skew). Record the host
roles, OS, CPU, RAM, network, revision, versions and exact commands.

```bash
git rev-parse HEAD
node --version
cargo --version
rustc --version
cargo build --manifest-path ram/Cargo.toml --locked
```

Build on B and on any machine running integration tests. `npm run ram:build`
is a shortcut for the locked Cargo build above. The default debug binary is
`ram/target/debug/gw-ram-engine` (`gw-ram-engine.exe` on Windows). Use its actual
absolute path if the Cargo target directory differs.

In a clean environment, `npm run ram:test` runs the build, Rust tests and nested
RAM integration tests in order, stopping on failure. The first two commands
below run those tests individually after a build. Run `npm test` and the secret
scan separately. Record exits, counts, failures and skips.

```bash
cargo test --manifest-path ram/Cargo.toml --locked
node --test tests/ram/*.test.mjs
npm test
npm run secret-scan
```

Use fresh, unprivileged shells without inherited `GW_*` settings. Never use
HTTP, redirects, `--insecure`, `GW_TLS_INSECURE` or disabled Node TLS verification.
In **each** terminal set `umask 077` and choose one block below. Create the new
`LAB` directory **once per machine** with `mkdir -m 700 "$LAB"`. Keep it outside
the checkout. On Windows use an owner-only parent ACL; Unix modes alone do not
restrict inherited Windows permissions.

```bash
# Single machine
LAB="$HOME/gw-ram-loop-01"
TOPOLOGY=loopback
ORIGIN=https://127.0.0.1:3443
CA="$LAB/tls/cert.pem"
```

```bash
# Two machines: substitute A's real DNS name on both
LAB="$HOME/gw-ram-remote-01"
TOPOLOGY=remote
ORIGIN=https://ram-a.lab.example:3443
CA="$LAB/ca.pem"
```

## 2. A: provision one dev requester

```bash
node scripts/ram-provision.mjs --out "$LAB/requester" \
  --namespace demo_job --principal demo_user --key-id demo_key
```

Expect only `{"keyId":"demo_key","principal":"demo_user","jobId":"demo_job"}`.
Omitted IDs default to fresh UUIDs. The directory must not exist; a second run
against it must fail without changing either file. `requester.pem` is the
requester's private Ed25519 PKCS#8 key. `requesters.json` grants the matching
SPKI public key exactly one RAM job namespace. Give the coordinator only this
operator-controlled mapping, never the requester key. With separate accounts,
install a read-only copy of the mapping for the coordinator and adjust its path.
Use distinct principals per requester. Neither a legacy compute job nor
`x-gw-user` grants RAM access. Keep all private keys and worker credentials out
of version control, terminal output and evidence bundles.

## 3. A: start one HTTPS coordinator

**Loopback only:** with `openssl` on PATH, generate a one-day self-signed
certificate in the fresh lab. Both clients will trust that exact certificate.

```bash
HOST=127.0.0.1 PORT=3443 GW_DB_PATH="$LAB/coordinator.db" \
GW_RAM_ENABLED=1 GW_RAM_REQUESTERS="$LAB/requester/requesters.json" \
GW_TLS_SELF_SIGNED=1 GW_TLS_DIR="$LAB/tls" GW_TLS_DAYS=1 npm start
```

**Two hosts:** have the private lab CA issue A a server-auth certificate with
the actual URL host as a **DNS SAN**, or an **IP SAN** if using a literal IP.
Ensure both hosts resolve that name to A. On A install the leaf followed by
intermediates in `server-chain.pem` and its matching private `server-key.pem`
under `LAB`. Distribute only the public CA certificate as `ca.pem` to both
clients over a trusted channel; compare `openssl x509 -in "$CA" -noout
-fingerprint -sha256` with the CA operator's fingerprint. Keep the CA signing
key offline. Bind to A's actual private interface (replace the example IP) and
allow inbound TCP 3443 only from A and B. Leave `GW_TLS_SELF_SIGNED` unset.

```bash
HOST=10.23.0.10 PORT=3443 GW_DB_PATH="$LAB/coordinator.db" \
GW_RAM_ENABLED=1 GW_RAM_REQUESTERS="$LAB/requester/requesters.json" \
GW_TLS_CERT="$LAB/server-chain.pem" GW_TLS_KEY="$LAB/server-key.pem" npm start
```

Before enrollment run this from **both client terminals**. Require HTTP 200 and
`ok: true` at the configured origin. Correct trust, name, clock or routing errors
before proceeding. Health alone does not establish RAM availability.

```bash
curl --fail --show-error --silent --cacert "$CA" -w '\nHTTP %{http_code}\n' "$ORIGIN/api/health"
```

## 4. B: opt in and register once

Use a fresh worker credential path. The worker initiates outbound HTTPS even for
registration. Its private Rust child needs no inbound port. Do not copy A's keys
or run the engine as a network service.

```bash
BIN="$PWD/ram/target/debug/gw-ram-engine"  # append .exe on Windows
node src/worker.mjs --ram-only --ram --ram-mb 64 --ram-bin "$BIN" \
  --coordinator "$ORIGIN" --ca "$CA" --creds "$LAB/worker.json" --register
```

Require explicit `--ram` and a positive `--ram-mb` cap; `--ram-only` excludes
compute tasks. The 64 MiB cap is a ceiling, not a guaranteed offer. Keep host
headroom (default `--ram-min-free-mb 512`). If pressured or unavailable, wait
for a fresh healthy report instead of lowering safeguards. Wait for provider
readiness and relay only the public worker ID to A. On restart **omit
`--register`** and keep the same origin, CA, credentials and opt-in flags.

## 5. A: verify the pinned round trip

In the requester terminal substitute B's ID. Pinning is optional for general use
but required for this evidence. The CA and private key variables are PEM **paths**.

```bash
export GW_COORDINATOR="$ORIGIN" GW_TLS_CA="$CA"
export GW_RAM_KEY_ID=demo_key GW_RAM_PRIVATE_KEY="$LAB/requester/requester.pem"
export GW_RAM_JOB_ID=demo_job GW_RAM_WORKER_ID='replace-with-B-worker-id'
```

As the **coordinator operator**, take a read-only snapshot before and after each
run. This isolated database should have only B. Record fresh samples; a missing
row or an old sample is not proof of cleanup.

```bash
node --input-type=module - "$LAB/coordinator.db" <<'JS'
import { DatabaseSync } from 'node:sqlite';
const db = new DatabaseSync(process.argv[2], { readOnly: true });
for (const { worker_id, telemetry } of db.prepare('SELECT worker_id, telemetry FROM ram_providers').all()) {
  const { sampledAt, capacityBytes, contributableBytes, reservedBytes, usedBytes, stagedBytes, pressure } = JSON.parse(telemetry);
  console.log({ worker_id, sampledAt, capacityBytes, contributableBytes, reservedBytes, usedBytes, stagedBytes, pressure });
}
db.close();
JS
```

In the **requester** terminal, the first command must exit nonzero (`FORBIDDEN`)
without consuming capacity. The second must exit zero.

```bash
GW_RAM_JOB_ID=ungranted node scripts/ram-demo.mjs
GW_RAM_DEMO_BYTES=614400 node scripts/ram-demo.mjs
```

The demo requests twice the payload (1,228,800 bytes), creates 600 KiB in
256 + 256 + 88 KiB chunks, verifies a read, patches 32 bytes across the first
boundary, verifies the new read and metadata generation, deletes and releases.
Require B's `workerId`, `bytes: 614400`, `verified: true`, `timingsMs` including
delete and release, and these SHA-256 values for that input:

```text
initialSha256  956b26305d0d73e18ae0f2c3e41516b0dc5eefcb699183e4c54cbf118664ba39
patchedSha256  34bd2284a61ee86dce8a1628f633276a81b6e61e01f3b64935885f8b44f037fb
```

Require `reservedBytes`, `usedBytes` and `stagedBytes` to return to zero on the
idle provider. A snapshot can miss intermediate staging. The demo alone does
not test renewals, stale writes, exact retries, expiry or process loss; record
separate test evidence for these [plan gates](PLAN.md) or mark them unverified.

## 6. Measure, then exercise owner stop

```bash
node scripts/ram-benchmark.mjs --topology "$TOPOLOGY" --warmups 3 --runs 30 --sizes 65536,1048576,8388608
```

Save the methodology line and a JSON result per size. Require only B in
`workerIds`, 30 `verifiedRuns` per size, zero exit and cleanup. Record local
buffer-copy and sequential HTTPS median/p95 latency, useful MiB/s for create/get,
requester CPU/RSS snapshots and any failures. `--topology` is an operator label;
keep the two hosts' independent logs and times. Do not infer peak RSS or remote
operation from the label or a local copy measurement.

For a separate loss check, keep A running. Run the following on A. After the
creation message, sample the counters (8 MiB reserved, 600 KiB used, zero staged),
then have B press Ctrl+C and confirm the worker and child exit before the read.

```bash
node --input-type=module <<'JS'
import { randomUUID } from 'node:crypto';
import { setTimeout as wait } from 'node:timers/promises';
import { withRamClient, reportError } from './scripts/ram-client-config.mjs';
await withRamClient(async client => {
  const lease = await client.reserve({ workerId: process.env.GW_RAM_WORKER_ID, bytes: 8388608, ttlMs: 120000 });
  try {
    const object = { ...lease, objectId: randomUUID() };
    const { generation } = await client.create({ ...object, generation: 0 }, Buffer.alloc(614400, 1));
    console.log('Created on', lease.workerId, 'Take snapshot and stop B within 45 seconds.');
    await wait(45000);
    await client.get({ ...object, generation, offset: 0, length: 1 });
    console.error('FAIL: object still readable');
    process.exitCode = 1;
  } finally {
    await client.release(lease).catch(e => console.log('Release after stop:', e.code));
  }
}).catch(reportError);
JS
```

Expect a failed read after the confirmed stop (e.g. `STALE`, `NOT_FOUND` or
`UNAVAILABLE`), never bytes. Record the error and timing. A timeout alone is
inconclusive. With renewed consent, restart B without `--register`, confirm the
same worker ID and fresh zero counters, and rerun the pinned demo on a new lease.
Stop B, then stop A. Remove the lab-only credentials, test database and temporary
network rule after collecting sanitized evidence. Leave RAM disabled outside
the test by removing the opt-in settings.
