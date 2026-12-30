use super::*;
use std::io;

const MIB: u64 = 1024 * 1024;
const POLICY: Policy = Policy {
    capacity_bytes: 1000 * MIB,
    min_free_bytes: 100 * MIB,
    max_percent: 100,
    max_pressure_pct: 95,
};

fn host() -> Sample {
    Sample::new(1000 * MIB, 500 * MIB, None)
}

fn blocked(report: Telemetry) {
    assert!(report.pressure, "{report:?}");
    assert_eq!(report.contributable_bytes, 0);
    assert_eq!(report.host_headroom_bytes, 0);
}

#[test]
fn mixed_workload_headroom_survives_small_full_and_reduced_sharing_caps() {
    for (cap_mib, offer_mib) in [(9, 1), (8, 0), (4, 0), (0, 0)] {
        let policy = Policy {
            capacity_bytes: cap_mib * MIB,
            ..POLICY
        };
        let mut sample = host();
        sample.constrain(600 * MIB, 400 * MIB);
        let report = policy.evaluate(sample, 1, 8 * MIB, 3 * MIB, MIB);
        assert!(!report.pressure);
        // The tighter pool leaves 400 - 100 - 32 - (8 - 3 - 1) MiB.
        assert_eq!(report.host_headroom_bytes, 264 * MIB);
        assert_eq!(report.contributable_bytes, offer_mib * MIB);
        let json = serde_json::to_value(report).unwrap();
        assert_eq!(json["hostHeadroomBytes"], 264 * MIB);
    }
}

#[test]
fn owner_cap_charges_every_reservation_once() {
    for (capacity_bytes, max_percent, expected) in [
        (0, 100, 0),
        (1000 * MIB, 0, 0),
        (200 * MIB, 30, 200 * MIB),
        (400 * MIB, 30, 300 * MIB),
    ] {
        let policy = Policy {
            capacity_bytes,
            max_percent,
            ..POLICY
        };
        let reserved = expected / 2;
        let report = policy.evaluate(host(), 1, reserved, reserved / 2, 0);
        assert_eq!(report.capacity_bytes, expected);
        assert_eq!(report.contributable_bytes, expected - reserved);
        assert_eq!(report.host_headroom_bytes, 368 * MIB - reserved / 2);
    }
    let full = POLICY.evaluate(host(), 1, 1000 * MIB, 1000 * MIB, 0);
    assert!(!full.pressure);
    assert_eq!(full.contributable_bytes, 0);
}

#[test]
fn materializing_promises_does_not_charge_physical_memory_twice() {
    let before = POLICY.evaluate(host(), 1, 200 * MIB, 120 * MIB, 30 * MIB);
    // 500 available - 100 host floor - 32 transient margin - 50 still unbacked.
    assert_eq!(before.contributable_bytes, 318 * MIB);
    let after = Sample::new(1000 * MIB, 450 * MIB, None);
    let after = POLICY.evaluate(after, 2, 200 * MIB, 120 * MIB, 80 * MIB);
    assert_eq!(before.contributable_bytes, after.contributable_bytes);
    assert_eq!(before.host_headroom_bytes, 318 * MIB);
    assert_eq!(after.host_headroom_bytes, before.host_headroom_bytes);
    blocked(POLICY.evaluate(host(), 1, 369 * MIB, 0, 0));
}

#[test]
fn other_pools_can_block_admission_without_rewriting_physical_telemetry() {
    let mut sample = host();
    sample.constrain(5000 * MIB, 250 * MIB);
    let report = POLICY.evaluate(sample, 1, 0, 0, 0);
    assert_eq!(report.total_bytes, 1000 * MIB);
    assert_eq!(report.host_used_bytes, 500 * MIB);
    assert_eq!(report.available_bytes, 500 * MIB);
    assert_eq!(report.pressure_pct, 95);
    blocked(report);
}

