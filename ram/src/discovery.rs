//! Fresh host telemetry and admission limits for the RAM engine.

use serde::Serialize;
use std::time::{SystemTime, UNIX_EPOCH};

#[cfg(any(target_os = "linux", test))]
mod linux;
#[cfg(target_os = "macos")]
mod macos;
#[cfg(target_os = "windows")]
mod windows;

#[cfg(target_os = "linux")]
use linux::sample;
#[cfg(target_os = "macos")]
use macos::sample;
#[cfg(target_os = "windows")]
use windows::sample;
#[cfg(not(any(target_os = "linux", target_os = "macos", target_os = "windows")))]
fn sample() -> Option<Sample> {
    None
}

// Extra headroom beyond the owner's floor for transient IPC and runtime allocations.
const RUNTIME_RESERVE: u64 = 32 * 1024 * 1024;

/// Both owner limits must be positive to enable contributions. Percentages are 0..=100.
#[derive(Clone, Copy, Debug, Default)]
pub struct Policy {
    pub capacity_bytes: u64,
    pub min_free_bytes: u64,
    pub max_percent: u64,
    pub max_pressure_pct: u64,
}

/// Byte counts are physical host observations unless they refer to engine accounting.
#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Telemetry {
    pub capacity_bytes: u64,
    pub reserved_bytes: u64,
    pub used_bytes: u64,
    pub staged_bytes: u64,
    /// Additional workload budget after outstanding promises, before sharing limits.
    pub host_headroom_bytes: u64,
    /// Safe additional reservations at the instant of this sample.
    pub contributable_bytes: u64,
    pub total_bytes: u64,
    pub available_bytes: u64,
    pub host_used_bytes: u64,
    pub swap_used_bytes: Option<u64>,
    pub pressure_pct: u64,
    pub pressure: bool,
    /// Milliseconds since the Unix epoch.
    pub sampled_at: u64,
    pub platform: String,
    pub arch: String,
}

#[derive(Debug, Default)]
struct Pool {
    total: u64,
    available: u64,
}

impl Pool {
    fn pressure_pct(&self) -> u64 {
        if self.total == 0 || self.available > self.total {
            return 100;
        }
        (u128::from(self.total - self.available) * 100 / u128::from(self.total)) as u64
    }

    fn budget(&self, policy: &Policy) -> Option<u64> {
        let used = self.total.checked_sub(self.available)?;
        // Stay strictly below the threshold, including after the proposed reservation.
        let threshold = u128::from(self.total) * u128::from(policy.max_pressure_pct);
        let last_safe = u64::try_from(threshold.checked_sub(1)? / 100).ok()?;
        let free = self.available.checked_sub(policy.min_free_bytes)?;
        free.min(last_safe.checked_sub(used)?)
            .checked_sub(RUNTIME_RESERVE)
    }
}

#[derive(Debug, Default)]
struct Sample {
    physical: Pool,
    limits: Vec<Pool>,
    swap_used: Option<u64>,
}

impl Sample {
    fn new(total: u64, available: u64, swap_used: Option<u64>) -> Self {
        Self {
            physical: Pool { total, available },
            limits: Vec::new(),
            swap_used,
        }
    }

    fn constrain(&mut self, total: u64, available: u64) {
        self.limits.push(Pool { total, available });
    }

    fn pools(&self) -> impl Iterator<Item = &Pool> {
        std::iter::once(&self.physical).chain(&self.limits)
    }
}

impl Policy {
    /// `reserved` includes both `used` and `staged`, which are disjoint backed bytes.
    /// A failed sample or inconsistent accounting always blocks new contributions.
    pub fn report(&self, reserved: u64, used: u64, staged: u64) -> Telemetry {
        let host = sample().unwrap_or_default();
        let now = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .ok()
            .and_then(|d| u64::try_from(d.as_millis()).ok())
            .unwrap_or(0);
        self.evaluate(host, now, reserved, used, staged)
    }

    fn evaluate(&self, host: Sample, now: u64, reserved: u64, used: u64, staged: u64) -> Telemetry {
        let Pool { total, available } = host.physical;
        let capacity = if self.max_percent <= 100 && available <= total {
            let fraction = (u128::from(total) * u128::from(self.max_percent) / 100) as u64;
            self.capacity_bytes.min(fraction)
        } else {
            0
        };
        let headroom = (|| {
            if now == 0 || self.max_percent > 100 || self.max_pressure_pct > 100 {
                return None;
            }
            let mut budget = host.physical.budget(self)?;
            for limit in &host.limits {
                budget = budget.min(limit.budget(self)?);
            }
            // Backed bytes already reduce OS availability. Only outstanding promises
            // reduce headroom again; the owner cap applies to the whole reservation.
            let unbacked = reserved.checked_sub(used)?.checked_sub(staged)?;
            budget.checked_sub(unbacked)
        })();
        let host_headroom_bytes = headroom.unwrap_or(0);
        Telemetry {
            capacity_bytes: capacity,
            reserved_bytes: reserved,
            used_bytes: used,
            staged_bytes: staged,
            host_headroom_bytes,
            contributable_bytes: capacity.saturating_sub(reserved).min(host_headroom_bytes),
            total_bytes: total,
            available_bytes: available,
            host_used_bytes: total.saturating_sub(available),
            swap_used_bytes: host.swap_used,
            pressure_pct: host.pools().map(Pool::pressure_pct).max().unwrap_or(100),
            pressure: headroom.is_none(),
            sampled_at: now,
            platform: std::env::consts::OS.into(),
            arch: std::env::consts::ARCH.into(),
        }
    }
}

#[cfg(test)]
mod tests;
