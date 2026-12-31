//! One boot, one worker, one owner of all live leases and object data.

use std::collections::VecDeque;
use std::time::{Duration, Instant};
use std::{fmt, io};

use gw_ram_engine::discovery::{Policy, Telemetry};
use serde::de::{self, Deserialize, MapAccess, Visitor};
use serde_json::{json, Map, Value};
use sha2::{Digest, Sha256};

use crate::frame::Frame;
use crate::leases::{Identity, Leases};
use crate::objects::{Checksum, ObjectStore, Publication, Write};

pub(crate) const MAX_SAFE: u64 = (1 << 53) - 1;
const MAX_RECEIPTS: usize = 512;
const REPLAY_MS: u64 = 30_000;
const SAMPLE_INTERVAL: Duration = Duration::from_secs(1);
const RECOVERY_WINDOW: Duration = Duration::from_secs(5);

type Checked<T> = Result<T, &'static str>;
type Reply = Checked<(Value, Vec<u8>)>;

// Consume required fields and insist on an empty map before every operation.
// A normal JSON map would silently pick the last of two duplicate keys.
struct Fields(Map<String, Value>);

impl<'de> Deserialize<'de> for Fields {
    fn deserialize<D: de::Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        struct Unique;
        impl<'de> Visitor<'de> for Unique {
            type Value = Fields;

            fn expecting(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
                f.write_str("a command object")
            }

            fn visit_map<A: MapAccess<'de>>(self, mut input: A) -> Result<Fields, A::Error> {
                let mut fields = Map::new();
                while let Some((key, value)) = input.next_entry()? {
                    if fields.insert(key, value).is_some() {
                        return Err(de::Error::custom("duplicate field"));
                    }
                }
                Ok(Fields(fields))
            }
        }
        deserializer.deserialize_map(Unique)
    }
}

impl Fields {
    fn id(&mut self, key: &str) -> Checked<String> {
        let Some(Value::String(id)) = self.0.remove(key) else {
            return Err("INVALID");
        };
        if !(1..=64).contains(&id.len())
            || !id
                .bytes()
                .all(|c| c.is_ascii_alphanumeric() || matches!(c, b'_' | b'-'))
        {
            return Err("INVALID");
        }
        Ok(id)
    }

    fn number(&mut self, key: &str) -> Checked<u64> {
        self.0
            .remove(key)
            .and_then(|value| value.as_u64())
            .filter(|&n| n <= MAX_SAFE)
            .ok_or("INVALID")
    }

    fn checksum(&mut self, key: &str) -> Option<Checksum> {
        fn nibble(c: u8) -> Option<u8> {
            match c {
                b'0'..=b'9' => Some(c - b'0'),
                b'a'..=b'f' => Some(c - b'a' + 10),
                _ => None,
            }
        }

        let Value::String(hex) = self.0.remove(key)? else {
            return None;
        };
        let mut hash = Checksum::default();
        if hex.len() != hash.len() * 2 {
            return None;
        }
        let (pairs, _) = hex.as_bytes().as_chunks::<2>();
        for (byte, &[high, low]) in hash.iter_mut().zip(pairs) {
            *byte = (nibble(high)? << 4) | nibble(low)?;
        }
        Some(hash)
    }

    fn deadline(&mut self, key: &str) -> Checked<u64> {
        if !(1000..=300_000).contains(&self.number("ttlMs")?) {
            return Err("INVALID");
        }
        // The coordinator's absolute deadline includes time spent in the relay.
        // Leases checks the remaining TTL and local lifetime, never rebasing it.
        self.number(key)
    }

    fn finish(self) -> Checked<()> {
        if !self.0.is_empty() {
            return Err("INVALID");
        }
        Ok(())
    }
}

struct Receipt {
    command_id: String,
    digest: [u8; 32],
    time_ms: u64,
    // Never cache object bytes. Reads must pass all live fences again.
    mutation: Option<Checked<Value>>,
}

