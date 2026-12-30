use super::Sample;
use std::io;

#[cfg(target_os = "linux")]
pub(super) fn sample() -> Option<Sample> {
    sample_with(|path| std::fs::read_to_string(path))
}

type Reader<'a> = dyn Fn(&str) -> io::Result<String> + 'a;

pub(super) fn sample_with(read: impl Fn(&str) -> io::Result<String>) -> Option<Sample> {
    let info = read("/proc/meminfo").ok()?;
    let bytes = |name: &str| {
        let mut field = info
            .lines()
            .find_map(|s| s.strip_prefix(name))?
            .split_whitespace();
        let value = field.next()?.parse::<u64>().ok()?;
        (field.next() == Some("kB") && field.next().is_none()).then_some(())?;
        value.checked_mul(1024)
    };
    let swap = bytes("SwapTotal:").and_then(|n| n.checked_sub(bytes("SwapFree:")?));
    let mut sample = Sample::new(bytes("MemTotal:")?, bytes("MemAvailable:")?, swap);
    if cgroup_limits(&mut sample, &read).is_none() {
        // Keep host observations, but do not advertise unknown process headroom.
        sample.constrain(0, 0);
    }
    Some(sample)
}

fn cgroup_limits(sample: &mut Sample, read: &Reader<'_>) -> Option<()> {
    let membership = read("/proc/self/cgroup").ok()?;
    let mut unified = None;
    let mut memory = None;
    for line in membership.lines() {
        let mut fields = line.splitn(3, ':');
        let id = fields.next()?.parse::<u32>().ok()?;
        let controllers = fields.next()?;
        let path = fields.next()?;
        if id == 0 && controllers.is_empty() {
            unified = Some(path);
        } else if controllers.split(',').any(|c| c == "memory") {
            memory = Some(path);
        }
    }
    // On hybrid hosts a controller can be active in just one hierarchy.
    let Some(member) = memory.or(unified) else {
        return (!membership.is_empty()).then_some(());
    };
    let v2 = memory.is_none();
    let mounts = read("/proc/self/mountinfo").ok()?;
    let mut matched = false;
    for line in mounts.lines() {
        let (left, right) = line.split_once(" - ")?;
        let mut fs = right.split_whitespace();
        if fs.next()? != if v2 { "cgroup2" } else { "cgroup" } {
            continue;
        }
        if !v2 && !fs.nth(1)?.split(',').any(|c| c == "memory") {
            continue;
        }
        let mut fields = left.split_whitespace();
        let root = fields.nth(3)?;
        let mount = fields.next()?;
        // Never guess at escaped paths or follow a namespace-relative '../' path.
        for path in [member, root, mount] {
            if !path.starts_with('/')
                || path.contains('\\')
                || path.split('/').any(|s| matches!(s, "." | ".."))
            {
                return None;
            }
        }
        let Some(mut suffix) = member.strip_prefix(root.trim_end_matches('/')) else {
            continue;
        };
        if !suffix.is_empty() && !suffix.starts_with('/') {
            continue;
        }
        // A subtree bind can hide constrained ancestors visible through another
        // mount. Check every mapping; admission takes the minimum across pools.
        suffix = suffix.trim_end_matches('/');
        loop {
            let dir = format!("{mount}{suffix}");
            if v2 {
                v2_limit(sample, read, &dir, root == "/" && suffix.is_empty())?;
            } else {
                v1_limit(sample, read, &dir)?;
            }
            if suffix.is_empty() {
                break;
            }
            suffix = suffix.rsplit_once('/')?.0;
        }
        matched = true;
    }
    matched.then_some(())
}

fn number(value: &str) -> Option<u64> {
    value.trim().parse().ok()
}

fn v2_limit(sample: &mut Sample, read: &Reader<'_>, dir: &str, root: bool) -> Option<()> {
    let max = match read(&format!("{dir}/memory.max")) {
        Ok(max) => max,
        Err(e) if e.kind() == io::ErrorKind::NotFound => {
            // A real v2 root and children without a delegated memory controller
            // have no local memory.max. Require proof this is a cgroup directory.
            let controllers = read(&format!("{dir}/cgroup.controllers")).ok()?;
            return (root || !controllers.split_whitespace().any(|s| s == "memory")).then_some(());
        }
        Err(_) => return None,
    };
    let high = read(&format!("{dir}/memory.high")).ok()?;
    let limit = |s: &str| match s.trim() {
        "max" => Some(u64::MAX),
        _ => number(s),
    };
    let limit = limit(&max)?.min(limit(&high)?);
    if limit != u64::MAX {
        let usage = number(&read(&format!("{dir}/memory.current")).ok()?)?;
        sample.constrain(limit, limit.saturating_sub(usage));
    }
    Some(())
}

fn v1_limit(sample: &mut Sample, read: &Reader<'_>, dir: &str) -> Option<()> {
    for name in ["memory", "memory.memsw"] {
        let limit = match read(&format!("{dir}/{name}.limit_in_bytes")) {
            Ok(value) => number(&value)?,
            Err(e) if name == "memory.memsw" && e.kind() == io::ErrorKind::NotFound => continue,
            Err(_) => return None,
        };
        let usage = number(&read(&format!("{dir}/{name}.usage_in_bytes")).ok()?)?;
        sample.constrain(limit, limit.saturating_sub(usage));
    }
    Some(())
}
