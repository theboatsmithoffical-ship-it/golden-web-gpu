use gw_ram_engine::discovery::{Policy, Telemetry};

#[test]
fn live_report_has_consistent_host_counts_and_camel_case_wire_fields() {
    let policy = Policy {
        capacity_bytes: 64 * 1024 * 1024,
        min_free_bytes: 512 * 1024 * 1024,
        max_percent: 10,
        max_pressure_pct: 85,
    };
    // Sampling alone never reserves or allocates payload memory.
    let t: Telemetry = policy.report(0, 0, 0);
    assert!(t.sampled_at > 0);
    assert_eq!(t.platform, std::env::consts::OS);
    assert_eq!(t.arch, std::env::consts::ARCH);
    assert_eq!(t.total_bytes, t.available_bytes + t.host_used_bytes);
    assert!(t.capacity_bytes <= policy.capacity_bytes);
    assert!(t.contributable_bytes <= t.capacity_bytes);
    assert!(t.pressure_pct <= 100);
    if t.total_bytes == 0 || t.pressure_pct >= policy.max_pressure_pct {
        assert!(t.pressure);
    }
    if t.pressure {
        assert_eq!(t.contributable_bytes, 0);
    }

    let json = serde_json::to_value(t.clone()).unwrap();
    for key in [
        "capacityBytes",
        "reservedBytes",
        "usedBytes",
        "stagedBytes",
        "contributableBytes",
        "totalBytes",
        "availableBytes",
        "hostUsedBytes",
        "pressurePct",
        "sampledAt",
    ] {
        assert!(json[key].is_u64(), "missing integer {key}: {t:?}");
    }
    assert_eq!(json["pressure"], t.pressure);
    assert_eq!(json["platform"], t.platform);
    assert_eq!(json["arch"], t.arch);
    assert!(json.get("swapUsedBytes").is_some());
    #[cfg(target_os = "windows")]
    {
        assert!(t.total_bytes > 0, "GlobalMemoryStatusEx failed");
        assert!(json["swapUsedBytes"].is_null());
    }
}

#[test]
fn public_api_blocks_disabled_and_inconsistent_requests() {
    let off = Policy::default().report(0, 0, 0);
    assert_eq!((off.capacity_bytes, off.contributable_bytes), (0, 0));
    let policy = Policy {
        capacity_bytes: u64::MAX,
        min_free_bytes: 0,
        max_percent: 100,
        max_pressure_pct: 100,
    };
    let invalid = policy.report(1024, 1024, 1);
    assert_eq!(invalid.reserved_bytes, 1024);
    assert_eq!(invalid.used_bytes, 1024);
    assert_eq!(invalid.staged_bytes, 1);
    assert!(invalid.pressure);
    assert_eq!(invalid.contributable_bytes, 0);
}
