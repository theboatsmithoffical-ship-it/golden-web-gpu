use std::collections::HashMap;
use std::ops::Range;

use sha2::{Digest, Sha256};

pub type Checksum = sha2::digest::Output<Sha256>;

const MAX_CHUNK: usize = 262_144;
const MAX_OBJECT: u64 = 67_108_864;
const MAX_IDS: usize = 4096;
const IDLE_MS: u64 = 30_000;

fn metadata_limit(quota: u64) -> usize {
    quota.min(MAX_IDS as u64) as usize
}

#[derive(Clone, Copy, Debug)]
pub struct Write<'a> {
    pub op: &'a str,
    pub object_id: &'a str,
    pub generation: u64,
    pub upload_id: &'a str,
    pub total_bytes: u64,
    pub offset: u64,
    pub chunk_offset: u64,
    // Missing or malformed claims must also reach the store so that a bad
    // final frame can release its staging. Neither claim is optional on wire.
    pub chunk_sha256: Option<Checksum>,
    pub upload_sha256: Option<Checksum>,
}

#[derive(Debug, PartialEq, Eq)]
pub enum Publication {
    Pending { next_offset: u64 },
    Published { generation: u64, size_bytes: u64 },
}

// NUL isn't in the ID alphabet, so zero padding gives a unique, allocation-free key.
#[derive(Clone, Copy, PartialEq, Eq, Hash)]
struct Id([u8; 64]);

impl Id {
    fn parse(s: &str) -> Result<Self, &'static str> {
        if !(1..=64).contains(&s.len())
            || !s
                .bytes()
                .all(|c| c.is_ascii_alphanumeric() || c == b'_' || c == b'-')
        {
            return Err("INVALID");
        }
        let mut id = [0; 64];
        id[..s.len()].copy_from_slice(s.as_bytes());
        Ok(Self(id))
    }
}

fn check_size(len: u64, max: u64) -> Result<(), &'static str> {
    if len == 0 {
        Err("INVALID")
    } else if len > max {
        Err("TOO_LARGE")
    } else {
        Ok(())
    }
}

fn checked_end(offset: u64, len: u64, limit: u64) -> Result<u64, &'static str> {
    offset
        .checked_add(len)
        .filter(|&end| end <= limit)
        .ok_or("INVALID")
}

// All pages except the last are full, independent of the caller's chunk boundaries.
// Even a stream of one-byte writes uses at most 256 pages per object.
#[derive(Default)]
struct Bytes {
    pages: Vec<Vec<u8>>,
    len: u64,
}

impl Bytes {
    fn append(&mut self, chunk: &[u8]) -> Result<(), &'static str> {
        let room = self.pages.last().map_or(0, |p| MAX_CHUNK - p.len());
        let (tail, rest) = chunk.split_at(room.min(chunk.len()));

        // At most one new page. Finish all fallible reservations before appending
        // any bytes, so a failed write can be retried at the same offset.
        let mut page = Vec::new();
        if !rest.is_empty() {
            self.pages.try_reserve(1).map_err(|_| "CAPACITY")?;
            page.try_reserve_exact(rest.len()).map_err(|_| "CAPACITY")?;
        }
        if let Some(last) = self.pages.last_mut() {
            last.try_reserve_exact(tail.len()).map_err(|_| "CAPACITY")?;
            last.extend_from_slice(tail);
        }
        if !rest.is_empty() {
            page.extend_from_slice(rest);
            self.pages.push(page);
        }
        self.len += chunk.len() as u64;
        Ok(())
    }

    // Callers have checked the entire range against the bounded object size.
    fn spans(offset: u64, len: usize) -> impl Iterator<Item = (usize, Range<usize>)> {
        let start = offset as usize;
        let end = start + len;
        (start / MAX_CHUNK..end.div_ceil(MAX_CHUNK)).map(move |page| {
            let base = page * MAX_CHUNK;
            (
                page,
                start.saturating_sub(base)..(end - base).min(MAX_CHUNK),
            )
        })
    }

    fn overwrite(&mut self, offset: u64, mut bytes: &[u8]) {
        for (page, range) in Self::spans(offset, bytes.len()) {
            let (part, rest) = bytes.split_at(range.len());
            self.pages[page][range].copy_from_slice(part);
            bytes = rest;
        }
    }
}

struct Object {
    generation: u64,
    data: Bytes,
    sha256: Checksum,
    page_hashes: Vec<Checksum>,
}

impl Object {
    fn verified_page(&self, index: usize) -> Result<&[u8], &'static str> {
        let page = &self.data.pages[index];
        if Sha256::digest(page) != self.page_hashes[index] {
            return Err("INVALID");
        }
        Ok(page)
    }

    // A patch must not bless corruption elsewhere in the object by computing
    // a new checksum over a damaged base. Verify before the first overwrite.
    fn verify_base(&self) -> Result<(), &'static str> {
        let mut hash = Sha256::new();
        for i in 0..self.data.pages.len() {
            hash.update(self.verified_page(i)?);
        }
        if hash.finalize() != self.sha256 {
            return Err("INVALID");
        }
        Ok(())
    }

    fn patch(&mut self, generation: u64, offset: u64, prefix: &Bytes, last: &[u8]) {
        let mut cursor = offset;
        for page in &prefix.pages {
            self.data.overwrite(cursor, page);
            cursor += page.len() as u64;
        }
        self.data.overwrite(cursor, last);
        for (i, _) in Bytes::spans(offset, prefix.len as usize + last.len()) {
            self.page_hashes[i] = Sha256::digest(&self.data.pages[i]);
        }
        self.sha256 = self.data.digest_with(&[]);
        self.generation = generation;
    }
}

