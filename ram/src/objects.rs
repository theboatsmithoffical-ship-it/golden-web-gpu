use std::collections::HashMap;
use std::ops::Range;

const MAX_CHUNK: usize = 262_144;
const MAX_OBJECT: u64 = 67_108_864;
const MAX_IDS: usize = 4096;
const IDLE_MS: u64 = 30_000;

#[derive(Clone, Copy, Debug)]
pub struct Write<'a> {
    pub op: &'a str,
    pub object_id: &'a str,
    pub generation: u64,
    pub upload_id: &'a str,
    pub total_bytes: u64,
    pub offset: u64,
    pub chunk_offset: u64,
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
    last_ms: u64,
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
            self.staged -= upload.data.len;
            let id = &upload.plan.object_id;
            if upload.plan.change == Change::Create {
                self.slots.remove(id);
            } else if let Some(slot) = self.slots.get_mut(id) {
                slot.upload_id = None;
            }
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
            out.extend_from_slice(&object.data.pages[page][range]);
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

    fn check_start(&self, plan: Plan) -> Result<(), &'static str> {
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
            if self.slots.len() >= MAX_IDS {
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
        if let Some(upload) = self.uploads.get(&upload_id) {
            if upload.plan != plan || upload.data.len != req.chunk_offset {
                return Err("CONFLICT");
            }
        } else {
            if !first {
                return Err("CONFLICT");
            }
            self.check_start(plan)?;
        }

        // Charge even the publishing chunk alongside all old and staged bytes.
        let generation = req.generation.checked_add(1).ok_or("CAPACITY")?;
        let staged = self.staged.checked_add(len).ok_or("CAPACITY")?;
        if self.used.checked_add(staged).ok_or("CAPACITY")? > quota {
            return Err("CAPACITY");
        }
        let complete = next_offset == req.total_bytes;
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
            Change::Patch(mut offset) => {
                let object = slot.current.as_mut().ok_or("NOT_FOUND")?;
                for page in &upload.data.pages {
                    object.data.overwrite(offset, page);
                    offset += page.len() as u64;
                }
                object.data.overwrite(offset, chunk);
                object.generation = generation;
                object.data.len
            }
            Change::Create | Change::Put => {
                let data = std::mem::take(&mut upload.data);
                if let Some(old) = slot.current.replace(Object { generation, data }) {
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