#[derive(Default)]
struct PressureGate {
    last_sample: Option<Instant>,
    blocked: bool,
    healthy_since: Option<Instant>,
}

impl PressureGate {
    fn due(&self, now: Instant) -> bool {
        self.last_sample
            .is_none_or(|last| now.saturating_duration_since(last) >= SAMPLE_INTERVAL)
    }

    // The first unsafe or unknown observation closes admission. Only a sequence
    // of healthy observations spanning real elapsed time can reopen it. Never
    // count a long sampling gap (e.g. after suspension) as evidence of recovery.
    fn observe(&mut self, now: Instant, unsafe_now: bool) -> bool {
        if unsafe_now {
            self.blocked = true;
            self.healthy_since = None;
        } else if self.blocked {
            if self
                .last_sample
                .is_some_and(|last| now.saturating_duration_since(last) > 2 * SAMPLE_INTERVAL)
            {
                self.healthy_since = None;
            }
            let since = *self.healthy_since.get_or_insert(now);
            self.blocked = now.saturating_duration_since(since) < RECOVERY_WINDOW;
        }
        self.last_sample = Some(now);
        self.blocked
    }
}

pub(crate) struct Engine {
    boot_id: String,
    worker_id: Option<String>,
    policy: Policy,
    sample: fn(&Policy, u64, u64, u64) -> Telemetry,
    pressure: PressureGate,
    leases: Leases<ObjectStore>,
    recent: VecDeque<Receipt>,
}

impl Engine {
    pub fn new(
        boot_id: String,
        policy: Policy,
        max_allocations: u64,
        max_lifetime_ms: u64,
    ) -> Self {
        Self {
            boot_id,
            worker_id: None,
            policy,
            sample: Policy::report,
            pressure: PressureGate::default(),
            leases: Leases::new(max_allocations, max_lifetime_ms),
            recent: VecDeque::new(),
        }
    }

    // The IPC owner calls this on its 250 ms timeout as well as before each
    // command, even while the pipe thread is blocked on a reader or writer.
    pub fn expire(&mut self, now_ms: u64) {
        self.leases.expire(now_ms);
        for store in self.leases.values_mut() {
            store.expire(now_ms);
        }
        while self
            .recent
            .front()
            .is_some_and(|r| now_ms.saturating_sub(r.time_ms) >= REPLAY_MS)
        {
            self.recent.pop_front();
        }
        if self.pressure.due(Instant::now()) {
            self.telemetry();
        }
    }

    fn telemetry(&mut self) -> Telemetry {
        let mut used = 0;
        let mut staged = 0;
        for store in self.leases.values_mut() {
            used += store.used();
            staged += store.staged();
        }
        let mut report = (self.sample)(&self.policy, self.leases.reserved(), used, staged);
        if self.pressure.observe(Instant::now(), report.pressure) {
            report.pressure = true;
            report.contributable_bytes = 0;
        }
        self.limit_offer(report)
    }

    fn limit_offer(&self, mut report: Telemetry) -> Telemetry {
        // A full lease table stops new reservations. Only real host pressure
        // should stop writes against bytes already reserved by a live lease.
        if !self.leases.can_reserve() {
            report.contributable_bytes = 0;
        }
        report
    }

    fn admission(&mut self) -> Checked<u64> {
        let report = self.telemetry();
        if report.pressure {
            return Err("PRESSURE");
        }
        Ok(report.contributable_bytes)
    }

    pub fn handle(&mut self, frame: Frame, now_ms: u64) -> io::Result<Frame> {
        // Malformed JSON or an uncorrelatable request is a fatal IPC error.
        let mut fields: Fields =
            serde_json::from_str(&frame.header).map_err(|_| io::ErrorKind::InvalidData)?;
        let command_id = fields
            .id("commandId")
            .map_err(|_| io::ErrorKind::InvalidData)?;
        self.expire(now_ms);
        let outcome = self.dispatch(&command_id, fields, &frame, now_ms);
        let mut header = json!({
            "bootId": self.boot_id, "commandId": command_id, "ok": outcome.is_ok(),
            "telemetry": self.telemetry()
        });
        let bytes = match outcome {
            Ok((result, bytes)) => {
                header["result"] = result;
                bytes
            }
            Err(code) => {
                header["code"] = code.into();
                header["error"] = code.into();
                Vec::new()
            }
        };
        Ok(Frame {
            header: header.to_string(),
            bytes,
        })
    }

