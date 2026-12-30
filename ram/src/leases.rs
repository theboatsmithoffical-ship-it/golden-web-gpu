//! All timed operations expire leases first. Call `expire` before using the
//! untimed views if the caller's clock has advanced since the last operation.

use std::collections::HashMap;

const MAX_TTL_MS: u64 = 300_000;
// Keep retired IDs for one full lease window. Bound the combined table so
// every live lease can retire without evicting another ID prematurely.
const EXTRA_RETIRED_SLOTS: u64 = 4096;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Identity<'a> {
    pub allocation_id: &'a str,
    pub principal: &'a str,
    pub job_id: &'a str,
    pub lease_version: u64,
}

impl Identity<'_> {
    fn validate(self) -> Result<(), &'static str> {
        let key = self.allocation_id;
        if matches!(key, "" | "." | "..")
            || key.len() > 128
            || !key
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.'))
        {
            return Err("INVALID");
        }
        for field in [self.principal, self.job_id] {
            if field.is_empty() || field.len() > 256 || !field.bytes().all(|b| b.is_ascii_graphic())
            {
                return Err("INVALID");
            }
        }
        Ok(())
    }
}

struct Allocation<T> {
    data: T,
    bytes: u64,
    expires_at: u64,
    lifetime_end: u64,
}

enum State<T> {
    Live(Box<Allocation<T>>),
    Released(u64),
    Expired(u64),
}

struct Entry<T> {
    principal: Box<str>,
    job_id: Box<str>,
    version: u64,
    state: State<T>,
}

pub struct Leases<T> {
    entries: HashMap<Box<str>, Entry<T>>,
    max_allocations: u64,
    max_lifetime_ms: u64,
    active: u64,
    reserved: u64,
    // Lower bound on the next deadline. Renewals and retirement can only
    // move a deadline later, so only reserve needs to lower this between sweeps.
    next_check: u64,
}

fn valid_expiry(expires_at: u64, now_ms: u64, lifetime_end: u64) -> bool {
    expires_at > now_ms && expires_at - now_ms <= MAX_TTL_MS && expires_at <= lifetime_end
}

impl<T: Default> Leases<T> {
    pub fn new(max_allocations: u64, max_lifetime_ms: u64) -> Self {
        Self {
            entries: HashMap::new(),
            max_allocations,
            max_lifetime_ms,
            active: 0,
            reserved: 0,
            next_check: u64::MAX,
        }
    }

    /// Whether a new lease has a slot, independent of byte headroom.
    pub fn can_reserve(&self) -> bool {
        self.active < self.max_allocations
            && (self.entries.len() as u64)
                < self.max_allocations.saturating_add(EXTRA_RETIRED_SLOTS)
    }

