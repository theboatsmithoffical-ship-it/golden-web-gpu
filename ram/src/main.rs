mod frame;
mod leases;
mod objects;
mod runtime;

use std::collections::HashSet;
use std::ffi::OsString;
use std::io::{self, Write};
use std::process::ExitCode;
use std::sync::mpsc::{sync_channel, Receiver, RecvTimeoutError, SyncSender};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use gw_ram_engine::discovery::Policy;

use frame::Frame;
use runtime::{Engine, MAX_SAFE};

struct Config {
    boot_id: String,
    policy: Policy,
    max_allocations: u64,
    max_lifetime_ms: u64,
    diagnose: bool,
}

fn uuid(value: &str) -> bool {
    value.len() == 36
        && value.bytes().enumerate().all(|(i, c)| match i {
            8 | 13 | 18 | 23 => c == b'-',
            _ => c.is_ascii_hexdigit(),
        })
}

impl Config {
    fn parse(mut args: impl Iterator<Item = OsString>) -> Option<Self> {
        let mut config = Self {
            boot_id: String::new(),
            policy: Policy {
                capacity_bytes: 0,
                min_free_bytes: 512 << 20,
                max_percent: 25,
                max_pressure_pct: 90,
            },
            max_allocations: 128,
            max_lifetime_ms: 3_600_000,
            diagnose: false,
        };
        let mut seen = HashSet::new();
        while let Some(flag) = args.next() {
            let flag = flag.into_string().ok()?;
            if !seen.insert(flag.clone()) {
                return None;
            }
            if flag == "--diagnose" {
                config.diagnose = true;
                continue;
            }
            let value = args.next()?.into_string().ok()?;
            if flag == "--boot-id" && uuid(&value) {
                config.boot_id = value;
                continue;
            }
            if !value.bytes().all(|c| c.is_ascii_digit()) {
                return None;
            }
            let n = value.parse::<u64>().ok().filter(|&n| n <= MAX_SAFE)?;
            match flag.as_str() {
                "--capacity-bytes" if n > 0 => config.policy.capacity_bytes = n,
                "--min-free-bytes" => config.policy.min_free_bytes = n,
                "--max-percent" if (1..=100).contains(&n) => config.policy.max_percent = n,
                "--max-pressure-pct" if (1..=100).contains(&n) => {
                    config.policy.max_pressure_pct = n
                }
                "--max-allocations" if n > 0 => config.max_allocations = n,
                "--max-lifetime-ms" if n >= 1000 => config.max_lifetime_ms = n,
                _ => return None,
            }
        }
        if !config.diagnose
            && (config.boot_id.is_empty()
                || config.policy.capacity_bytes == 0
                || !seen.contains("--min-free-bytes"))
        {
            return None;
        }
        Some(config)
    }
}

// Advance from the previous anchor by *at least* monotonic elapsed time.
// A wall-clock jump forward (including suspend) can shorten a lease; a later
// correction cannot freeze the clock or give that time back.
struct Clock {
    anchor: Instant,
    epoch: Duration,
}

impl Clock {
    fn advance(&mut self, now: Instant, wall: Duration) {
        self.epoch = self
            .epoch
            .saturating_add(now.duration_since(self.anchor))
            .max(wall);
        self.anchor = now;
    }

    fn now_ms(&mut self) -> io::Result<u64> {
        let now = Instant::now();
        let wall = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map_err(|_| io::ErrorKind::InvalidData)?;
        self.advance(now, wall);
        let ms = self.epoch.as_millis();
        if ms > u128::from(MAX_SAFE) {
            return Err(io::ErrorKind::InvalidData.into());
        }
        Ok(ms as u64)
    }
}

fn exchange(requests: SyncSender<Frame>, replies: Receiver<Frame>) -> io::Result<()> {
    let mut input = io::stdin().lock();
    while let Some(frame) = Frame::read(&mut input)? {
        requests
            .send(frame)
            .map_err(|_| io::ErrorKind::BrokenPipe)?;
        let reply = replies.recv().map_err(|_| io::ErrorKind::BrokenPipe)?;
        reply.write(&mut io::stdout().lock())?;
    }
    Ok(())
}

fn serve(mut engine: Engine) -> io::Result<()> {
    let mut clock = Clock {
        anchor: Instant::now(),
        epoch: Duration::ZERO,
    };
    // Only the I/O thread can block on a split frame or a full output pipe.
    // It must consume this reply before submitting the next command.
    let (requests, incoming) = sync_channel(0);
    let (outgoing, replies) = sync_channel(1);
    let pipe = std::thread::Builder::new().spawn(move || exchange(requests, replies))?;
    loop {
        match incoming.recv_timeout(Duration::from_millis(250)) {
            Ok(request) => {
                let reply = engine.handle(request, clock.now_ms()?)?;
                outgoing
                    .send(reply)
                    .map_err(|_| io::ErrorKind::BrokenPipe)?;
            }
            Err(RecvTimeoutError::Timeout) => engine.expire(clock.now_ms()?),
            Err(RecvTimeoutError::Disconnected) => {
                return pipe.join().map_err(|_| io::ErrorKind::BrokenPipe)?;
            }
        }
    }
}

fn run(config: Config) -> io::Result<()> {
    if config.diagnose {
        let mut output = io::stdout().lock();
        serde_json::to_writer(&mut output, &config.policy.report(0, 0, 0))
            .map_err(io::Error::other)?;
        writeln!(output)?;
        return output.flush();
    }
    serve(Engine::new(
        config.boot_id,
        config.policy,
        config.max_allocations,
        config.max_lifetime_ms,
    ))
}

fn main() -> ExitCode {
    let Some(config) = Config::parse(std::env::args_os().skip(1)) else {
        eprintln!("gw-ram-engine: invalid configuration");
        return ExitCode::from(2);
    };
    if run(config).is_err() {
        eprintln!("gw-ram-engine: local IPC or clock failure");
        return ExitCode::FAILURE;
    }
    ExitCode::SUCCESS
}

#[cfg(test)]
mod tests {
    use super::*;

    fn parse(args: &str) -> Option<Config> {
        Config::parse(args.split_whitespace().map(OsString::from))
    }

    #[test]
    fn service_requires_explicit_limits_and_unique_valid_flags() {
        const BASE: &str = "--boot-id abcdef12-3456-4321-9876-1234567890ab --capacity-bytes 1024";
        assert!(parse(BASE).is_none());
        assert!(parse("--boot-id invalid --capacity-bytes 1024 --min-free-bytes 1").is_none());
        assert!(parse("--diagnose").unwrap().diagnose);
        let service = format!("{BASE} --min-free-bytes 0");
        assert_eq!(parse(&service).unwrap().policy.capacity_bytes, 1024);
        for invalid in [
            "--capacity-bytes 2",
            "--max-percent 101",
            "--max-pressure-pct -1",
            "--max-allocations 0",
            "--max-lifetime-ms 9007199254740992",
            "--max-lifetime-ms 1e4",
            "--unknown 1",
            "--max-percent",
        ] {
            assert!(
                parse(&format!("{service} {invalid}")).is_none(),
                "{invalid}"
            );
        }
    }

    #[test]
    fn wall_clock_corrections_cannot_delay_expiry() {
        let start = Instant::now();
        let mut clock = Clock {
            anchor: start,
            epoch: Duration::from_secs(100),
        };
        for (elapsed, wall, expected) in [(1, 90, 101), (2, 200, 200), (5, 105, 203)] {
            clock.advance(
                start + Duration::from_secs(elapsed),
                Duration::from_secs(wall),
            );
            assert_eq!(clock.epoch, Duration::from_secs(expected));
        }
    }
}