impl Bytes {
    fn digest_with(&self, tail: &[u8]) -> Checksum {
        let mut hash = Sha256::new();
        for page in &self.pages {
            hash.update(page);
        }
        hash.chain_update(tail).finalize()
    }
}

#[derive(Default)]
struct Slot {
    // An empty slot with no upload is a permanent tombstone for this allocation.
    current: Option<Object>,
    upload_id: Option<Id>,
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum Change {
    Create,
    Put,
    Patch(u64),
}

#[derive(Clone, Copy, PartialEq, Eq)]
struct Plan {
    change: Change,
    object_id: Id,
    generation: u64,
    total_bytes: u64,
}

struct Upload {
    plan: Plan,
    data: Bytes,
    sha256: Checksum,
    last_ms: u64,
}

impl Upload {
    fn discard(&self, slots: &mut HashMap<Id, Slot>, staged: &mut u64) {
        *staged -= self.data.len;
        let id = &self.plan.object_id;
        if self.plan.change == Change::Create {
            slots.remove(id);
        } else if let Some(slot) = slots.get_mut(id) {
            slot.upload_id = None;
        }
    }
}

/// One allocation owns all committed objects, tombstones and partial uploads.
#[derive(Default)]
pub struct ObjectStore {
    slots: HashMap<Id, Slot>,
    uploads: HashMap<Id, Upload>,
    used: u64,
    staged: u64,
}

impl ObjectStore {
    pub fn used(&self) -> u64 {
        self.used
    }

    pub fn staged(&self) -> u64 {
        self.staged
    }

    pub fn expire(&mut self, now_ms: u64) {
        self.uploads.retain(|_, upload| {
            if now_ms.saturating_sub(upload.last_ms) < IDLE_MS {
                return true;
            }
            upload.discard(&mut self.slots, &mut self.staged);
            false
        });
    }

    fn current(&self, id: &Id) -> Result<&Object, &'static str> {
        self.slots
            .get(id)
            .and_then(|slot| slot.current.as_ref())
            .ok_or("NOT_FOUND")
    }