    /// `contributable_bytes` is the remaining headroom after existing reservations.
    pub fn reserve(
        &mut self,
        id: Identity<'_>,
        bytes: u64,
        expires_at: u64,
        now_ms: u64,
        contributable_bytes: u64,
    ) -> Result<(), &'static str> {
        self.expire(now_ms);
        id.validate()?;
        let lifetime_end = now_ms.saturating_add(self.max_lifetime_ms);
        if id.lease_version != 1 || bytes == 0 || !valid_expiry(expires_at, now_ms, lifetime_end) {
            return Err("INVALID");
        }
        if let Some(entry) = self.entries.get(id.allocation_id) {
            return Err(match entry.state {
                State::Live(_) => "CONFLICT",
                _ => "STALE",
            });
        }
        if bytes > contributable_bytes || !self.can_reserve() {
            return Err("CAPACITY");
        }
        let reserved = self.reserved.checked_add(bytes).ok_or("CAPACITY")?;
        self.entries.insert(
            id.allocation_id.into(),
            Entry {
                principal: id.principal.into(),
                job_id: id.job_id.into(),
                version: id.lease_version,
                state: State::Live(Box::new(Allocation {
                    data: T::default(),
                    bytes,
                    expires_at,
                    lifetime_end,
                })),
            },
        );
        self.active += 1;
        self.reserved = reserved;
        self.next_check = self.next_check.min(expires_at);
        Ok(())
    }

    fn authorized(&mut self, id: Identity<'_>, now_ms: u64) -> Result<&mut Entry<T>, &'static str> {
        self.expire(now_ms);
        id.validate()?;
        let entry = self.entries.get_mut(id.allocation_id).ok_or("NOT_FOUND")?;
        if entry.principal.as_ref() != id.principal || entry.job_id.as_ref() != id.job_id {
            return Err("FORBIDDEN");
        }
        if entry.version != id.lease_version {
            return Err("STALE");
        }
        Ok(entry)
    }

    pub fn renew(
        &mut self,
        id: Identity<'_>,
        new_expires_at: u64,
        now_ms: u64,
    ) -> Result<u64, &'static str> {
        let entry = self.authorized(id, now_ms)?;
        let State::Live(lease) = &mut entry.state else {
            return Err("STALE");
        };
        if new_expires_at <= lease.expires_at
            || !valid_expiry(new_expires_at, now_ms, lease.lifetime_end)
        {
            return Err("INVALID");
        }
        entry.version = entry.version.checked_add(1).ok_or("INVALID")?;
        lease.expires_at = new_expires_at;
        Ok(entry.version)
    }

    pub fn release(&mut self, id: Identity<'_>, now_ms: u64) -> Result<(), &'static str> {
        let entry = self.authorized(id, now_ms)?;
        let bytes = match &entry.state {
            State::Live(lease) => lease.bytes,
            State::Released(_) => return Ok(()),
            State::Expired(_) => return Err("STALE"),
        };
        entry.state = State::Released(now_ms);
        self.active -= 1;
        self.reserved -= bytes;
        Ok(())
    }

    pub fn get_mut(
        &mut self,
        id: Identity<'_>,
        now_ms: u64,
    ) -> Result<(&mut T, u64), &'static str> {
        match &mut self.authorized(id, now_ms)?.state {
            State::Live(lease) => Ok((&mut lease.data, lease.bytes)),
            _ => Err("STALE"),
        }
    }

    pub fn expire(&mut self, now_ms: u64) {
        if now_ms < self.next_check {
            return;
        }
        let mut next = u64::MAX;
        self.entries.retain(|_, entry| {
            let retired_at = match &entry.state {
                State::Live(lease) if lease.expires_at > now_ms => {
                    next = next.min(lease.expires_at);
                    return true;
                }
                State::Live(lease) => {
                    self.active -= 1;
                    self.reserved -= lease.bytes;
                    let deadline = lease.expires_at;
                    entry.state = State::Expired(deadline);
                    deadline
                }
                State::Released(at) | State::Expired(at) => *at,
            };
            if now_ms.saturating_sub(retired_at) >= MAX_TTL_MS {
                return false;
            }
            next = next.min(retired_at.saturating_add(MAX_TTL_MS));
            true
        });
        self.next_check = next;
    }

    pub fn reserved(&self) -> u64 {
        self.reserved
    }

    pub fn values_mut(&mut self) -> impl Iterator<Item = &mut T> {
        self.entries
            .values_mut()
            .filter_map(|entry| match &mut entry.state {
                State::Live(lease) => Some(&mut lease.data),
                _ => None,
            })
    }

    pub fn expires_at(&self, allocation_id: &str) -> Option<u64> {
        match &self.entries.get(allocation_id)?.state {
            State::Live(lease) => Some(lease.expires_at),
            _ => None,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::rc::Rc;

    fn id(allocation_id: &str) -> Identity<'_> {
        Identity {
            allocation_id,
            principal: "worker:alice",
            job_id: "job_1",
            lease_version: 1,
        }
    }

    #[test]
    fn ownership_and_duplicate_reserve_protect_live_data() {
        let mut leases = Leases::<u32>::new(1, 100);
        let a = id("a");
        leases.reserve(a, 8, 50, 0, 8).unwrap();
        *leases.get_mut(a, 1).unwrap().0 = 42;
        assert_eq!(leases.reserve(a, 4, 60, 2, 8), Err("CONFLICT"));
        for other in [
            Identity {
                principal: "bob",
                ..a
            },
            Identity {
                job_id: "job_2",
                ..a
            },
        ] {
            assert_eq!(leases.get_mut(other, 3).unwrap_err(), "FORBIDDEN");
            assert_eq!(leases.renew(other, 80, 3), Err("FORBIDDEN"));
            assert_eq!(leases.release(other, 3), Err("FORBIDDEN"));
        }
        assert_eq!(leases.get_mut(id("missing"), 3).unwrap_err(), "NOT_FOUND");
        assert_eq!(leases.reserved(), 8);
        assert_eq!(leases.expires_at("a"), Some(50));
        let (data, bytes) = leases.get_mut(a, 4).unwrap();
        assert_eq!((*data, bytes), (42, 8));
    }

    #[test]
    fn renewal_requires_extension_and_keeps_the_original_lifetime_limit() {
        let mut leases = Leases::<u32>::new(1, 100);
        let a = id("a");
        leases.reserve(a, 1, 50, 10, 1).unwrap();
        *leases.get_mut(a, 10).unwrap().0 = 7;
        for end in [49, 50, 111] {
            assert_eq!(leases.renew(a, end, 40), Err("INVALID"));
        }
        assert_eq!(leases.renew(a, 110, 40), Ok(2));
        assert_eq!(leases.get_mut(a, 50).unwrap_err(), "STALE");
        assert_eq!(leases.renew(a, 111, 50), Err("STALE"));
        assert_eq!(leases.release(a, 50), Err("STALE"));
        let current = Identity {
            lease_version: 2,
            ..a
        };
        assert_eq!(*leases.get_mut(current, 109).unwrap().0, 7);
        assert_eq!(leases.renew(current, 111, 109), Err("INVALID"));
        assert_eq!(leases.renew(current, 111, 110), Err("STALE"));
        assert_eq!(leases.reserved(), 0);
    }

    #[test]
    fn release_is_idempotent_only_for_the_final_owner_and_version() {
        let mut leases = Leases::<Rc<()>>::new(1, 100);
        let a = id("a");
        leases.reserve(a, 4, 30, 0, 4).unwrap();
        let data = Rc::downgrade(leases.get_mut(a, 0).unwrap().0);
        let current = Identity {
            lease_version: leases.renew(a, 40, 1).unwrap(),
            ..a
        };
        leases.release(current, 2).unwrap();
        assert!(data.upgrade().is_none());
        leases.reserve(id("b"), 6, 50, 2, 6).unwrap();
        assert_eq!(leases.release(current, 3), Ok(()));
        assert_eq!(leases.release(a, 3), Err("STALE"));
        assert_eq!(
            leases.release(
                Identity {
                    principal: "bob",
                    ..current
                },
                3
            ),
            Err("FORBIDDEN")
        );
        assert_eq!(leases.get_mut(current, 3).unwrap_err(), "STALE");
        assert_eq!(leases.renew(current, 60, 3), Err("STALE"));
        assert_eq!(leases.reserve(a, 1, 60, 3, 1), Err("STALE"));
        assert_eq!(leases.reserved(), 6);
        assert_eq!(leases.values_mut().count(), 1);
        assert_eq!(leases.expires_at("a"), None);
    }

    #[test]
    fn expiry_drops_data_and_reclaims_capacity_without_a_sweeper() {
        let mut leases = Leases::<Rc<()>>::new(2, 100);
        leases.reserve(id("a"), 6, 90, 0, 10).unwrap();
        leases.reserve(id("b"), 4, 10, 0, 4).unwrap();
        let b = Rc::downgrade(leases.get_mut(id("b"), 9).unwrap().0);
        assert_eq!(leases.get_mut(id("b"), 10).unwrap_err(), "STALE");
        assert!(b.upgrade().is_none());
        assert_eq!(leases.reserved(), 6);
        assert_eq!(leases.expires_at("b"), None);
        assert_eq!(leases.reserve(id("b"), 1, 40, 10, 1), Err("STALE"));
        leases.reserve(id("c"), 4, 20, 10, 4).unwrap();
        leases.reserve(id("d"), 2, 30, 20, 4).unwrap();
        assert_eq!(leases.reserved(), 8);
        assert_eq!(leases.release(id("d"), 30), Err("STALE"));
        leases.expire(90);
        assert_eq!(leases.reserved(), 0);
        assert_eq!(leases.values_mut().count(), 0);
        assert_eq!(leases.get_mut(id("b"), 300_010).unwrap_err(), "NOT_FOUND");
    }

    #[test]
    fn rejects_unsafe_identities_and_invalid_initial_versions() {
        let mut leases = Leases::<()>::new(1, 100);
        for key in ["", "..", "../x", "a\\b", "bad\n", "a b", &"a".repeat(129)] {
            assert_eq!(leases.reserve(id(key), 1, 10, 0, 1), Err("INVALID"));
        }
        let a = id("a");
        for bad in [
            Identity { job_id: "", ..a },
            Identity { principal: "", ..a },
            Identity {
                principal: &"p".repeat(257),
                ..a
            },
            Identity {
                lease_version: 0,
                ..a
            },
            Identity {
                lease_version: 2,
                ..a
            },
        ] {
            assert_eq!(leases.reserve(bad, 1, 10, 0, 1), Err("INVALID"));
        }
        assert_eq!(leases.reserved(), 0);
    }

    #[test]
    fn enforces_local_limits_and_per_lease_ttl() {
        let mut leases = Leases::<()>::new(1, 600_000);
        let a = id("a");
        for end in [9, 10, 300_011] {
            assert_eq!(leases.reserve(a, 1, end, 10, 1), Err("INVALID"));
        }
        assert_eq!(leases.reserve(a, 0, 20, 10, 1), Err("INVALID"));
        assert_eq!(leases.reserve(a, 2, 20, 10, 1), Err("CAPACITY"));
        leases.reserve(a, 1, 300_010, 10, 1).unwrap();
        assert_eq!(leases.reserve(id("b"), 1, 20, 10, 1), Err("CAPACITY"));
        assert_eq!(leases.renew(a, 300_012, 11), Err("INVALID"));
        assert_eq!(leases.renew(a, 300_011, 11), Ok(2));
        let mut short = Leases::<()>::new(1, 5);
        assert_eq!(short.reserve(a, 1, 16, 10, 1), Err("INVALID"));
        let mut disabled = Leases::<()>::new(0, 5);
        assert_eq!(disabled.reserve(a, 1, 15, 10, 1), Err("CAPACITY"));
    }

    #[test]
    fn counters_and_deadlines_do_not_wrap() {
        let mut leases = Leases::<()>::new(u64::MAX, u64::MAX);
        let now = u64::MAX - 10;
        let a = id("a");
        leases.reserve(a, u64::MAX, now + 5, now, u64::MAX).unwrap();
        assert_eq!(
            leases.reserve(id("b"), 1, u64::MAX, now, 1),
            Err("CAPACITY")
        );
        assert_eq!(leases.reserved(), u64::MAX);
        leases.entries.get_mut("a").unwrap().version = u64::MAX;
        let last = Identity {
            lease_version: u64::MAX,
            ..a
        };
        assert_eq!(leases.renew(last, u64::MAX, now), Err("INVALID"));
        assert_eq!(leases.expires_at("a"), Some(now + 5));
        leases.expire(u64::MAX);
        assert_eq!(leases.reserved(), 0);
        assert_eq!(leases.get_mut(last, u64::MAX).unwrap_err(), "STALE");
    }

    #[test]
    fn full_slots_allow_existing_writes_and_reopen_on_release_or_expiry() {
        let mut leases = Leases::<u8>::new(1, 100);
        assert!(leases.can_reserve());
        leases.reserve(id("a"), 1, 50, 0, 10).unwrap();
        assert!(!leases.can_reserve());
        assert_eq!(leases.reserve(id("b"), 1, 60, 1, 9), Err("CAPACITY"));
        *leases.get_mut(id("a"), 1).unwrap().0 = 42;
        assert_eq!(*leases.get_mut(id("a"), 2).unwrap().0, 42);

        leases.release(id("a"), 2).unwrap();
        assert!(leases.can_reserve());
        leases.reserve(id("b"), 1, 60, 2, 10).unwrap();
        leases.expire(59);
        assert!(!leases.can_reserve());
        leases.expire(60);
        assert!(leases.can_reserve());
    }

    #[test]
    fn churn_cannot_evict_an_unexpired_tombstone() {
        let mut leases = Leases::<()>::new(1, 100);
        for n in 0..=EXTRA_RETIRED_SLOTS {
            let key = n.to_string();
            leases.reserve(id(&key), 1, 100, 0, 1).unwrap();
            leases.release(id(&key), 0).unwrap();
        }
        assert_eq!(leases.reserved(), 0);
        assert!(!leases.can_reserve());
        assert_eq!(leases.reserve(id("new"), 1, 100, 0, 1), Err("CAPACITY"));
        assert_eq!(
            leases.reserve(id("0"), 1, 300_001, 299_999, 1),
            Err("STALE")
        );
        assert!(!leases.can_reserve());
        leases.expire(300_000);
        assert!(leases.can_reserve());
        leases.reserve(id("0"), 1, 300_001, 300_000, 1).unwrap();
        assert_eq!(leases.entries.len(), 1);
    }
}