#[test]
fn admission_preserves_strict_pressure_threshold_and_transient_margin() {
    let policy = Policy {
        min_free_bytes: 0,
        max_pressure_pct: 80,
        ..POLICY
    };
    let sample = || Sample::new(1000 * MIB, 300 * MIB, None);
    let report = policy.evaluate(sample(), 1, 0, 0, 0);
    assert_eq!(report.pressure_pct, 70);
    assert_eq!(report.contributable_bytes, 68 * MIB - 1);
    let exact = policy.evaluate(sample(), 1, report.contributable_bytes, 0, 0);
    assert!(!exact.pressure);
    assert_eq!(exact.host_headroom_bytes, 0);
    assert_eq!(exact.contributable_bytes, 0);
    blocked(policy.evaluate(sample(), 1, 68 * MIB, 0, 0));
    blocked(policy.evaluate(Sample::new(1000 * MIB, 199 * MIB, None), 1, 0, 0, 0));
}

#[test]
fn invalid_inputs_fail_closed_without_wrapping() {
    for bad in [
        Sample::default(),
        Sample::new(1, 2, None),
        Sample::new(200 * MIB, 131 * MIB, None),
    ] {
        blocked(POLICY.evaluate(bad, 1, 0, 0, 0));
    }
    for (max_percent, max_pressure_pct) in [(101, 95), (100, 101), (100, 0)] {
        let bad = Policy {
            max_percent,
            max_pressure_pct,
            ..POLICY
        };
        blocked(bad.evaluate(host(), 1, 0, 0, 0));
    }
    blocked(POLICY.evaluate(host(), 0, 0, 0, 0));
    blocked(POLICY.evaluate(host(), 1, 1001 * MIB, 0, 0));
    blocked(POLICY.evaluate(host(), 1, 1, 2, 0));
    blocked(POLICY.evaluate(host(), 1, 2, 1, 2));
    let huge = || Sample::new(u64::MAX, u64::MAX, None);
    let mut policy = Policy {
        capacity_bytes: u64::MAX,
        max_percent: 50,
        ..POLICY
    };
    let report = policy.evaluate(huge(), 1, 0, 0, 0);
    assert_eq!(report.contributable_bytes, u64::MAX / 2);
    let threshold = (u128::from(u64::MAX) * 95 - 1) / 100;
    assert_eq!(report.host_headroom_bytes, threshold as u64 - 32 * MIB);
    policy.max_percent = 100;
    blocked(policy.evaluate(huge(), 1, u64::MAX, u64::MAX, 1));
    policy.min_free_bytes = u64::MAX;
    blocked(policy.evaluate(huge(), 1, 0, 0, 0));
}

const INFO: &str = "MemTotal: 2097152 kB\nMemAvailable: 1572864 kB\nMemFree: 1 kB\n\
                    SwapTotal: 131072 kB\nSwapFree: 32768 kB\n";
const V2: &str = "29 28 0:29 / /cg rw - cgroup2 cgroup rw";

fn linux_host(files: &[(&str, &str)]) -> Option<Sample> {
    linux::sample_with(|path| {
        files
            .iter()
            .find(|(key, _)| *key == path)
            .map(|(_, value)| value.to_string())
            .ok_or_else(|| io::ErrorKind::NotFound.into())
    })
}

#[test]
fn linux_unlimited_child_is_constrained_by_parent_high_watermark() {
    let sample = linux_host(&[
        ("/proc/meminfo", INFO),
        ("/proc/self/cgroup", "0::/service/worker"),
        ("/proc/self/mountinfo", V2),
        ("/cg/service/worker/memory.max", "max\n"),
        ("/cg/service/worker/memory.high", "max\n"),
        ("/cg/service/memory.max", "1073741824"),
        ("/cg/service/memory.high", "536870912"),
        ("/cg/service/memory.current", "268435456"),
        ("/cg/cgroup.controllers", "cpu memory"),
    ])
    .unwrap();
    let report = POLICY.evaluate(sample, 1, 0, 0, 0);
    assert_eq!(report.total_bytes, 2048 * MIB);
    assert_eq!(report.available_bytes, 1536 * MIB);
    assert_eq!(report.swap_used_bytes, Some(96 * MIB));
    assert_eq!(report.pressure_pct, 50);
    assert_eq!(report.contributable_bytes, 124 * MIB);
}

