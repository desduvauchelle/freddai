//! Shared routing policy for interactive, delegated and scheduled work: the numbers and pure helpers
//! every caller uses so the three paths cannot drift apart. Scoring itself is `task_agents::pick`.

/// A usage reading older than this (seconds) is treated as stale.
pub const STALE_AFTER_SECS: u64 = 300;
/// Percentage points withheld from an account whose usage reading is stale.
pub const STALE_MARGIN: f64 = 10.0;
/// Percentage points one scheduled run is assumed to cost.
pub const RUN_COST_POINTS: f64 = 3.0;
/// Cap on the points reserved for scheduled work (20 at most, however many runs are due).
pub const MAX_RESERVE_POINTS: f64 = 20.0;
/// Percentage points held for each run already in flight on an account.
pub const LEASE_POINTS: f64 = 5.0;
/// Cap on the points held for runs in flight (two threads' worth, however many are running).
/// Worst case an account can be marked down: 20 reserve + 10 in-flight + 10 stale = 40.
pub const MAX_LEASE_POINTS: f64 = 10.0;

/// Usage never spent on purpose. An automatic pick needs this plus `LEASE_POINTS` for its own run, which together are
/// `task_agents::LOW_REMAINING_PERCENT`.
pub const RESERVE_POINTS: f64 = 5.0;
/// An account whose weekly usage resets within this many seconds is used first: what is left is lost at the reset.
pub const DRAIN_WINDOW_SECS: i64 = 6 * 3_600;
/// After a failed read, the last successful reading is kept this long (never past its own reset). It can only rule an
/// account out (it was already low); it never makes an account eligible, see `is_verified`.
pub const LAST_GOOD_MAX_AGE_SECS: u64 = 24 * 3_600;
/// A picked run counts as in flight this long even before its thread is running, so simultaneous picks see each other.
pub const PENDING_PICK_SECS: u64 = 30;

/// A last good reading (the provider refused a newer usage check) still proves capacity for this long...
pub const LAST_GOOD_TRUST_SECS: u64 = 3 * 3_600;
/// ...at the price of this many extra held points per started hour of age, on top of every other reserve.
pub const LAST_GOOD_HOURLY_MARGIN: f64 = 15.0;
/// Extra points to hold on a last good reading of this age, or `None` when it is too old to prove anything.
pub fn last_good_margin(age_secs: u64) -> Option<f64> {
    (age_secs <= LAST_GOOD_TRUST_SECS).then(|| LAST_GOOD_HOURLY_MARGIN * (age_secs as f64 / 3_600.0).ceil().max(1.0))
}
/// Only a reading this recent shows that an account has capacity. `None` means it was just read live.
pub fn is_verified(age_secs: Option<u64>) -> bool {
    age_secs.is_none_or(|age| age <= STALE_AFTER_SECS)
}
/// True when the deciding usage window resets soon enough that its remaining usage should go first.
pub fn resets_soon(resets_in_s: Option<i64>) -> bool {
    resets_in_s.is_some_and(|s| s > 0 && s <= DRAIN_WINDOW_SECS)
}