    fn dispatch(
        &mut self,
        command_id: &str,
        mut fields: Fields,
        frame: &Frame,
        now_ms: u64,
    ) -> Reply {
        if fields.id("bootId")? != self.boot_id {
            return Err("STALE");
        }
        let op = fields.id("op")?;
        let digest: [u8; 32] = Sha256::new()
            .chain_update((frame.header.len() as u32).to_be_bytes())
            .chain_update((frame.bytes.len() as u32).to_be_bytes())
            .chain_update(frame.header.as_bytes())
            .chain_update(&frame.bytes)
            .finalize()
            .into();
        if let Some(receipt) = self.recent.iter().find(|r| r.command_id == command_id) {
            if receipt.digest != digest {
                return Err("CONFLICT");
            }
            if let Some(ack) = &receipt.mutation {
                let result = ack.as_ref().map_err(|&code| code)?;
                if op != "release" {
                    // A renewal ACK belongs to the new version. Recover it only
                    // while that version is live, even if the lease still exists.
                    let version = result.get("leaseVersion").and_then(Value::as_u64);
                    let id = Identity {
                        allocation_id: &fields.id("allocationId")?,
                        principal: &fields.id("principal")?,
                        job_id: &fields.id("jobId")?,
                        lease_version: version.unwrap_or(fields.number("leaseVersion")?),
                    };
                    self.leases.get_mut(id, now_ms)?;
                }
                return Ok((result.clone(), Vec::new()));
            }
            return self.apply(&op, fields, &frame.bytes, now_ms);
        }

        let outcome = self.apply(&op, fields, &frame.bytes, now_ms);
        let mutation = match op.as_str() {
            "stats" | "metadata" | "get" => None,
            _ => Some(
                outcome
                    .as_ref()
                    .map(|(result, _)| result.clone())
                    .map_err(|&code| code),
            ),
        };
        if self.recent.len() == MAX_RECEIPTS {
            self.recent.pop_front();
        }
        self.recent.push_back(Receipt {
            command_id: command_id.into(),
            digest,
            time_ms: now_ms,
            mutation,
        });
        outcome
    }