#[test]
fn linux_subtree_bind_cannot_hide_a_stricter_parent_in_either_mount_order() {
    for (membership, fs) in [
        ("0::/tenant/worker", "cgroup2 cgroup rw"),
        ("4:memory:/tenant/worker", "cgroup cgroup rw,memory"),
    ] {
        let bind = format!("30 28 0:29 /tenant/worker /bind rw - {fs}");
        let broad = format!("29 28 0:29 /tenant /cg rw - {fs}");
        for mounts in [format!("{bind}\n{broad}"), format!("{broad}\n{bind}")] {
            let mut files = vec![
                ("/proc/meminfo", INFO),
                ("/proc/self/cgroup", membership),
                ("/proc/self/mountinfo", mounts.as_str()),
                ("/bind/memory.max", "max"),
                ("/bind/memory.high", "max"),
                ("/cg/worker/memory.max", "max"),
                ("/cg/worker/memory.high", "max"),
                ("/bind/memory.limit_in_bytes", "2147483648"),
                ("/bind/memory.usage_in_bytes", "0"),
                ("/cg/worker/memory.limit_in_bytes", "2147483648"),
                ("/cg/worker/memory.usage_in_bytes", "0"),
                ("/cg/memory.max", "536870912"),
                ("/cg/memory.high", "max"),
                ("/cg/memory.limit_in_bytes", "536870912"),
            ];
            // A readable child alone cannot establish the parent's headroom.
            blocked(POLICY.evaluate(linux_host(&files).unwrap(), 1, 0, 0, 0));
            files.push(("/cg/memory.current", "268435456"));
            files.push(("/cg/memory.usage_in_bytes", "268435456"));
            let report = POLICY.evaluate(linux_host(&files).unwrap(), 1, 0, 0, 0);
            assert_eq!(report.pressure_pct, 50);
            assert_eq!(report.contributable_bytes, 124 * MIB);
        }
    }
}

#[test]
fn linux_v2_finite_max_at_container_root_can_block_a_healthy_host() {
    let sample = linux_host(&[
        ("/proc/meminfo", INFO),
        ("/proc/self/cgroup", "0::/"),
        ("/proc/self/mountinfo", V2),
        ("/cg/memory.max", "536870912"),
        ("/cg/memory.high", "max"),
        ("/cg/memory.current", "536870913"),
    ])
    .unwrap();
    let report = POLICY.evaluate(sample, 1, 0, 0, 0);
    assert_eq!(report.pressure_pct, 100);
    assert_eq!(report.available_bytes, 1536 * MIB);
    blocked(report);
}

#[test]
fn linux_hybrid_uses_v1_memory_mount_and_optional_memsw_limit() {
    let mut files = vec![
        ("/proc/meminfo", INFO),
        ("/proc/self/cgroup", "0::/\n4:memory:/tenant"),
        (
            "/proc/self/mountinfo",
            "3 2 0:9 /tenant /cg rw - cgroup cgroup rw,memory",
        ),
        ("/cg/memory.limit_in_bytes", "1073741824"),
        ("/cg/memory.usage_in_bytes", "805306368"),
    ];
    let report = POLICY.evaluate(linux_host(&files).unwrap(), 1, 0, 0, 0);
    assert_eq!(report.pressure_pct, 75);
    assert_eq!(report.contributable_bytes, 124 * MIB);
    files.push(("/cg/memory.memsw.limit_in_bytes", "1073741824"));
    files.push(("/cg/memory.memsw.usage_in_bytes", "1073741825"));
    blocked(POLICY.evaluate(linux_host(&files).unwrap(), 1, 0, 0, 0));
}

#[test]
fn linux_unreliable_measurements_never_enable_admission() {
    for bad in [
        "MemTotal: 10 kB\nMemFree: 5 kB",
        "MemTotal: 10 MB\nMemAvailable: 5 kB",
        "MemTotal: 18446744073709551615 kB\nMemAvailable: 1 kB",
    ] {
        assert!(linux_host(&[("/proc/meminfo", bad)]).is_none());
    }
    for member in ["0::/worker", "0::/../worker", "invalid"] {
        let sample = linux_host(&[
            ("/proc/meminfo", INFO),
            ("/proc/self/cgroup", member),
            ("/proc/self/mountinfo", V2),
            ("/cg/worker/memory.max", "1073741824"),
            ("/cg/worker/memory.high", "max"),
            ("/cg/cgroup.controllers", "memory"),
        ])
        .unwrap();
        blocked(POLICY.evaluate(sample, 1, 0, 0, 0));
    }
}