/// Margin for the age of the usage reading. `None` means the reading was just taken live (no margin).
pub fn stale_margin(age_secs: Option<u64>) -> f64 {
    match age_secs {
        Some(age) if age > STALE_AFTER_SECS => STALE_MARGIN,
        _ => 0.0,
    }
}
/// Points to keep back for scheduled runs due before the account's usage resets.
pub fn scheduled_reserve(runs_due_before_reset: usize) -> f64 {
    (runs_due_before_reset as f64 * RUN_COST_POINTS).min(MAX_RESERVE_POINTS)
}
/// Points held for runs already in flight on the account: 5 per run, capped at `MAX_LEASE_POINTS`.
/// An account being used up before its reset counts every run (no cap), so parallel work cannot eat the reserve.
pub fn lease_hold(active_runs: usize, resets_in_s: Option<i64>) -> f64 {
    let hold = active_runs as f64 * LEASE_POINTS;
    if resets_soon(resets_in_s) {
        hold
    } else {
        hold.min(MAX_LEASE_POINTS)
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Purpose {
    Interactive,
    Delegated,
    Scheduled,
}
impl Purpose {
    pub fn as_str(self) -> &'static str {
        match self {
            Purpose::Interactive => "interactive",
            Purpose::Delegated => "delegated",
            Purpose::Scheduled => "scheduled",
        }
    }
}
/// Total points withheld from an account before choosing. Scheduled work never reserves against itself.
pub fn held(
    purpose: Purpose,
    runs_due_before_reset: usize,
    age_secs: Option<u64>,
    active_runs: usize,
    resets_in_s: Option<i64>,
) -> f64 {
    let reserve = if purpose == Purpose::Scheduled {
        0.0
    } else {
        scheduled_reserve(runs_due_before_reset)
    };
    stale_margin(age_secs) + lease_hold(active_runs, resets_in_s) + reserve
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum FailureClass {
    UsageLimit,
    Auth,
    ModelUnavailable,
    Locked,
    Other,
}
impl FailureClass {
    pub fn as_str(&self) -> &'static str {
        match self {
            FailureClass::UsageLimit => "usage_limit",
            FailureClass::Auth => "auth",
            FailureClass::ModelUnavailable => "model_unavailable",
            FailureClass::Locked => "locked",
            FailureClass::Other => "other",
        }
    }
}
/// Classifies a failure message by case-insensitive substring, checked in a fixed order.
pub fn classify_failure(text: &str) -> FailureClass {
    let t = text.to_lowercase();
    let has = |needles: &[&str]| needles.iter().any(|n| t.contains(n));
    if has(&["mac_locked"]) {
        FailureClass::Locked
    } else if has(&[
        "usage limit",
        "rate limit",
        "rate_limit",
        "quota",
        "limit reached",
        "hit your limit",
        "429",
        "out of extra usage",
        "too many requests",
        "credit balance is too low",
    ]) {
        FailureClass::UsageLimit
    } else if has(&[
        "401",
        "unauthorized",
        "not logged in",
        "sign in",
        "sign-in",
        "login",
        "oauth",
        "invalid api key",
        "authentication",
    ]) {
        FailureClass::Auth
    } else if has(&[
        "no available model",
        "model not found",
        "model_not_found",
        "does not have access to model",
        "unknown model",
        "isn't available anymore",
    ]) {
        FailureClass::ModelUnavailable
    } else {
        FailureClass::Other
    }
}

/// A write the previous agent already completed.
#[derive(Clone, Debug, PartialEq)]
pub struct DoneOp {
    pub tool: String,
    pub target: Option<String>,
    pub request_id: Option<String>,
}
/// Text for the agent that takes over in the same thread after `from` stopped.
pub fn continuation_prompt(from: &str, to: &str, why: &str, done: &[DoneOp]) -> String {
    let mut out = format!(
        "The previous agent ({from}) stopped ({why}). You are {to}, continuing the same task in the same thread. \
Continue from where the work stopped; do not restart.\n\n"
    );
    if done.is_empty() {
        out.push_str("No completed writes were recorded.\n");
    } else {
        out.push_str("Already completed, do NOT repeat these writes:\n");
        for op in done {
            out.push_str(&format!(
                "- {} → {} (request_id {})\n",
                op.tool,
                op.target.as_deref().unwrap_or("unknown target"),
                op.request_id.as_deref().unwrap_or("none"),
            ));
        }
    }
    out.push_str(
        "\nIf a write must be retried, reuse the same request_id so it is applied once. \
Before any write whose outcome you cannot confirm, check the current state first.",
    );
    out
}
/// True when any write is in a state whose outcome is unknown: never retry those automatically.
pub fn unsafe_to_retry(states: &[&str]) -> bool {
    states.iter().any(|s| matches!(*s, "claimed" | "uncertain"))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn stale_margin_applies_only_to_old_readings() {
        assert_eq!(stale_margin(None), 0.0);
        assert_eq!(stale_margin(Some(0)), 0.0);
        assert_eq!(stale_margin(Some(300)), 0.0);
        assert_eq!(stale_margin(Some(301)), STALE_MARGIN);
    }
    #[test]
    fn scheduled_reserve_scales_and_caps() {
        assert_eq!(scheduled_reserve(0), 0.0);
        assert_eq!(scheduled_reserve(4), 12.0);
        assert_eq!(scheduled_reserve(6), 18.0);
        assert_eq!(scheduled_reserve(7), 20.0);
        assert_eq!(scheduled_reserve(50), 20.0);
    }
    #[test]
    fn lease_hold_is_per_active_run() {
        assert_eq!(lease_hold(0, None), 0.0);
        assert_eq!(lease_hold(1, None), 5.0);
        assert_eq!(lease_hold(2, None), 10.0);
    }
    #[test]
    fn lease_hold_is_capped_at_two_threads() {
        assert_eq!(lease_hold(3, None), 10.0);
        assert_eq!(lease_hold(6, Some(DRAIN_WINDOW_SECS + 1)), 10.0);
        assert_eq!(MAX_LEASE_POINTS, 10.0);
    }
    #[test]
    fn held_per_purpose() {
        // 4 due runs -> 12 reserve, stale -> 10, 2 active -> 10.
        assert_eq!(held(Purpose::Interactive, 4, Some(600), 2, None), 32.0);
        assert_eq!(held(Purpose::Delegated, 4, None, 0, None), 12.0);
        assert_eq!(held(Purpose::Scheduled, 4, Some(600), 2, None), 20.0);
        assert_eq!(held(Purpose::Scheduled, 99, None, 0, None), 0.0);
    }
    #[test]
    fn near_a_reset_every_run_counts() {
        assert!(resets_soon(Some(1)) && resets_soon(Some(DRAIN_WINDOW_SECS)));
        assert!(!resets_soon(Some(DRAIN_WINDOW_SECS + 1)));
        assert!(!resets_soon(Some(0)) && !resets_soon(None));
        assert_eq!(lease_hold(6, Some(3 * 3_600)), 30.0, "no cap near a reset");
        assert_eq!(RESERVE_POINTS + LEASE_POINTS, crate::task_agents::LOW_REMAINING_PERCENT);
    }
    #[test]
    fn only_a_recent_reading_verifies_capacity() {
        assert!(is_verified(None) && is_verified(Some(STALE_AFTER_SECS)));
        assert!(!is_verified(Some(STALE_AFTER_SECS + 1)));
    }
    #[test]
    fn classifies_failures() {
        use FailureClass::*;
        let cases = [
            (
                "Claude usage limit reached. Your limit will reset at 4pm",
                UsageLimit,
            ),
            ("API Error: 429 Too Many Requests", UsageLimit),
            ("Your credit balance is too low", UsageLimit),
            ("mac_locked", Locked),
            ("tool error: MAC_LOCKED while rate limit", Locked),
            ("401 Unauthorized", Auth),
            ("Not logged in, please sign in", Auth),
            ("No available model at this level on this account", ModelUnavailable),
            ("The model not found: foo", ModelUnavailable),
            ("something else", Other),
        ];
        for (text, want) in cases {
            assert_eq!(classify_failure(text), want, "{text}");
        }
        assert_eq!(UsageLimit.as_str(), "usage_limit");
        assert_eq!(Auth.as_str(), "auth");
        assert_eq!(ModelUnavailable.as_str(), "model_unavailable");
        assert_eq!(Locked.as_str(), "locked");
        assert_eq!(Other.as_str(), "other");
    }
    #[test]
    fn continuation_prompt_lists_completed_writes() {
        let done = vec![
            DoneOp {
                tool: "mail_send".into(),
                target: Some("a@b.c".into()),
                request_id: Some("req-1".into()),
            },
            DoneOp {
                tool: "crm_save_contact".into(),
                target: None,
                request_id: None,
            },
        ];
        let p = continuation_prompt("Claude", "ChatGPT", "usage limit", &done);
        assert!(p.contains("Claude") && p.contains("ChatGPT") && p.contains("usage limit"));
        assert!(p.contains("Already completed, do NOT repeat these writes:"));
        assert!(p.contains("- mail_send → a@b.c (request_id req-1)"));
        assert!(p.contains("- crm_save_contact → unknown target (request_id none)"));
        assert!(p.contains("same request_id"));
        assert!(p.contains("check the current state"));
        let p = continuation_prompt("A", "B", "x", &[]);
        assert!(p.contains("No completed writes were recorded"));
        assert!(!p.contains("Already completed"));
    }
    #[test]
    fn unsafe_to_retry_flags_unknown_outcomes() {
        assert!(unsafe_to_retry(&["done", "claimed"]));
        assert!(unsafe_to_retry(&["uncertain"]));
        assert!(!unsafe_to_retry(&["done", "failed"]));
        assert!(!unsafe_to_retry(&[]));
    }
}
