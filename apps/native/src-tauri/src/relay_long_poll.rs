//! Capability detection for relay long-poll (`?wait=<seconds>`), shared by the Mac and the phone.
//! An old relay ignores `wait` and answers instantly; a long-poll relay holds an empty request
//! until it has something or the wait expires. Repeated instant-empty answers to a `wait`
//! request therefore mean "unsupported": fall back to the 1 s cadence and say so once.
use std::{
    sync::atomic::{AtomicBool, AtomicU32, AtomicU64, Ordering},
    time::{Duration, SystemTime, UNIX_EPOCH},
};
pub const WAIT_SECS: u64 = 25;
const FAST_LIMIT: u32 = 3;
const RETRY_AFTER_SECS: u64 = 600;
/// Name the failure kind of a transport error so "Relay unavailable" messages say what broke.
pub fn transport_kind(e: &reqwest::Error) -> &'static str {
    if e.is_timeout() {
        "timeout"
    } else if e.is_connect() {
        "connect error"
    } else {
        "transport error"
    }
}
pub struct Probe {
    fast: AtomicU32,
    unsupported_at: AtomicU64,
    logged: AtomicBool,
}
fn unix_now() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0)
}
impl Probe {
    pub const fn new() -> Self {
        Self {
            fast: AtomicU32::new(0),
            unsupported_at: AtomicU64::new(0),
            logged: AtomicBool::new(false),
        }
    }
    /// Seconds to ask the relay to hold the request; 0 while a relay is known not to support it
    /// (retried every 10 minutes in case it was upgraded).
    pub fn wait_secs(&self, max: u64) -> u64 {
        self.wait_secs_at(max, unix_now())
    }
    fn wait_secs_at(&self, max: u64, now: u64) -> u64 {
        let at = self.unsupported_at.load(Ordering::Relaxed);
        if at != 0 && now.saturating_sub(at) < RETRY_AFTER_SECS {
            0
        } else {
            max.min(WAIT_SECS)
        }
    }
    /// The relay rejected a request that carried `?wait=` with `status` (an older relay that
    /// matched routes against the raw URL answers 404). Treat long-poll as unsupported for the
    /// same 10 minute window as the instant-empty verdict, then probe again. Logs every time.
    pub fn mark_unsupported(&self, side: &str, status: u16) {
        self.mark_unsupported_at(side, status, unix_now());
    }
    fn mark_unsupported_at(&self, side: &str, status: u16, now: u64) {
        self.unsupported_at.store(now.max(1), Ordering::Relaxed);
        self.fast.store(FAST_LIMIT, Ordering::Relaxed);
        eprintln!("ev=relay.long_poll.unsupported status={status} side={side} fallback=no_wait retry_after_s={RETRY_AFTER_SECS}");
    }
    /// Record one answer to a request that asked for `requested` seconds. Returns true when the
    /// relay answered empty far too early, so the caller should pause 1 s as it did before long-poll.
    pub fn observe(&self, side: &str, requested: u64, elapsed: Duration, empty: bool) -> bool {
        self.observe_at(side, requested, elapsed, empty, unix_now())
    }
    fn observe_at(
        &self,
        side: &str,
        requested: u64,
        elapsed: Duration,
        empty: bool,
        now: u64,
    ) -> bool {
        if requested < 4 {
            return false;
        }
        if !empty {
            self.fast.store(0, Ordering::Relaxed);
            return false;
        }
        if elapsed.as_secs_f64() >= requested as f64 * 0.5 {
            self.fast.store(0, Ordering::Relaxed);
            self.unsupported_at.store(0, Ordering::Relaxed);
            return false;
        }
        if self.fast.fetch_add(1, Ordering::Relaxed) + 1 >= FAST_LIMIT {
            self.fast.store(FAST_LIMIT, Ordering::Relaxed);
            self.unsupported_at.store(now.max(1), Ordering::Relaxed);
            if !self.logged.swap(true, Ordering::Relaxed) {
                eprintln!("ev=relay.long_poll_unsupported side={side} requested_wait_s={requested} elapsed_ms={} fallback=poll_1s",elapsed.as_millis());
            }
        }
        true
    }
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn instant_empty_answers_disable_long_poll_then_retry_later() {
        let p = Probe::new();
        assert_eq!(p.wait_secs_at(25, 1000), 25);
        for _ in 0..2 {
            assert!(p.observe_at("mac", 25, Duration::from_millis(30), true, 1000));
        }
        assert_eq!(
            p.wait_secs_at(25, 1000),
            25,
            "two fast answers are not yet conclusive"
        );
        assert!(p.observe_at("mac", 25, Duration::from_millis(30), true, 1000));
        assert_eq!(p.wait_secs_at(25, 1001), 0);
        assert_eq!(
            p.wait_secs_at(25, 1000 + RETRY_AFTER_SECS),
            25,
            "probe again after the retry window"
        );
        // The retry still gets an instant answer: disabled again at once.
        assert!(p.observe_at("mac", 25, Duration::from_millis(30), true, 2000));
        assert_eq!(p.wait_secs_at(25, 2001), 0);
    }
    #[test]
    fn rejected_wait_disables_long_poll_until_retry_window() {
        let p = Probe::new();
        assert_eq!(p.wait_secs_at(25, 1000), 25);
        p.mark_unsupported_at("mac", 404, 1000);
        assert_eq!(p.wait_secs_at(25, 1001), 0);
        assert_eq!(p.wait_secs_at(25, 1000 + RETRY_AFTER_SECS - 1), 0);
        assert_eq!(p.wait_secs_at(25, 1000 + RETRY_AFTER_SECS), 25);
    }
    #[test]
    fn held_or_non_empty_answers_keep_long_poll() {
        let p = Probe::new();
        for _ in 0..5 {
            assert!(!p.observe_at("mac", 25, Duration::from_secs(25), true, 1000));
            assert!(!p.observe_at("mac", 25, Duration::from_millis(5), false, 1000));
        }
        assert_eq!(p.wait_secs_at(25, 1000), 25);
        assert!(
            !p.observe_at("phone", 2, Duration::from_millis(1), true, 1000),
            "short waits are not evidence"
        );
        // A slow empty answer proves support and clears a previous verdict.
        for _ in 0..3 {
            p.observe_at("mac", 25, Duration::from_millis(1), true, 1000);
        }
        assert_eq!(p.wait_secs_at(25, 1001), 0);
        assert!(!p.observe_at("mac", 25, Duration::from_secs(25), true, 1002));
        assert_eq!(p.wait_secs_at(25, 1003), 25);
    }
}
