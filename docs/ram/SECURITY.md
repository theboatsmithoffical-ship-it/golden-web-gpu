# Golden Web RAM security (M0–4)

**Use RAM only for replaceable, non-sensitive objects on trusted infrastructure.**
Both the coordinator and the provider must opt in. Keep RAM disabled if you cannot
control enrollment, trust every eligible host or tolerate losing an allocation.

## Who can see the data

The requester connects to the coordinator over HTTPS. The worker initiates a
separate HTTPS connection to poll for commands and return results. The coordinator
relays **both control messages and object bytes**. It sees identities, job and
allocation metadata, telemetry, writes and read responses. The worker relay,
engine and provider's host operator can also inspect the bytes they handle.
TLS protects each connection; it provides no end-to-end secrecy from these parties.

The engine depends on the coordinator to supply the authenticated principal and
on the worker to deliver commands faithfully. A signature identifies a key holder;
it does not attest the host, its reported capacity, or the correctness of returned
data. Keep a trusted source or expected digest outside RAM and check readback
before using it. Treat object contents as untrusted data, never as executable code,
paths, host pointers or instructions to access another process's memory.

## Deployment requirements

- **Coordinator operator:** Enable `GW_RAM_ENABLED=1` only with verified HTTPS and
  a protected `GW_RAM_REQUESTERS` file. Provision a dedicated Ed25519 key pair per
  requester. Keep the private key with the requester. Map each key ID to its SPKI
  public PEM, `principal` and exact `jobIds`. For example, granting `alice-key`
  access as `alice` to `job_123` authorizes that virtual RAM namespace only. It
  neither requires nor proves ownership of a legacy job. The development header
  `x-gw-user` and a caller-supplied principal confer no RAM authority.
- **Provider operator:** Restrict registration and participation to approved
  workers, for example on a private network with controlled access. Registration
  issues the worker signing key; successful registration alone does not establish
  operator approval. Use verified HTTPS from first enrollment through reconnect
  and relay. Distribute the trusted CA independently, check the coordinator hostname
  and keep credentials bound to that origin. The provider owner chooses whether to
  enable `--ram`, the capacity and the minimum free-memory reserve.
- **Minimum permissions:** Use unprivileged service accounts. Restrict private keys
  and worker credentials to their owners; restrict writes to the grant file, CA
  bundle and engine binary to administrators. Protect SQLite and its backups as
  control metadata. Keep object payloads out of SQLite, logs and diagnostics.
  Allow the relay outbound access to the approved coordinator; the engine needs
  only local pipes for commands. Enforce network and resource limits at the OS
  boundary where required.

## Checks in the components

- `transport.mjs` requires an HTTPS origin and explicit PEM CA, enables certificate
  verification with TLS 1.2 or newer, and rejects redirects and insecure mode.
  `authorization.mjs` requires an encrypted socket and an exact POST path. It
  checks the configured job grant on every requester call and the enrolled worker
  key for `hello`, `poll`, `result` and `bye`. There is no bearer-token fallback.
- Ed25519 signs the method, exact path, `x-gw-ts`, `x-gw-nonce` and SHA-256 hex
  digest of the **entire raw frame**, including lengths, header and payload.
  `x-gw-sig` carries the base64 signature. Keep clocks synchronized: the accepted
  skew is ±60,000 ms. SQLite tracks consumed UUID nonces separately by requester
  key and worker ID through the end of the signed time window. Preserve this state
  across restarts. Sign each retry with a fresh nonce; replay prevention alone
  does not establish whether an earlier mutation completed.
- `leases.rs` checks the allocation's principal, job, current lease version and
  expiry before granting access. `objects.rs` bounds byte ranges within objects,
  checks generations and charges staged and committed bytes against quota. A
  partial upload is not a published object. IDs and offsets are scoped names and
  positions within an allocation, never addresses in host RAM.
- `engine.mjs` launches an absolute executable path without a shell, with a minimal
  environment and private stdio. It checks reply lengths, boot and command IDs.
  A child process and `GW_NO_NETWORK` **do not provide OS-level isolation**.
  Object quotas do not cap total process memory.

## Loss, withdrawal and rotation

Objects are volatile. Release, expiry or engine loss can make them unavailable.
The OS may page memory to disk or include it in crash dumps. Dropping an object
does not guarantee secure erasure. On pressure, timeout, stale state or failed
verification, fail closed. Reconcile uncertain writes before retrying. If policy
permits, recompute locally from a trusted source; never silently downgrade TLS or
authentication, spill to disk or redirect data to an unapproved provider.

To pause contributions, stop the RAM worker and confirm the engine has exited.
A signed `bye` can signal voluntary withdrawal; do not depend on its delivery.
Restart only with approved limits and credentials, treating old allocations as
lost. To rotate requester access, stop the coordinator, replace or remove the
grant and restart: the file is read at initialization. For worker key rotation,
stop the worker, withdraw the old identity from service and re-enroll over verified
HTTPS before restarting. Rotating a bearer token does not revoke a signing key.

**Verification scope:** These component checks describe source behavior. The
authorization suite uses request objects and in-memory SQLite. It does not verify
live enrollment, the full relay, host permissions or shutdown. Confirm those
deployment requirements separately against the integrated build.