    pub fn metadata(&self, object_id: &str) -> Result<(u64, u64), &'static str> {
        let object = self.current(&Id::parse(object_id)?)?;
        Ok((object.generation, object.data.len))
    }

    pub fn object_sha256(&self, object_id: &str) -> Result<Checksum, &'static str> {
        Ok(self.current(&Id::parse(object_id)?)?.sha256)
    }

    pub fn read(
        &self,
        object_id: &str,
        generation: u64,
        offset: u64,
        length: u64,
    ) -> Result<Vec<u8>, &'static str> {
        let object = self.current(&Id::parse(object_id)?)?;
        if object.generation != generation {
            return Err("STALE");
        }
        check_size(length, MAX_CHUNK as u64)?;
        checked_end(offset, length, object.data.len)?;
        let mut out = Vec::new();
        out.try_reserve_exact(length as usize)
            .map_err(|_| "CAPACITY")?;
        for (page, range) in Bytes::spans(offset, length as usize) {
            out.extend_from_slice(&object.verified_page(page)?[range]);
        }
        Ok(out)
    }

    pub fn delete(&mut self, object_id: &str, generation: u64) -> Result<(), &'static str> {
        let slot = self
            .slots
            .get_mut(&Id::parse(object_id)?)
            .ok_or("NOT_FOUND")?;
        let object = slot.current.as_ref().ok_or("NOT_FOUND")?;
        if object.generation != generation {
            return Err("STALE");
        }
        if slot.upload_id.is_some() {
            return Err("CONFLICT");
        }
        self.used -= object.data.len;
        slot.current = None;
        Ok(())
    }

    fn check_start(&self, plan: Plan, quota: u64) -> Result<(), &'static str> {
        let slot = self.slots.get(&plan.object_id);
        if slot.is_some_and(|s| s.upload_id.is_some()) {
            return Err("CONFLICT");
        }
        if plan.change == Change::Create {
            if slot.is_some() {
                return Err("CONFLICT");
            }
            if plan.generation != 0 {
                return Err("STALE");
            }
            if self.slots.len() >= metadata_limit(quota) {
                return Err("CAPACITY");
            }
        } else {
            let object = self.current(&plan.object_id)?;
            if object.generation != plan.generation {
                return Err("STALE");
            }
            if let Change::Patch(offset) = plan.change {
                checked_end(offset, plan.total_bytes, object.data.len)?;
            }
        }
        Ok(())
    }

    fn check_upload_capacity(
        &self,
        plan: Plan,
        chunk_offset: u64,
        quota: u64,
    ) -> Result<(), &'static str> {
        let original_bytes = match plan.change {
            Change::Create => 0,
            Change::Put | Change::Patch(_) => self.current(&plan.object_id)?.data.len,
        };
        // A continuing upload already contributes chunk_offset to staged().
        // Remove it so the preflight counts concurrent uploads once and this
        // upload's complete target once. At offset zero, all staged bytes are
        // concurrent bytes.
        let concurrent_staged = self.staged.checked_sub(chunk_offset).ok_or("CONFLICT")?;
        let required = original_bytes
            .checked_add(concurrent_staged)
            .and_then(|bytes| bytes.checked_add(plan.total_bytes))
            .ok_or("CAPACITY")?;
        if required > quota {
            return Err("CAPACITY");
        }
        Ok(())
    }

    fn verify_write(
        &self,
        req: &Write<'_>,
        chunk: &[u8],
        prefix: Option<&Upload>,
        plan: &Plan,
        complete: bool,
    ) -> Result<Checksum, &'static str> {
        let expected = req.upload_sha256.ok_or("INVALID")?;
        let actual = Sha256::digest(chunk);
        if req.chunk_sha256 != Some(actual) || prefix.is_some_and(|u| u.sha256 != expected) {
            return Err("INVALID");
        }
        if complete {
            // Re-read the actual staged pages, not just a running hash of frames.
            // For a patch the upload covers only the replacement bytes.
            let assembled = prefix.map_or(actual, |u| u.data.digest_with(chunk));
            if assembled != expected {
                return Err("INVALID");
            }
            if matches!(plan.change, Change::Patch(_)) {
                self.current(&plan.object_id)?.verify_base()?;
            }
        }
        Ok(expected)
    }

    pub fn write(
        &mut self,
        req: Write<'_>,
        chunk: &[u8],
        quota: u64,
        now_ms: u64,
    ) -> Result<Publication, &'static str> {
        let plan = Plan {
            change: match req.op {
                "create" if req.offset == 0 => Change::Create,
                "put" if req.offset == 0 => Change::Put,
                "patch" => Change::Patch(req.offset),
                _ => return Err("INVALID"),
            },
            object_id: Id::parse(req.object_id)?,
            generation: req.generation,
            total_bytes: req.total_bytes,
        };
        let upload_id = Id::parse(req.upload_id)?;
        let len = chunk.len() as u64;
        check_size(len, MAX_CHUNK as u64)?;
        check_size(req.total_bytes, MAX_OBJECT)?;
        let next_offset = checked_end(req.chunk_offset, len, req.total_bytes)?;

        self.expire(now_ms);
        let first = req.chunk_offset == 0;
        let prefix = self.uploads.get(&upload_id);
        if let Some(upload) = prefix {
            if upload.plan != plan || upload.data.len != req.chunk_offset {
                return Err("CONFLICT");
            }
        } else {
            if !first {
                return Err("CONFLICT");
            }
            self.check_start(plan, quota)?;
        }
        self.check_upload_capacity(plan, req.chunk_offset, quota)?;

        // Charge even the publishing chunk alongside all old and staged bytes.
        let generation = req.generation.checked_add(1).ok_or("CAPACITY")?;
        let staged = self.staged.checked_add(len).ok_or("CAPACITY")?;
        if self.used.checked_add(staged).ok_or("CAPACITY")? > quota {
            return Err("CAPACITY");
        }
        let complete = next_offset == req.total_bytes;
        let sha256 = match self.verify_write(&req, chunk, prefix, &plan, complete) {
            Ok(hash) => hash,
            Err(code) => {
                // Only a contiguous final frame for this exact plan can abort it.
                if complete {
                    if let Some(upload) = self.uploads.remove(&upload_id) {
                        upload.discard(&mut self.slots, &mut self.staged);
                    }
                }
                return Err(code);
            }
        };
        let mut page_hashes = Vec::new();
        if complete && !matches!(plan.change, Change::Patch(_)) {
            page_hashes
                .try_reserve_exact((req.total_bytes as usize).div_ceil(MAX_CHUNK))
                .map_err(|_| "CAPACITY")?;
        }
        let creating = first && plan.change == Change::Create;
        if creating {
            self.slots.try_reserve(1).map_err(|_| "CAPACITY")?;
        }
        if first && !complete {
            self.uploads.try_reserve(1).map_err(|_| "CAPACITY")?;
        }

        let mut fresh = Upload {
            plan,
            data: Bytes::default(),
            sha256,
            last_ms: now_ms,
        };
        let upload = self.uploads.get_mut(&upload_id).unwrap_or(&mut fresh);
        // The last patch chunk can go straight to the existing pages at publication.
        if !complete || !matches!(plan.change, Change::Patch(_)) {
            upload.data.append(chunk)?;
        }
        if creating {
            self.slots.insert(plan.object_id, Slot::default());
        }
        let slot = self.slots.get_mut(&plan.object_id).ok_or("NOT_FOUND")?;
        if !complete {
            upload.last_ms = now_ms;
            if first {
                slot.upload_id = Some(upload_id);
                self.uploads.insert(upload_id, fresh);
            }
            self.staged = staged;
            return Ok(Publication::Pending { next_offset });
        }

        // No fallible allocations during publication. The exclusive borrow keeps
        // all patch fragments and the generation change atomic to readers.
        let size_bytes = match plan.change {
            Change::Patch(offset) => {
                let object = slot.current.as_mut().ok_or("NOT_FOUND")?;
                object.patch(generation, offset, &upload.data, chunk);
                object.data.len
            }
            Change::Create | Change::Put => {
                let data = std::mem::take(&mut upload.data);
                page_hashes.extend(data.pages.iter().map(Sha256::digest));
                let object = Object {
                    generation,
                    data,
                    sha256,
                    page_hashes,
                };
                if let Some(old) = slot.current.replace(object) {
                    self.used -= old.data.len;
                }
                self.used += req.total_bytes;
                req.total_bytes
            }
        };
        self.staged -= req.chunk_offset;
        slot.upload_id = None;
        self.uploads.remove(&upload_id);
        Ok(Publication::Published {
            generation,
            size_bytes,
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn create<'a>(object_id: &'a str, upload_id: &'a str, data: &[u8]) -> Write<'a> {
        let hash = Some(Sha256::digest(data));
        Write {
            op: "create",
            object_id,
            upload_id,
            total_bytes: data.len() as u64,
            generation: 0,
            offset: 0,
            chunk_offset: 0,
            chunk_sha256: hash,
            upload_sha256: hash,
        }
    }

    fn put(data: &[u8]) -> Write<'static> {
        Write {
            op: "put",
            generation: 1,
            ..create("a", "replace", data)
        }
    }

    fn patch(offset: u64, data: &[u8]) -> Write<'static> {
        Write {
            op: "patch",
            offset,
            ..put(data)
        }
    }

    fn part<'a>(req: Write<'a>, chunk_offset: u64, data: &[u8]) -> Write<'a> {
        Write {
            chunk_offset,
            chunk_sha256: Some(Sha256::digest(data)),
            ..req
        }
    }

    fn at(req: Write<'_>, chunk_offset: u64) -> Write<'_> {
        Write {
            chunk_offset,
            ..req
        }
    }

    fn pending(next_offset: u64) -> Result<Publication, &'static str> {
        Ok(Publication::Pending { next_offset })
    }

    fn published(generation: u64, size_bytes: u64) -> Result<Publication, &'static str> {
        Ok(Publication::Published {
            generation,
            size_bytes,
        })
    }

    fn seeded(data: &[u8]) -> ObjectStore {
        let mut store = ObjectStore::default();
        let size = data.len() as u64;
        assert_eq!(
            store.write(create("a", "init", data), data, size, 0),
            published(1, size)
        );
        store
    }

    #[test]
    fn interleaved_creates_publish_independently() {
        let mut s = ObjectStore::default();
        let a = create("a", "one", b"abc");
        let b = create("b", "two", b"xy");
        assert_eq!(s.write(part(a, 0, b"ab"), b"ab", 5, 0), pending(2));
        assert_eq!(s.write(part(b, 0, b"x"), b"x", 5, 1), pending(1));
        assert_eq!((s.used(), s.staged()), (0, 3));
        assert_eq!(s.metadata("a"), Err("NOT_FOUND"));
        assert_eq!(s.read("b", 1, 0, 1), Err("NOT_FOUND"));
        assert_eq!(s.write(part(b, 1, b"y"), b"y", 5, 2), published(1, 2));
        assert_eq!((s.used(), s.staged()), (2, 2));
        assert_eq!(s.read("b", 1, 0, 2).unwrap(), b"xy");
        assert_eq!(s.metadata("a"), Err("NOT_FOUND"));
        assert_eq!(s.write(part(a, 2, b"c"), b"c", 5, 3), published(1, 3));
        assert_eq!(s.read("a", 1, 0, 3).unwrap(), b"abc");
        assert_eq!((s.used(), s.staged()), (5, 0));
    }

    #[test]
    fn put_retains_the_old_version_until_publication() {
        let mut s = seeded(b"old!");
        let req = put(b"new");
        assert_eq!(s.write(part(req, 0, b"n"), b"n", 7, 1), pending(1));
        assert_eq!(s.metadata("a"), Ok((1, 4)));
        assert_eq!(s.read("a", 1, 0, 4).unwrap(), b"old!");
        assert_eq!(s.delete("a", 1), Err("CONFLICT"));
        assert_eq!(s.write(part(req, 1, b"ew"), b"ew", 7, 2), published(2, 3));
        assert_eq!(s.object_sha256("a"), Ok(Sha256::digest(b"new")));
        assert_eq!(s.metadata("a"), Ok((2, 3)));
        assert_eq!(s.read("a", 2, 0, 3).unwrap(), b"new");
        assert_eq!(s.read("a", 1, 0, 1), Err("STALE"));
        assert_eq!(s.write(put(b"old"), b"old", 7, 3), Err("STALE"));
        assert_eq!(s.write(patch(0, b"!"), b"!", 7, 3), Err("STALE"));
        assert_eq!(s.delete("a", 1), Err("STALE"));
        assert_eq!((s.used(), s.staged()), (3, 0));
    }

    #[test]
    fn only_the_bound_upload_at_the_next_offset_can_continue() {
        let mut s = seeded(b"abcd");
        let req = part(patch(0, b"xyz"), 0, b"x");
        let next = part(req, 1, b"yz");
        assert_eq!(s.write(next, b"x", 7, 1), Err("CONFLICT"));
        assert_eq!(s.write(req, b"x", 7, 2), pending(1));
        for bad in [
            req,
            at(req, 2),
            Write {
                upload_id: "other",
                ..req
            },
            Write {
                upload_id: "other",
                ..next
            },
            Write {
                object_id: "b",
                ..next
            },
            Write {
                generation: 2,
                ..next
            },
            Write { offset: 1, ..next },
            Write {
                total_bytes: 4,
                ..next
            },
            Write { op: "put", ..next },
            create("b", req.upload_id, b"!"),
        ] {
            assert_eq!(s.write(bad, b"!", 7, 3), Err("CONFLICT"), "{bad:?}");
        }
        assert_eq!(s.staged(), 1);
        assert_eq!(s.read("a", 1, 0, 4).unwrap(), b"abcd");
        assert_eq!(s.write(next, b"yz", 7, 4), published(2, 4));
        assert_eq!(s.read("a", 2, 0, 4).unwrap(), b"xyzd");
    }

    #[test]
    fn bad_chunks_and_changed_upload_claims_cannot_publish_or_pin_a_create() {
        let mut s = ObjectStore::default();
        let req = create("a", "init", b"abc");
        let first = part(req, 0, b"a");
        let last = part(req, 1, b"bc");
        assert_eq!(s.write(first, b"z", 3, 0), Err("INVALID"));
        assert_eq!((s.used(), s.staged()), (0, 0));
        for bad in [
            part(req, 1, b"zz"),
            Write {
                upload_sha256: Some(Sha256::digest(b"abd")),
                ..last
            },
            Write {
                upload_sha256: None,
                ..last
            },
            Write {
                chunk_sha256: None,
                ..last
            },
        ] {
            assert_eq!(s.write(first, b"a", 3, 1), pending(1));
            assert_eq!(s.write(bad, b"bc", 3, 2), Err("INVALID"));
            assert_eq!(s.metadata("a"), Err("NOT_FOUND"));
            assert_eq!((s.used(), s.staged()), (0, 0));
        }
        assert_eq!(s.write(req, b"abc", 3, 3), published(1, 3));
    }

    #[test]
    fn bad_assembled_patch_preserves_bytes_generation_and_unrelated_staging() {
        let mut s = seeded(b"abcd");
        let other = create("b", "other", b"xy");
        assert_eq!(s.write(part(other, 0, b"x"), b"x", 8, 0), pending(1));
        let req = patch(1, b"XY");
        assert_eq!(s.write(part(req, 0, b"X"), b"X", 8, 1), pending(1));
        // Both frames are individually valid, but XZ is not the declared upload XY.
        assert_eq!(s.write(part(req, 1, b"Z"), b"Z", 8, 2), Err("INVALID"));
        assert_eq!((s.used(), s.staged()), (4, 1));
        assert_eq!(s.metadata("a"), Ok((1, 4)));
        assert_eq!(s.read("a", 1, 0, 4).unwrap(), b"abcd");
        assert_eq!(s.object_sha256("a"), Ok(Sha256::digest(b"abcd")));
        assert_eq!(s.write(req, b"XY", 8, 3), published(2, 4));
        assert_eq!(s.object_sha256("a"), Ok(Sha256::digest(b"aXYd")));
        assert_eq!(s.write(part(other, 1, b"y"), b"y", 8, 4), published(1, 2));
    }

    #[test]
    fn damaged_staging_is_rechecked_before_put_publication() {
        let mut s = seeded(b"old");
        let req = put(b"new");
        assert_eq!(s.write(part(req, 0, b"n"), b"n", 6, 0), pending(1));
        let id = Id::parse(req.upload_id).unwrap();
        s.uploads.get_mut(&id).unwrap().data.pages[0][0] ^= 1;
        assert_eq!(s.write(part(req, 1, b"ew"), b"ew", 6, 1), Err("INVALID"));
        assert_eq!(s.read("a", 1, 0, 3).unwrap(), b"old");
        assert_eq!((s.used(), s.staged()), (3, 0));
        assert_eq!(s.write(req, b"new", 6, 2), published(2, 3));
    }

    #[test]
    fn partial_reads_check_only_touched_pages_but_patches_check_the_entire_base() {
        let mut s = ObjectStore::default();
        let bytes = vec![7; MAX_CHUNK + 2];
        let (first, last) = bytes.split_at(MAX_CHUNK);
        let req = create("a", "init", &bytes);
        let n = MAX_CHUNK as u64;
        s.write(part(req, 0, first), first, n + 4, 0).unwrap();
        s.write(part(req, n, last), last, n + 4, 1).unwrap();
        let edit = patch(0, b"ok");
        assert_eq!(s.write(part(edit, 0, b"o"), b"o", n + 4, 2), pending(1));
        let slot = s.slots.get_mut(&Id::parse("a").unwrap()).unwrap();
        slot.current.as_mut().unwrap().data.pages[1][1] ^= 1;
        // A byte outside the requested range on the same page is damaged.
        assert_eq!(s.read("a", 1, n, 1), Err("INVALID"));
        assert_eq!(s.read("a", 1, n - 1, 2), Err("INVALID"));
        assert_eq!(s.write(part(edit, 1, b"k"), b"k", n + 4, 3), Err("INVALID"));
        assert_eq!(s.staged(), 0);
        assert_eq!(s.read("a", 1, 0, 2).unwrap(), [7, 7]);
        assert_eq!(s.object_sha256("a"), Ok(Sha256::digest(&bytes)));
    }

    #[test]
    fn staged_and_final_patch_chunks_cross_different_page_boundaries() {
        let mut s = ObjectStore::default();
        let n = MAX_CHUNK as u64;
        let size = 2 * n + 4;
        let quota = size + n + 4;
        let b = vec![b'b'; MAX_CHUNK];
        let c = vec![b'c'; MAX_CHUNK];
        let mut expected = [b"a".as_slice(), &b, &c, b"ddd"].concat();
        let req = create("a", "init", &expected);
        assert_eq!(s.write(part(req, 0, b"a"), b"a", quota, 0), pending(1));
        assert_eq!(s.write(part(req, 1, &b), &b, quota, 1), pending(n + 1));
        assert_eq!(
            s.write(part(req, n + 1, &c), &c, quota, 2),
            pending(2 * n + 1)
        );
        assert_eq!(
            s.write(part(req, 2 * n + 1, b"ddd"), b"ddd", quota, 3),
            published(1, size)
        );

        let prefix = vec![b'x'; MAX_CHUNK];
        let replacement = [prefix.as_slice(), b"YZ12"].concat();
        let edit = patch(n - 2, &replacement);
        assert_eq!(
            s.write(part(edit, 0, &prefix), &prefix, quota, 4),
            pending(n)
        );
        assert_eq!(s.object_sha256("a"), Ok(Sha256::digest(&expected)));
        assert_eq!(s.read("a", 1, n - 2, 4).unwrap(), b"bbbc");
        assert_eq!(s.read("a", 1, 2 * n - 2, 6).unwrap(), b"cccddd");
        assert_eq!(
            s.write(part(edit, n, b"YZ12"), b"YZ12", quota, 5),
            published(2, size)
        );
        expected[MAX_CHUNK - 2..2 * MAX_CHUNK + 2].copy_from_slice(&replacement);
        assert_eq!(s.object_sha256("a"), Ok(Sha256::digest(&expected)));
        assert_eq!(s.read("a", 2, n - 3, 1).unwrap(), b"b");
        assert_eq!(s.read("a", 2, n - 2, n).unwrap(), prefix);
        assert_eq!(s.read("a", 2, 2 * n - 2, 6).unwrap(), b"YZ12dd");
        assert_eq!((s.used(), s.staged()), (size, 0));
    }

    #[test]
    fn impossible_replacements_fail_on_the_first_chunk_without_locking_the_object() {
        const MIB: u64 = 1 << 20;
        let size = 8 * MIB;
        let quota = 12 * MIB;
        let mut s = ObjectStore::default();
        let page = vec![b'a'; MAX_CHUNK];
        let mut hash = Sha256::new();
        for _ in (0..size).step_by(MAX_CHUNK) {
            hash.update(&page);
        }
        let original = Write {
            total_bytes: size,
            upload_sha256: Some(hash.finalize()),
            ..create("a", "init", &page)
        };
        for offset in (0..size).step_by(MAX_CHUNK) {
            s.write(at(original, offset), &page, quota, 0).unwrap();
        }

        for req in [put(b"x"), patch(0, b"x")] {
            let req = Write {
                total_bytes: size,
                ..req
            };
            assert_eq!(s.write(req, b"x", quota, 1), Err("CAPACITY"));
            assert_eq!((s.used(), s.staged()), (size, 0));
            assert_eq!(s.metadata("a"), Ok((1, size)));
            assert_eq!(s.read("a", 1, 0, 1).unwrap(), b"a");
        }
        assert_eq!(s.write(put(b"ok"), b"ok", quota, 2), published(2, 2));
    }

    #[test]
    fn concurrent_uploads_count_once_when_streaming_at_the_quota_boundary() {
        let mut s = seeded(b"old!");
        let b = create("b", "other", b"abc");
        assert_eq!(s.write(part(b, 0, b"ab"), b"ab", 9, 0), pending(2));
        assert_eq!(
            s.write(part(put(b"new!"), 0, b"n"), b"n", 9, 1),
            Err("CAPACITY")
        );
        assert_eq!((s.used(), s.staged()), (4, 2));
        assert_eq!(s.read("a", 1, 0, 4).unwrap(), b"old!");

        // Four retained bytes + two staged for b + three for a exactly fit.
        let req = put(b"new");
        assert_eq!(s.write(part(req, 0, b"n"), b"n", 9, 2), pending(1));
        assert_eq!(s.write(part(req, 1, b"e"), b"e", 9, 3), pending(2));
        assert_eq!(s.write(part(req, 2, b"w"), b"w", 9, 4), published(2, 3));
        assert_eq!((s.used(), s.staged()), (3, 2));
        assert_eq!(s.write(part(b, 2, b"c"), b"c", 9, 5), published(1, 3));
        assert_eq!(s.read("a", 2, 0, 3).unwrap(), b"new");
        assert_eq!(s.read("b", 1, 0, 3).unwrap(), b"abc");
        assert_eq!((s.used(), s.staged()), (6, 0));
    }

    #[test]
    fn tiny_lease_bounds_tombstones_and_rejected_creates_consume_no_slots() {
        let mut s = ObjectStore::default();
        let c = part(create("c", "upload", b"xyz"), 0, b"x");
        assert_eq!(s.write(c, b"x", 2, 0), Err("CAPACITY"));
        assert_eq!(s.staged(), 0);
        for id in ["a", "b"] {
            let req = create(id, "upload", b"x");
            assert_eq!(s.write(req, b"x", 2, 1), published(1, 1));
            s.delete(id, 1).unwrap();
            assert_eq!(s.write(req, b"x", 2, 2), Err("CONFLICT"));
        }
        assert_eq!((s.used(), s.staged()), (0, 0));
        assert_eq!(
            s.write(create("c", "upload", b"x"), b"x", 2, 3),
            Err("CAPACITY")
        );
    }

    #[test]
    fn quota_counts_committed_staged_and_publishing_bytes_before_mutation() {
        let mut s = seeded(b"keep");
        let extra = create("b", "extra", b"x");
        assert_eq!(s.write(extra, b"x", 4, 1), Err("CAPACITY"));
        assert_eq!(s.write(extra, b"x", 8, 2), published(1, 1));
        assert_eq!(
            s.write(part(put(b"test"), 0, b"tes"), b"tes", 8, 3),
            pending(3)
        );
        let last = part(put(b"test"), 3, b"t");
        assert_eq!(s.write(last, b"t", 8, 4), Err("CAPACITY"));
        assert_eq!(
            s.write(part(create("c", "init", b"cd"), 0, b"c"), b"c", 8, 5),
            Err("CAPACITY")
        );
        assert_eq!((s.used(), s.staged()), (5, 3));
        assert_eq!(s.read("a", 1, 0, 4).unwrap(), b"keep");
        s.delete("b", 1).unwrap();
        assert_eq!(s.write(last, b"t", 8, 6), published(2, 4));
        assert_eq!((s.used(), s.staged()), (4, 0));
        let edit = Write {
            generation: 2,
            ..patch(2, b"am")
        };
        assert_eq!(s.write(edit, b"am", 5, 7), Err("CAPACITY"));
        assert_eq!(s.read("a", 2, 0, 4).unwrap(), b"test");
        assert_eq!(s.write(edit, b"am", 6, 8), published(3, 4));
        assert_eq!(s.read("a", 3, 0, 4).unwrap(), b"team");
    }

    #[test]
    fn expiry_releases_only_idle_uploads_and_preserves_committed_bytes() {
        let mut s = seeded(b"old");
        let b = create("b", "new", b"abc");
        let replace = put(b"xy");
        assert_eq!(s.write(part(replace, 0, b"x"), b"x", 6, 10), pending(1));
        assert_eq!(s.write(part(b, 0, b"a"), b"a", 6, 10), pending(1));
        s.expire(0);
        assert_eq!(s.write(part(b, 1, b"b"), b"b", 6, 30_009), pending(2));
        assert_eq!(
            s.write(part(replace, 1, b"y"), b"y", 6, 30_009),
            Err("CAPACITY")
        );
        s.expire(30_010);
        assert_eq!((s.used(), s.staged()), (3, 2));
        assert_eq!(s.read("a", 1, 0, 3).unwrap(), b"old");
        assert_eq!(
            s.write(part(replace, 1, b"y"), b"y", 6, 30_011),
            Err("CONFLICT")
        );
        s.delete("a", 1).unwrap();
        s.expire(60_008);
        assert_eq!(s.staged(), 2);
        assert_eq!(
            s.write(create("b", "new", b"new"), b"new", 3, 60_009),
            published(1, 3)
        );
        assert_eq!(s.staged(), 0);
    }

    #[test]
    fn deleted_ids_are_unavailable_for_the_lifetime_of_the_allocation() {
        let mut s = ObjectStore::default();
        let req = create("a", "init", b"a");
        assert_eq!(
            s.write(
                Write {
                    generation: 1,
                    ..req
                },
                b"a",
                2,
                0
            ),
            Err("STALE")
        );
        assert_eq!(s.write(req, b"a", 2, 0), published(1, 1));
        let req = create("a", "init", b"b");
        assert_eq!(s.write(req, b"b", 2, 0), Err("CONFLICT"));
        s.delete("a", 1).unwrap();
        assert_eq!(s.used(), 0);
        assert_eq!(s.metadata("a"), Err("NOT_FOUND"));
        assert_eq!(s.read("a", 1, 0, 1), Err("NOT_FOUND"));
        assert_eq!(s.delete("a", 1), Err("NOT_FOUND"));
        assert_eq!(s.write(put(b"b"), b"b", 1, 0), Err("NOT_FOUND"));
        assert_eq!(s.write(patch(0, b"b"), b"b", 1, 0), Err("NOT_FOUND"));
        s.expire(u64::MAX);
        assert_eq!(s.write(req, b"b", 1, u64::MAX), Err("CONFLICT"));
        drop(s);
        let mut next = ObjectStore::default();
        assert_eq!(next.write(req, b"b", 1, 0), published(1, 1));
    }

    #[test]
    fn live_pending_and_deleted_ids_share_a_bounded_table() {
        // Exercise the absolute ID ceiling with ample payload quota.
        let quota = MAX_OBJECT;
        let mut s = seeded(b"a");
        for i in 0..MAX_IDS - 2 {
            let id = i.to_string();
            s.write(create(&id, "init", b"x"), b"x", quota, 0).unwrap();
            s.delete(&id, 1).unwrap();
        }
        let b = create("b", "two", b"bb");
        assert_eq!(s.write(part(b, 0, b"b"), b"b", quota, 0), pending(1));
        let c = create("c", "three", b"c");
        assert_eq!(s.write(c, b"c", quota, 0), Err("CAPACITY"));
        assert_eq!(s.write(put(b"y"), b"y", quota, 0), published(2, 1));
        s.expire(IDLE_MS);
        assert_eq!(s.write(c, b"c", quota, IDLE_MS), published(1, 1));
    }

    #[test]
    fn validates_identifiers_operations_and_non_patch_offsets() {
        let mut s = ObjectStore::default();
        for bad in ["", "a.b", "a/b", "a b", "\0", "é", &"x".repeat(65)] {
            assert_eq!(s.metadata(bad), Err("INVALID"));
            assert_eq!(s.read(bad, 1, 0, 1), Err("INVALID"));
            assert_eq!(s.delete(bad, 1), Err("INVALID"));
            assert_eq!(s.write(create(bad, "u", b"x"), b"x", 2, 0), Err("INVALID"));
            assert_eq!(s.write(create("a", bad, b"x"), b"x", 2, 0), Err("INVALID"));
        }
        let id = "Aa0_-Z9_".repeat(8);
        let req = create(&id, &id, b"x");
        for bad in [
            Write {
                op: "append",
                ..req
            },
            Write { offset: 1, ..req },
            Write {
                offset: 1,
                ..put(b"x")
            },
        ] {
            assert_eq!(s.write(bad, b"x", 2, 0), Err("INVALID"));
        }
        assert_eq!(s.write(req, b"x", 1, 0), published(1, 1));
        assert_eq!(s.metadata(&id), Ok((1, 1)));
    }

    #[test]
    fn sizes_and_ranges_are_checked_before_any_staging() {
        let mut s = seeded(b"ab");
        let too_big = MAX_CHUNK as u64 + 1;
        let declared = |total_bytes| Write {
            total_bytes,
            ..put(b"x")
        };
        assert_eq!(s.write(put(b"x"), b"", u64::MAX, 0), Err("INVALID"));
        assert_eq!(
            s.write(declared(too_big), &vec![0; MAX_CHUNK + 1], u64::MAX, 0),
            Err("TOO_LARGE")
        );
        assert_eq!(s.write(declared(0), b"x", u64::MAX, 0), Err("INVALID"));
        for size in [MAX_OBJECT + 1, u64::MAX] {
            assert_eq!(s.write(declared(size), b"x", u64::MAX, 0), Err("TOO_LARGE"));
        }
        for bad in [
            at(declared(2), 2),
            at(declared(2), u64::MAX),
            patch(1, b"xy"),
            patch(u64::MAX, b"xy"),
        ] {
            assert_eq!(s.write(bad, b"x", u64::MAX, 0), Err("INVALID"));
        }
        assert_eq!(s.read("a", 1, 0, 0), Err("INVALID"));
        assert_eq!(s.read("a", 1, 0, too_big), Err("TOO_LARGE"));
        assert_eq!(s.read("a", 1, 1, 2), Err("INVALID"));
        assert_eq!(s.read("a", 1, u64::MAX, 1), Err("INVALID"));
        assert_eq!((s.used(), s.staged()), (2, 0));
        assert_eq!(s.read("a", 1, 0, 2).unwrap(), b"ab");
    }

    #[test]
    fn tiny_chunks_do_not_allocate_the_declared_object_or_one_page_per_chunk() {
        let mut s = ObjectStore::default();
        let req = Write {
            total_bytes: MAX_OBJECT,
            ..create("a", "init", b"x")
        };
        for i in 0..1024 {
            assert_eq!(s.write(at(req, i), b"x", MAX_OBJECT, i), pending(i + 1));
        }
        let pages = &s.uploads[&Id::parse("init").unwrap()].data.pages;
        assert_eq!(pages.len(), 1);
        assert!(pages[0].capacity() < MAX_CHUNK);
        assert_eq!((s.used(), s.staged()), (0, 1024));
    }

    #[test]
    fn exhausted_generation_cannot_wrap_or_stage_more_data() {
        let mut s = seeded(b"a");
        let slot = s.slots.get_mut(&Id::parse("a").unwrap()).unwrap();
        slot.current.as_mut().unwrap().generation = u64::MAX;
        let req = Write {
            generation: u64::MAX,
            ..part(put(b"xy"), 0, b"x")
        };
        assert_eq!(s.write(req, b"x", 3, 0), Err("CAPACITY"));
        assert_eq!(s.read("a", u64::MAX, 0, 1).unwrap(), b"a");
        assert_eq!(s.staged(), 0);
    }
}