    fn apply(&mut self, op: &str, mut fields: Fields, chunk: &[u8], now_ms: u64) -> Reply {
        let writing = matches!(op, "create" | "put" | "patch");
        if writing == chunk.is_empty() {
            return Err("INVALID");
        }
        if op == "stats" {
            fields.finish()?;
            return Ok((json!({}), Vec::new()));
        }
        fields.id("requestId")?;
        let id = Identity {
            allocation_id: &fields.id("allocationId")?,
            principal: &fields.id("principal")?,
            job_id: &fields.id("jobId")?,
            lease_version: fields.number("leaseVersion")?,
        };
        if id.lease_version == 0 {
            return Err("INVALID");
        }
        let result = match op {
            "reserve" => {
                let worker = fields.id("workerId")?;
                let bytes = fields.number("bytes")?;
                let expires = fields.deadline("expiresAt")?;
                fields.finish()?;
                if self
                    .worker_id
                    .as_ref()
                    .is_some_and(|bound| bound != &worker)
                {
                    return Err("FORBIDDEN");
                }
                let offer = self.admission()?;
                self.leases.reserve(id, bytes, expires, now_ms, offer)?;
                self.worker_id = Some(worker);
                self.reservation(id, bytes)?
            }
            "renew" => {
                let expires = fields.deadline("newExpiresAt")?;
                fields.finish()?;
                let bytes = self.leases.get_mut(id, now_ms)?.1;
                // Drain on existing deadlines (at most one 300 s TTL) without
                // disrupting reads, deletes, release or local expiry.
                self.admission()?;
                let lease_version = self.leases.renew(id, expires, now_ms)?;
                self.reservation(
                    Identity {
                        lease_version,
                        ..id
                    },
                    bytes,
                )?
            }
            "release" => {
                fields.finish()?;
                self.leases.release(id, now_ms)?;
                json!({"released":true})
            }
            "metadata" | "get" | "delete" => {
                let object_id = fields.id("objectId")?;
                let (store, _) = self.leases.get_mut(id, now_ms)?;
                return object_command(store, &object_id, op, fields);
            }
            "create" | "put" | "patch" => {
                let req = Write {
                    op,
                    object_id: &fields.id("objectId")?,
                    generation: fields.number("generation")?,
                    upload_id: &fields.id("uploadId")?,
                    total_bytes: fields.number("totalBytes")?,
                    offset: fields.number("offset")?,
                    chunk_offset: fields.number("chunkOffset")?,
                    chunk_sha256: fields.checksum("chunkSha256"),
                    upload_sha256: fields.checksum("uploadSha256"),
                };
                fields.finish()?;
                // A malformed continuation still needs to reach the bound store
                // so it can discard an invalid final chunk's staging.
                if req.chunk_offset == 0
                    && (req.chunk_sha256.is_none() || req.upload_sha256.is_none())
                {
                    return Err("INVALID");
                }
                self.admission()?;
                let (store, quota) = self.leases.get_mut(id, now_ms)?;
                write_command(store, req, chunk, quota, now_ms)?
            }
            _ => return Err("INVALID"),
        };
        Ok((result, Vec::new()))
    }

    fn reservation(&self, id: Identity<'_>, bytes: u64) -> Checked<Value> {
        let expires = self.leases.expires_at(id.allocation_id).ok_or("STALE")?;
        Ok(json!({
            "allocationId":id.allocation_id, "bootId":self.boot_id, "leaseVersion":id.lease_version,
            "workerId":self.worker_id, "bytes":bytes, "expiresAt":expires
        }))
    }
}

fn write_command(
    store: &mut ObjectStore,
    req: Write<'_>,
    chunk: &[u8],
    quota: u64,
    now_ms: u64,
) -> Checked<Value> {
    Ok(match store.write(req, chunk, quota, now_ms)? {
        Publication::Pending { next_offset } => json!({
            "published":false, "uploadId":req.upload_id, "nextOffset":next_offset
        }),
        Publication::Published {
            generation,
            size_bytes,
        } => json!({
            "published":true, "objectId":req.object_id, "generation":generation,
            "sizeBytes":size_bytes, "objectSha256":format!("{:x}", store.object_sha256(req.object_id)?)
        }),
    })
}

fn object_command(store: &mut ObjectStore, object_id: &str, op: &str, mut fields: Fields) -> Reply {
    if op == "delete" {
        let generation = fields.number("generation")?;
        fields.finish()?;
        store.delete(object_id, generation)?;
        return Ok((json!({"deleted":true}), Vec::new()));
    }
    let (generation, size_bytes) = store.metadata(object_id)?;
    let mut result = json!({
        "objectId":object_id, "generation":generation, "sizeBytes":size_bytes,
        "objectSha256":format!("{:x}", store.object_sha256(object_id)?)
    });
    if op == "metadata" {
        fields.finish()?;
        return Ok((result, Vec::new()));
    }
    let expected = fields.number("generation")?;
    let offset = fields.number("offset")?;
    let length = fields.number("length")?;
    fields.finish()?;
    let bytes = store.read(object_id, expected, offset, length)?;
    result["offset"] = offset.into();
    result["length"] = length.into();
    result["chunkSha256"] = format!("{:x}", Sha256::digest(&bytes)).into();
    Ok((result, bytes))
}

#[cfg(test)]
mod tests {
    use super::*;

    const ID: Identity<'static> = Identity {
        principal: "alice",
        job_id: "job",
        allocation_id: "alloc",
        lease_version: 1,
    };

    // Inject a fixed pool so pressure transitions never depend on real host load.
    fn healthy(_: &Policy, reserved: u64, used: u64, staged: u64) -> Telemetry {
        let backed = used + staged;
        let available = 1024 - backed;
        Telemetry {
            capacity_bytes: 256,
            reserved_bytes: reserved,
            used_bytes: used,
            staged_bytes: staged,
            host_headroom_bytes: available - (reserved - backed),
            contributable_bytes: 256 - reserved,
            total_bytes: 1024,
            available_bytes: available,
            host_used_bytes: backed,
            swap_used_bytes: None,
            pressure_pct: backed * 100 / 1024,
            pressure: false,
            sampled_at: 1,
            platform: "test".into(),
            arch: "test".into(),
        }
    }

    fn unsafe_sample(policy: &Policy, reserved: u64, used: u64, staged: u64) -> Telemetry {
        Telemetry {
            pressure: true,
            host_headroom_bytes: 0,
            contributable_bytes: 0,
            ..healthy(policy, reserved, used, staged)
        }
    }

    fn engine() -> Engine {
        let mut engine = Engine::new("boot".into(), Policy::default(), 2, 300_000);
        engine.sample = healthy;
        engine.worker_id = Some("worker".into());
        engine.leases.reserve(ID, 64, 60_000, 0, 64).unwrap();
        engine
    }

    fn exchange(engine: &mut Engine, mut header: Value, body: &[u8], now: u64) -> (Value, Vec<u8>) {
        header["bootId"] = "boot".into();
        if header["op"] != "stats" {
            header["principal"] = ID.principal.into();
            header["jobId"] = ID.job_id.into();
            header["allocationId"] = ID.allocation_id.into();
            header["requestId"] = header["commandId"].clone();
        }
        let frame = Frame {
            header: header.to_string(),
            bytes: body.to_vec(),
        };
        let reply = engine.handle(frame, now).unwrap();
        (serde_json::from_str(&reply.header).unwrap(), reply.bytes)
    }

    fn send(engine: &mut Engine, header: Value, body: &[u8], now: u64) -> Value {
        let (reply, bytes) = exchange(engine, header, body, now);
        assert!(bytes.is_empty());
        reply
    }

    const ABC: &str = "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad";

    #[test]
    fn writes_require_both_canonical_lowercase_hex_digests() {
        let mut engine = engine();
        let mut fields: Fields = serde_json::from_value(json!({"hash":ABC})).unwrap();
        assert_eq!(fields.checksum("hash"), Some(Sha256::digest(b"abc")));
        let mut count = 0;
        for op in ["create", "put", "patch"] {
            for key in ["chunkSha256", "uploadSha256"] {
                for bad in [
                    None,
                    Some(json!(true)),
                    Some(json!(ABC.to_ascii_uppercase())),
                    Some(json!(&ABC[1..])),
                    Some(json!(format!("{ABC}0"))),
                    Some(json!("g".repeat(64))),
                ] {
                    count += 1;
                    let mut header = json!({"op":op, "commandId":format!("bad{count}"),
                        "objectId":"a", "leaseVersion":1, "generation":u64::from(op != "create"),
                        "uploadId":"u", "totalBytes":3, "offset":0, "chunkOffset":0,
                        "chunkSha256":ABC, "uploadSha256":ABC});
                    if let Some(value) = bad {
                        header[key] = value;
                    } else {
                        header.as_object_mut().unwrap().remove(key);
                    }
                    assert_eq!(send(&mut engine, header, b"abc", 1)["code"], "INVALID");
                }
            }
        }
    }

    #[test]
    fn ipc_results_distinguish_committed_object_from_returned_slice() {
        let mut engine = engine();
        let (store, quota) = engine.leases.get_mut(ID, 0).unwrap();
        let mut req = Write {
            op: "create",
            object_id: "a",
            generation: 0,
            upload_id: "u",
            total_bytes: 3,
            offset: 0,
            chunk_offset: 0,
            chunk_sha256: Some(Sha256::digest(b"a")),
            upload_sha256: Some(Sha256::digest(b"abc")),
        };
        assert_eq!(
            write_command(store, req, b"a", quota, 1).unwrap(),
            json!({"published":false, "uploadId":"u", "nextOffset":1})
        );
        req.chunk_offset = 1;
        req.chunk_sha256 = Some(Sha256::digest(b"bc"));
        assert_eq!(
            write_command(store, req, b"bc", quota, 2).unwrap(),
            json!({"published":true, "objectId":"a", "generation":1, "sizeBytes":3, "objectSha256":ABC})
        );

        let meta = json!({"op":"metadata", "commandId":"m", "objectId":"a", "leaseVersion":1});
        let reply = send(&mut engine, meta, &[], 3);
        assert_eq!(reply["result"]["objectSha256"], ABC);
        assert!(reply["result"].get("chunkSha256").is_none());
        let get = json!({"op":"get", "commandId":"g", "objectId":"a", "leaseVersion":1,
            "generation":1, "offset":1, "length":1});
        let (reply, bytes) = exchange(&mut engine, get, &[], 4);
        assert_eq!(bytes, b"b");
        assert_eq!(reply["result"]["objectSha256"], ABC);
        assert_eq!(
            reply["result"]["chunkSha256"],
            format!("{:x}", Sha256::digest(b"b"))
        );
    }

    #[test]
    fn recovery_requires_elapsed_time_and_resets_on_a_bad_or_missing_sample() {
        let start = Instant::now();
        let at = |sec| start + Duration::from_secs(sec);
        let mut gate = PressureGate::default();
        assert!(gate.due(start));
        assert!(!gate.observe(start, false));
        assert!(!gate.due(start + Duration::from_millis(250)));
        assert!(gate.due(at(1)));
        assert!(gate.observe(at(1), true));
        for _ in 0..1000 {
            assert!(gate.observe(at(2), false));
        }
        // Neither a gap longer than the window nor an interrupted sequence counts.
        assert!(gate.observe(at(12), false));
        for second in 13..=16 {
            assert!(gate.observe(at(second), false));
        }
        assert!(gate.observe(at(17), true));
        for second in 18..=22 {
            assert!(gate.observe(at(second), false));
        }
        assert!(!gate.observe(at(23), false));
    }

    #[test]
    fn repeated_pressure_cycles_require_fresh_recovery_on_the_same_boot() {
        let mut engine = Engine::new("boot".into(), Policy::default(), 1, 300_000);
        for cycle in 0..12 {
            // Allow the 15 s lease and its 300 s tombstone to expire before reusing ID.
            let now = cycle * 315_000;
            let reserve = |step: &str| {
                json!({"op":"reserve", "commandId":format!("{step}{cycle}"), "leaseVersion":1,
                    "ttlMs":15_000, "expiresAt":now + 15_000, "workerId":"worker", "bytes":64})
            };
            engine.sample = unsafe_sample;
            assert_eq!(engine.admission(), Err("PRESSURE"));
            engine.sample = healthy;
            let early = send(&mut engine, reserve("early"), &[], now);
            assert_eq!(early["code"], "PRESSURE");
            assert_eq!(early["telemetry"]["pressure"], true);
            assert_eq!(early["telemetry"]["contributableBytes"], 0);
            assert_eq!(early["telemetry"]["reservedBytes"], 0);

            // Drive this engine's gate from the first healthy poll without sleeping.
            let first = engine.pressure.healthy_since.unwrap();
            let at = |ms| first + Duration::from_millis(ms);
            for ms in [1000, 2000, 3000, 4000] {
                assert!(engine.pressure.observe(at(ms), false));
            }
            let restart = if cycle % 2 == 0 {
                assert!(engine.pressure.observe(at(5000), true));
                6000
            } else {
                6001 // A gap just over two seconds also discards the first four seconds.
            };
            for ms in [0, 1000, 2000, 3000, 4000, 4999] {
                assert!(engine.pressure.observe(at(restart + ms), false));
            }
            assert!(!engine.pressure.observe(at(restart + 5000), false));

            let recovered = now + restart + 5000;
            let admitted = send(&mut engine, reserve("retry"), &[], recovered);
            assert_eq!(admitted["result"]["bootId"], "boot");
            assert_eq!(admitted["telemetry"]["reservedBytes"], 64);
            let write = json!({"op":"create", "commandId":format!("write{cycle}"), "leaseVersion":1,
                "objectId":"a", "generation":0, "uploadId":"u", "totalBytes":3, "offset":0,
                "chunkOffset":0, "chunkSha256":format!("{:x}", Sha256::digest(b"a")), "uploadSha256":ABC});
            let pending = send(&mut engine, write, b"a", recovered);
            assert_eq!(pending["telemetry"]["stagedBytes"], 1);
            engine.expire(now + 15_000);
            let clean = engine.telemetry();
            assert_eq!(clean.reserved_bytes, 0);
            assert_eq!(clean.staged_bytes, 0);
            assert_eq!(clean.contributable_bytes, 256);
        }
    }

    #[test]
    fn idle_pressure_survives_a_good_poll_and_drains_on_the_original_deadline() {
        let mut engine = engine();
        engine.sample = unsafe_sample;
        engine.expire(1); // idle timer with no requests or relay traffic
        engine.sample = healthy;
        let stats = json!({"op":"stats", "commandId":"stats"});
        let recovering = send(&mut engine, stats, &[], 2);
        assert_eq!(recovering["telemetry"]["pressure"], true);
        assert_eq!(recovering["telemetry"]["contributableBytes"], 0);
        let reserve = json!({"op":"reserve", "commandId":"new", "leaseVersion":1,
            "ttlMs":60_000, "expiresAt":60_000, "workerId":"worker", "bytes":1});
        assert_eq!(send(&mut engine, reserve, &[], 3)["code"], "PRESSURE");
        engine.sample = unsafe_sample;
        let renew = json!({"op":"renew", "commandId":"extend", "leaseVersion":1,
            "ttlMs":90_000, "newExpiresAt":90_000});
        assert_eq!(send(&mut engine, renew, &[], 4)["code"], "PRESSURE");
        engine.expire(59_999);
        assert_eq!(engine.leases.reserved(), 64);
        engine.expire(60_000);
        assert_eq!(engine.leases.reserved(), 0);
    }

    #[test]
    fn last_slot_withdraws_only_new_offers_until_release() {
        let mut engine = engine();
        let other = Identity {
            allocation_id: "other",
            ..ID
        };
        engine.leases.reserve(other, 64, 60_000, 0, 64).unwrap();

        let hash = format!("{:x}", Sha256::digest(b"a"));
        let write = json!({"op":"create", "commandId":"write", "objectId":"a", "leaseVersion":1,
            "generation":0, "uploadId":"u", "totalBytes":1, "offset":0, "chunkOffset":0,
            "chunkSha256":hash, "uploadSha256":hash});
        let written = send(&mut engine, write, b"a", 0);
        assert_eq!(written["result"]["published"], true);
        assert_eq!(written["telemetry"]["contributableBytes"], 0);
        assert_eq!(written["telemetry"]["hostHeadroomBytes"], 1024 - 128);
        assert_eq!(written["telemetry"]["pressure"], false);

        let renew = json!({"op":"renew", "commandId":"renew", "leaseVersion":1,
            "ttlMs":90_000, "newExpiresAt":90_000});
        let renewed = send(&mut engine, renew, &[], 1);
        assert_eq!(renewed["result"]["leaseVersion"], 2);
        assert_eq!(renewed["telemetry"]["contributableBytes"], 0);

        let release = json!({"op":"release", "commandId":"free", "leaseVersion":2});
        let released = send(&mut engine, release, &[], 2);
        assert_eq!(released["telemetry"]["reservedBytes"], 64);
        assert_eq!(released["telemetry"]["contributableBytes"], 192);
    }

    #[test]
    fn lost_renewal_ack_has_one_effect_and_only_recovers_the_current_version() {
        let mut engine = engine();
        let renew = json!({"op":"renew", "commandId":"first", "leaseVersion":1,
            "ttlMs":90_000, "newExpiresAt":90_000});
        let first = send(&mut engine, renew.clone(), &[], 1);
        assert_eq!(
            first["result"],
            json!({"bootId":"boot", "workerId":"worker",
            "allocationId":"alloc", "leaseVersion":2, "bytes":64, "expiresAt":90_000})
        );
        assert_eq!(
            send(&mut engine, renew.clone(), &[], 2)["result"],
            first["result"]
        );

        let mut next = renew.clone();
        next["newExpiresAt"] = 90_001.into();
        next["leaseVersion"] = 2.into();
        assert_eq!(send(&mut engine, next.clone(), &[], 3)["code"], "CONFLICT");
        next["commandId"] = "second".into();
        assert_eq!(send(&mut engine, next, &[], 4)["result"]["leaseVersion"], 3);
        assert_eq!(send(&mut engine, renew, &[], 5)["code"], "STALE");
    }

    #[test]
    fn sweeps_reclaim_idle_uploads_and_leases_before_reporting() {
        let mut engine = engine();
        let (store, quota) = engine.leases.get_mut(ID, 0).unwrap();
        let write = Write {
            op: "create",
            object_id: "a",
            generation: 0,
            upload_id: "u",
            total_bytes: 2,
            offset: 0,
            chunk_offset: 0,
            chunk_sha256: Some(Sha256::digest(b"x")),
            upload_sha256: Some(Sha256::digest(b"xy")),
        };
        store.write(write, b"x", quota, 0).unwrap();
        let stats = json!({"op":"stats", "commandId":"sample"});
        let before = send(&mut engine, stats.clone(), &[], 29_999);
        assert_eq!(before["result"], json!({}));
        assert_eq!(before["telemetry"]["stagedBytes"], 1);
        engine.expire(30_000);
        let after = send(&mut engine, stats.clone(), &[], 30_000);
        assert_eq!(after["telemetry"]["stagedBytes"], 0);
        assert_eq!(after["telemetry"]["reservedBytes"], 64);
        assert_eq!(
            send(&mut engine, stats, &[], 60_000)["telemetry"]["reservedBytes"],
            0
        );
    }

    #[test]
    fn pressure_blocks_writes_but_release_is_available_and_strictly_validated() {
        let mut engine = engine();
        engine.sample = unsafe_sample;
        let write = json!({"op":"create", "commandId":"w", "objectId":"a", "leaseVersion":1,
            "generation":0, "uploadId":"u", "totalBytes":2, "offset":0, "chunkOffset":0,
            "chunkSha256":format!("{:x}", Sha256::digest(b"a")),
            "uploadSha256":format!("{:x}", Sha256::digest(b"ab"))});
        assert_eq!(
            send(&mut engine, write.clone(), b"a", 1)["code"],
            "PRESSURE"
        );
        assert_eq!(send(&mut engine, write, b"b", 2)["code"], "CONFLICT");
        let release = json!({"op":"release", "commandId":"r", "leaseVersion":1});
        let mut malformed = release.clone();
        malformed["commandId"] = "extra".into();
        malformed["extra"] = Value::Null;
        assert_eq!(send(&mut engine, malformed, &[], 3)["code"], "INVALID");
        assert_eq!(engine.leases.reserved(), 64);
        let done = send(&mut engine, release, &[], 4);
        assert_eq!(done["result"]["released"], true);
        assert_eq!(done["telemetry"]["reservedBytes"], 0);
        assert_eq!(done["telemetry"]["hostHeadroomBytes"], 0);
    }
}
