//! Picks which of the user's preferred agents a task runs on, from remaining usage, when that usage
//! resets, and the order of preference. Pure: callers read usage and pass the readings in.
use crate::usage::UsageWindow;
use serde_json::{json, Value};

pub use crate::schedules::SCHEDULE_LOW_REMAINING_PERCENT as LOW_REMAINING_PERCENT;
/// Score penalty per preference rank: a lower-ranked agent must have this many more spare points per step to win.
pub const RANK_PENALTY: f64 = 15.0;
const WEEK_SECONDS: f64 = 7.0 * 86_400.0;
const OTHER_SECONDS: f64 = 30.0 * 86_400.0;

/// What is known about one candidate's usage. `Known` windows must already be narrowed to the model
/// the task will run on (`schedules::applicable_windows`).
#[derive(Clone, Debug)]
pub enum Reading {
    /// The provider has usage limits but they could not be read. Never picked automatically.
    Unknown(String),
    /// The provider has no usage limit to read (local or pay per use): nothing to verify.
    Unmetered(String),
    AuthExpired,
    Known(Vec<UsageWindow>),
}
#[derive(Clone, Debug)]
pub struct Candidate {
    /// Display name for the human reason.
    pub label: String,
    pub reading: Reading,
    /// Percentage points withheld from this account before any decision (scheduled-work reserve,
    /// stale-data margin, in-flight runs). Neutral: 0.0.
    pub held: f64,
    /// Age of the reading in seconds; None when it was just read. An old one can only rule the account out.
    pub age_s: Option<u64>,
    /// Runs already counted in `held`.
    pub active: usize,
    /// A per-candidate minimum: the account is `low` when its usable share is at or below it. Neutral: None.
    pub floor: Option<f64>,
    /// Why this account must never be chosen (model missing, permission incompatible...). Neutral: None.
    pub ineligible: Option<String>,
    /// The reading is the last good one, kept because the provider refused a new usage check (rate limit, outage) and
    /// still inside the time it is trusted for; `held` already carries the extra margin for its age. It then counts
    /// as known even though it is older than a fresh reading may be.
    pub last_good: bool,
}
impl Candidate {
    pub fn new(label: impl Into<String>, reading: Reading) -> Self {
        Candidate {
            label: label.into(),
            reading,
            held: 0.0,
            age_s: None,
            active: 0,
            floor: None,
            ineligible: None,
            last_good: false,
        }
    }
}
#[derive(Clone, Debug, PartialEq)]
pub struct Breakdown {
    /// `known`, `stale` (known, but too old to prove capacity), `unknown`, `unmetered` or `auth_expired`.
    pub state: &'static str,
    pub age_s: Option<u64>,
    pub unknown_reason: Option<String>,
    /// The raw reading (before `held`).
    pub remaining: Option<f64>,
    /// Points withheld before the decision.
    pub held: f64,
    /// `remaining - held`, clamped at 0. None when the reading is not known.
    pub usable: Option<f64>,
    pub ineligible: Option<String>,
    pub low: bool,
    pub surplus: f64,
    pub resets_in_s: Option<i64>,
    /// Only set for usable, not-low candidates (the step-1 score).
    pub score: Option<f64>,
}
#[derive(Clone, Debug)]
pub struct Pick {
    pub index: usize,
    pub all_exhausted: bool,
    /// Nothing may be started automatically: no eligible agent has a recent reading above its reserve.
    /// `index` is then only what a run the user asked for by hand would use.
    pub blocked: bool,
    pub breakdown: Vec<Breakdown>,
    pub reason: String,
}
impl Pick {
    /// The first choice has no recent reading, but nothing says it is low either. Work already assigned to it may stay
    /// there; it must not be given more.
    pub fn first_unverified(&self) -> bool {
        self.breakdown.first().is_some_and(Breakdown::unverified)
    }
    /// Structured form for logs: `[{account,state,remaining,held,usable,ineligible,surplus,resets_in_s,score}]`.
    pub fn candidates_json(&self, accounts: &[String]) -> Value {
        Value::Array(self.breakdown.iter().enumerate().map(|(n, b)| json!({
            "account": accounts.get(n), "state": b.state, "age_s": b.age_s, "unknown_reason": b.unknown_reason, "low": b.low, "remaining": b.remaining.map(round1),
            "held": round1(b.held), "usable": b.usable.map(round1), "ineligible": b.ineligible,
            "surplus": round1(b.surplus), "resets_in_s": b.resets_in_s, "score": b.score.map(round1),
        })).collect())
    }
}
fn round1(v: f64) -> f64 {
    (v * 10.0).round() / 10.0
}

/// The window whose reset decides how much usage is wasted: the weekly one (most used, preferring one
/// with a reset time), else an `other` one. Session windows never count.
fn surplus_window(windows: &[UsageWindow]) -> Option<(&UsageWindow, f64)> {
    for (kind, length) in [("weekly", WEEK_SECONDS), ("other", OTHER_SECONDS)] {
        let of_kind = |w: &&UsageWindow| match w.window.as_str() {
            "session" | "weekly" => w.window == kind,
            _ => kind == "other",
        };
        let mut matching: Vec<&UsageWindow> = windows.iter().filter(of_kind).collect();
        matching.sort_by(|a, b| {
            b.resets_at
                .is_some()
                .cmp(&a.resets_at.is_some())
                .then(b.used_percent.total_cmp(&a.used_percent))
        });
        if let Some(w) = matching.first() {
            return Some((w, length));
        }
    }
    None
}
fn describe(label: &str, b: &Breakdown) -> String {
    let left = b.remaining.map_or("usage unknown".to_string(), |r| {
        format!("{}% left", r.round() as i64)
    });
    match b.resets_in_s {
        Some(s) if s > 0 => format!("{label} ({left}, resets in {})", duration(s)),
        _ => format!("{label} ({left})"),
    }
}
impl Breakdown {
    /// Eligible and not known to be low, but without a recent reading that shows capacity.
    pub fn unverified(&self) -> bool {
        self.ineligible.is_none() && !self.low && matches!(self.state, "stale" | "unknown")
    }
}
/// Why an eligible agent was not picked.
pub(crate) fn rejected(label: &str, b: &Breakdown) -> String {
    let left = b.remaining.unwrap_or(0.0).round() as i64;
    match b.state {
        "auth_expired" => format!("{label} needs signing in again"),
        "unknown" => format!(
            "{label} usage could not be read ({})",
            b.unknown_reason.as_deref().unwrap_or("no reading")
        ),
        "stale" => format!(
            "{label} was last read {} ago at {left}% left",
            duration(b.age_s.unwrap_or(0) as i64)
        ),
        _ => match b.held.round() as i64 {
            0 => format!("{label} has {left}% left"),
            held => format!("{label} has {left}% left with {held} points held for other work"),
        },
    }
}
/// Epoch seconds at which the window that decides surplus resets (see `surplus_window`), if known.
pub fn surplus_reset_at(windows: &[UsageWindow]) -> Option<i64> {
    surplus_window(windows).and_then(|(w, _)| w.resets_at)
}
/// Compact duration: `Nd`, `Nh` or `Nm`.
pub fn duration(seconds: i64) -> String {
    match seconds {
        s if s >= 86_400 => format!("{}d", s / 86_400),
        s if s >= 3_600 => format!("{}h", s / 3_600),
        s => format!("{}m", (s / 60).max(1)),
    }
}
/// `now` is epoch seconds; candidates are in preference order (index 0 = most preferred). Never empty-safe: an empty list returns index 0 with no breakdown.
pub fn pick(now: i64, candidates: &[Candidate]) -> Pick {
    let mut breakdown: Vec<Breakdown> = candidates
        .iter()
        .map(|c| {
            let unusable = |state: &'static str, reason: Option<String>| Breakdown {
                state,
                age_s: c.age_s,
                unknown_reason: reason,
                remaining: None,
                held: c.held,
                usable: None,
                ineligible: c.ineligible.clone(),
                low: false,
                surplus: 0.0,
                resets_in_s: None,
                score: None,
            };
            match &c.reading {
                Reading::AuthExpired => unusable("auth_expired", None),
                Reading::Unknown(reason) => unusable("unknown", Some(reason.clone())),
                Reading::Unmetered(reason) => unusable("unmetered", Some(reason.clone())),
                Reading::Known(windows) if windows.is_empty() => {
                    unusable("unknown", Some("no usage window applies".into()))
                }
                Reading::Known(windows) => {
                    let remaining = windows
                        .iter()
                        .map(|w| (100.0 - w.used_percent).clamp(0.0, 100.0))
                        .reduce(f64::min)
                        .unwrap_or(100.0);
                    let usable = (remaining - c.held).max(0.0);
                    let (surplus, resets_in_s) = match surplus_window(windows) {
                        Some((w, length)) => match w.resets_at {
                            Some(at) => {
                                let left = (at - now) as f64;
                                (
                                    ((100.0 - w.used_percent).clamp(0.0, 100.0) - c.held).max(0.0)
                                        - 100.0 * (left / length).clamp(0.0, 1.0),
                                    Some(at - now),
                                )
                            }
                            None => (0.0, None),
                        },
                        None => (0.0, None),
                    };
                    Breakdown {
                        state: if crate::routing::is_verified(c.age_s) || c.last_good {
                            "known"
                        } else {
                            "stale"
                        },
                        age_s: c.age_s,
                        unknown_reason: None,
                        remaining: Some(remaining),
                        held: c.held,
                        usable: Some(usable),
                        ineligible: c.ineligible.clone(),
                        low: match c.floor {
                            Some(floor) => usable <= floor,
                            None => usable < LOW_REMAINING_PERCENT,
                        },
                        surplus,
                        resets_in_s,
                        score: None,
                    }
                }
            }
        })
        .collect();
    let mut best: Option<(usize, f64)> = None;
    for (rank, b) in breakdown.iter_mut().enumerate() {
        // Capacity must be shown by a recent reading; a stale or missing one never wins work.
        if !matches!(b.state, "known" | "unmetered") || b.low || b.ineligible.is_some() {
            continue;
        }
        // An unmetered agent ranks one step lower than a known-healthy account at the same rank.
        // Usage about to reset is lost if unspent, so the order of preference does not count against it.
        let steps = if crate::routing::resets_soon(b.resets_in_s) {
            0
        } else {
            rank + usize::from(b.state == "unmetered")
        };
        let score = b.surplus - RANK_PENALTY * steps as f64;
        b.score = Some(score);
        if best.is_none_or(|(_, top)| score > top) {
            best = Some((rank, score));
        }
    }
    let eligible = |n: usize| breakdown[n].ineligible.is_none();
    let mut all_exhausted = false;
    let blocked = best.is_none() && !candidates.is_empty();
    let index = match best {
        Some((rank, _)) => rank,
        None => {
            let mut fallback: Option<(usize, f64)> = None;
            for (rank, b) in breakdown.iter().enumerate() {
                if b.ineligible.is_some() {
                    continue;
                }
                if let Some(r) = b.usable.filter(|r| *r > 0.0) {
                    if fallback.is_none_or(|(_, top)| r > top) {
                        fallback = Some((rank, r));
                    }
                }
            }
            let any_floor = candidates
                .iter()
                .enumerate()
                .any(|(n, c)| eligible(n) && c.floor.is_some());
            if any_floor {
                0
            } else if let Some((rank, _)) = fallback {
                rank
            } else {
                all_exhausted = true;
                (0..candidates.len()).find(|n| eligible(*n)).unwrap_or(0)
            }
        }
    };
    let label = |n: usize| candidates.get(n).map_or("", |c| c.label.as_str());
    let reason = if candidates.is_empty() {
        "no agents to choose from".to_string()
    } else if (0..candidates.len()).all(|n| !eligible(n)) {
        let why: Vec<String> = breakdown
            .iter()
            .enumerate()
            .map(|(n, b)| format!("{}: {}", label(n), b.ineligible.as_deref().unwrap_or("")))
            .collect();
        format!("no eligible agent: {}", why.join("; "))
    } else if blocked {
        let why: Vec<String> = (0..candidates.len())
            .filter(|n| eligible(*n))
            .map(|n| rejected(label(n), &breakdown[n]))
            .collect();
        let all_low = (0..candidates.len()).all(|n| !eligible(n) || breakdown[n].low);
        format!(
            "{}: {}",
            if all_low {
                "every allowed agent is below its reserve"
            } else {
                "no allowed agent has a recent usage reading above its reserve"
            },
            why.join("; ")
        )
    } else {
        let picked = if index == 0 {
            format!("first choice {}", describe(label(0), &breakdown[0]))
        } else {
            format!(
                "picked {} over {}",
                describe(label(index), &breakdown[index]),
                describe(label(0), &breakdown[0])
            )
        };
        // Agents passed over only because their usage is not verified are always named.
        let skipped: Vec<String> = (0..candidates.len())
            .filter(|n| breakdown[*n].unverified())
            .map(|n| rejected(label(n), &breakdown[n]))
            .collect();
        if skipped.is_empty() {
            picked
        } else {
            format!("{picked}; skipped {}", skipped.join("; "))
        }
    };
    Pick {
        index,
        all_exhausted,
        blocked,
        breakdown,
        reason,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    const NOW: i64 = 1_000_000;
    const DAY: i64 = 86_400;
    fn window(kind: &str, used: f64, resets_in_days: Option<i64>) -> UsageWindow {
        UsageWindow {
            label: "All models".into(),
            window: kind.into(),
            used_percent: used,
            resets_at: resets_in_days.map(|d| NOW + d * DAY),
        }
    }
    fn weekly(left: f64, resets_in_days: i64) -> Candidate {
        Candidate::new(
            "x",
            Reading::Known(vec![window("weekly", 100.0 - left, Some(resets_in_days))]),
        )
    }
    fn named(label: &str, c: Candidate) -> Candidate {
        Candidate {
            label: label.into(),
            ..c
        }
    }

    #[test]
    fn fresh_agents_keep_the_first_choice() {
        let p = pick(NOW, &[weekly(100.0, 7), weekly(100.0, 7)]);
        assert_eq!((p.index, p.all_exhausted), (0, false));
        assert!(p.reason.starts_with("first choice"), "{}", p.reason);
    }
    #[test]
    fn spare_usage_about_to_reset_beats_a_scarce_first_choice() {
        let p = pick(
            NOW,
            &[
                named("Claude Code", weekly(30.0, 5)),
                named("ChatGPT", weekly(80.0, 1)),
            ],
        );
        assert_eq!(p.index, 1);
        assert_eq!(
            p.reason,
            "picked ChatGPT (80% left, resets in 1d) over Claude Code (30% left, resets in 5d)"
        );
    }
    #[test]
    fn a_low_first_choice_is_skipped_even_with_worse_surplus() {
        let p = pick(NOW, &[weekly(5.0, 1), weekly(50.0, 7)]);
        assert_eq!(p.index, 1);
        assert!(p.breakdown[0].low && p.breakdown[0].score.is_none());
    }
    #[test]
    fn all_low_takes_the_one_with_most_left() {
        let p = pick(NOW, &[weekly(4.0, 3), weekly(8.0, 3)]);
        assert_eq!((p.index, p.all_exhausted, p.blocked), (1, false, true));
    }
    #[test]
    fn exhausted_or_signed_out_falls_back_to_first_choice_flagged() {
        let p = pick(NOW, &[weekly(0.0, 3), weekly(0.0, 3)]);
        assert_eq!((p.index, p.all_exhausted), (0, true));
        let p = pick(
            NOW,
            &[
                Candidate::new("a", Reading::AuthExpired),
                Candidate::new("b", Reading::AuthExpired),
            ],
        );
        assert_eq!((p.index, p.all_exhausted), (0, true));
        let p = pick(
            NOW,
            &[weekly(0.0, 3), Candidate::new("b", Reading::AuthExpired)],
        );
        assert_eq!((p.index, p.all_exhausted), (0, true));
    }
    #[test]
    fn an_unreadable_account_never_wins_work() {
        let unknown = || Candidate::new("u", Reading::Unknown("offline".into()));
        for other in [weekly(100.0, 7), weekly(12.0, 6)] {
            let p = pick(NOW, &[unknown(), other]);
            assert_eq!((p.index, p.blocked), (1, false));
            assert!(p.reason.ends_with("skipped u usage could not be read (offline)"), "{}", p.reason);
        }
        // Not even when everything else is low, or alone.
        let p = pick(NOW, &[weekly(2.0, 1), unknown()]);
        assert!(p.blocked && !p.first_unverified());
        assert_eq!(p.reason, "no allowed agent has a recent usage reading above its reserve: x has 2% left; u usage could not be read (offline)");
        let p = pick(NOW, &[unknown()]);
        assert!(p.blocked && p.first_unverified());
    }
    #[test]
    fn an_agent_without_usage_limits_stays_available() {
        let local = || Candidate::new("l", Reading::Unmetered("pay per use".into()));
        assert_eq!(pick(NOW, &[local(), weekly(100.0, 7)]).index, 0);
        let p = pick(NOW, &[weekly(2.0, 1), local()]);
        assert_eq!((p.index, p.blocked), (1, false));
    }
    #[test]
    fn a_nearly_used_session_window_gates_but_adds_no_surplus() {
        let session = Candidate::new(
            "s",
            Reading::Known(vec![
                window("session", 95.0, Some(0)),
                window("weekly", 10.0, Some(5)),
            ]),
        );
        let p = pick(NOW, &[session, weekly(60.0, 7)]);
        assert_eq!(p.index, 1);
        assert!(p.breakdown[0].low);
        // Session windows alone never produce surplus.
        let only_session =
            Candidate::new("s", Reading::Known(vec![window("session", 10.0, Some(0))]));
        assert_eq!(pick(NOW, &[only_session]).breakdown[0].surplus, 0.0);
    }
    #[test]
    fn ties_go_to_the_lower_rank() {
        // Rank 1 is exactly one penalty better in surplus than rank 0: equal score, rank 0 wins.
        let a = Candidate::new("a", Reading::Known(vec![window("weekly", 0.0, Some(7))])); // surplus 0
        let target = RANK_PENALTY;
        // surplus = left - 100 * time_left; with resets in 0 days surplus = left, so left = 15.
        let b = Candidate::new(
            "b",
            Reading::Known(vec![UsageWindow {
                label: "All models".into(),
                window: "weekly".into(),
                used_percent: 100.0 - target,
                resets_at: Some(NOW),
            }]),
        );
        let p = pick(NOW, &[a, b]);
        assert_eq!(p.breakdown[0].score, Some(0.0));
        assert_eq!(p.breakdown[1].score, Some(0.0));
        assert_eq!(p.index, 0);
    }
    #[test]
    fn weekly_beats_other_for_surplus_and_missing_reset_means_zero() {
        let c = Candidate::new(
            "c",
            Reading::Known(vec![
                window("other", 0.0, Some(30)),
                window("weekly", 50.0, None),
            ]),
        );
        assert_eq!(
            pick(NOW, &[c]).breakdown[0].surplus,
            0.0,
            "weekly chosen, no reset time"
        );
        let c = Candidate::new("c", Reading::Known(vec![window("other", 50.0, Some(15))]));
        assert!(
            (pick(NOW, &[c]).breakdown[0].surplus - 0.0).abs() < 1e-9,
            "50% left, half of 30 days left"
        );
    }

    const HOUR: i64 = 3_600;
    fn weekly_at(left: f64, resets_in_s: i64) -> Candidate {
        Candidate::new(
            "x",
            Reading::Known(vec![UsageWindow {
                label: "All models".into(),
                window: "weekly".into(),
                used_percent: 100.0 - left,
                resets_at: Some(NOW + resets_in_s),
            }]),
        )
    }

    #[test]
    fn zero_quota_first_choice_loses_to_a_healthy_second() {
        let p = pick(NOW, &[weekly(0.0, 3), weekly(80.0, 3)]);
        assert_eq!((p.index, p.all_exhausted, p.blocked), (1, false, false));
    }
    #[test]
    fn near_zero_first_choice_loses_and_the_reason_says_so() {
        let p = pick(
            NOW,
            &[named("A", weekly(1.0, 3)), named("B", weekly(80.0, 3))],
        );
        assert_eq!(p.index, 1);
        assert_eq!(
            p.reason,
            "picked B (80% left, resets in 3d) over A (1% left, resets in 3d)"
        );
    }
    #[test]
    fn earlier_renewing_second_choice_wins_when_it_has_enough_spare() {
        let p = pick(
            NOW,
            &[
                named("A", weekly_at(100.0, 7 * DAY)),
                named("B", weekly_at(86.0, 53 * HOUR)),
            ],
        );
        assert_eq!(p.index, 1);
        assert!((p.breakdown[0].score.unwrap() - 0.0).abs() < 0.1);
        assert!((p.breakdown[1].score.unwrap() - 39.5).abs() < 0.1);
    }
    #[test]
    fn earlier_renewing_but_too_little_spare_keeps_the_first_choice() {
        let p = pick(
            NOW,
            &[
                named("A", weekly_at(90.0, 6 * DAY)),
                named("B", weekly_at(15.0, 18 * HOUR)),
            ],
        );
        assert_eq!(p.index, 0);
    }
    #[test]
    fn held_reserve_lowers_usable_but_not_the_raw_reading() {
        let mut c = weekly(100.0, 7);
        c.held = 27.0;
        let p = pick(NOW, &[c]);
        let b = &p.breakdown[0];
        assert_eq!(
            (b.remaining, b.usable, b.held),
            (Some(100.0), Some(73.0), 27.0)
        );
        assert!((b.surplus - -27.0).abs() < 1e-9);
        assert!(p.reason.contains("100% left"), "{}", p.reason);
    }
    #[test]
    fn held_can_push_an_account_below_the_floor() {
        let mut a = weekly(12.0, 3);
        a.held = 5.0;
        let p = pick(NOW, &[a, weekly(50.0, 3)]);
        assert!(p.breakdown[0].low);
        assert_eq!(p.index, 1);
    }
    #[test]
    fn an_explicit_floor_is_inclusive_and_blocks_when_everything_is_below_it() {
        let mut a = weekly(20.0, 3);
        a.floor = Some(20.0);
        let p = pick(NOW, &[a.clone(), weekly(50.0, 3)]);
        assert!(p.breakdown[0].low);
        assert_eq!(p.index, 1);
        let p = pick(NOW, &[a, weekly(5.0, 3)]);
        assert!(p.blocked);
        assert_eq!((p.index, p.all_exhausted), (0, false));
        assert_eq!(p.reason, "every allowed agent is below its reserve: x has 20% left; x has 5% left");
    }
    #[test]
    fn ineligible_candidates_are_never_chosen() {
        let mut a = weekly(100.0, 3);
        a.ineligible = Some("model missing".into());
        let p = pick(NOW, &[a.clone(), weekly(0.0, 3)]);
        assert_eq!(
            p.index, 1,
            "even an exhausted eligible agent beats an ineligible one"
        );
        assert!(p.all_exhausted);
        assert!(p.breakdown[0].score.is_none());
        assert_eq!(p.breakdown[0].state, "known");
        let mut b = named("B", weekly(100.0, 3));
        b.ineligible = Some("permission".into());
        let p = pick(NOW, &[named("A", a), b]);
        assert!(p.blocked);
        assert_eq!(
            p.reason,
            "no eligible agent: A: model missing; B: permission"
        );
    }
    #[test]
    fn unmetered_ranks_one_step_below_a_known_healthy_account() {
        // Unmetered: -15. Known second with +1 surplus: 1 - 15 = -14.
        let unmetered = Candidate::new("u", Reading::Unmetered("local".into()));
        // 51% left with half the week to go: surplus 51 - 50 = 1.
        let known = weekly_at(51.0, 7 * DAY / 2);
        let p = pick(NOW, &[unmetered, known]);
        assert!((p.breakdown[0].score.unwrap() - -15.0).abs() < 1e-9);
        assert!((p.breakdown[1].score.unwrap() - -14.0).abs() < 0.01);
        assert_eq!(p.index, 1);
    }
    #[test]
    fn overlapping_session_and_weekly_windows_skip_a_nearly_used_session() {
        let a = Candidate::new(
            "a",
            Reading::Known(vec![
                UsageWindow {
                    label: "Session".into(),
                    window: "session".into(),
                    used_percent: 94.0,
                    resets_at: Some(NOW + 3 * HOUR),
                },
                window("weekly", 40.0, Some(1)),
            ]),
        );
        let p = pick(NOW, &[a, weekly(50.0, 3)]);
        assert!(p.breakdown[0].low);
        assert_eq!(p.breakdown[0].remaining, Some(6.0));
        assert_eq!(p.index, 1);
    }
    #[test]
    fn usage_resetting_within_hours_goes_first_even_when_preferred_last() {
        // The reported case: 38% for 2 more days vs 24% that is lost in 1h20.
        let soon = 80 * 60;
        for (order, want) in [([24.0, 38.0], 0), ([38.0, 24.0], 1)] {
            let c = order.map(|l| weekly_at(l, if l == 24.0 { soon } else { 54 * HOUR }));
            assert_eq!(pick(NOW, &c).index, want);
        }
        // Outside the window the order of preference counts as before.
        let p = pick(NOW, &[weekly_at(38.0, 54 * HOUR), weekly_at(24.0, 7 * HOUR)]);
        assert!((p.breakdown[1].score.unwrap() - (24.0 - 100.0 * 7.0 / 168.0 - 15.0)).abs() < 0.1);
    }
    #[test]
    fn the_reserve_holds_at_the_boundary_right_before_a_reset() {
        let other = || weekly_at(38.0, 54 * HOUR);
        // 5 to keep plus 5 for the run itself, however close the reset is.
        for resets_in in [60, HOUR, 6 * HOUR] {
            assert_eq!(pick(NOW, &[weekly_at(10.0, resets_in), other()]).index, 0);
            assert_eq!(pick(NOW, &[weekly_at(9.9, resets_in), other()]).index, 1);
        }
        // Runs in flight are taken off first: 24% has room for two more next to it, not three.
        let mut busy = weekly_at(24.0, HOUR);
        busy.held = crate::routing::lease_hold(2, Some(HOUR));
        assert_eq!(pick(NOW, &[busy.clone(), other()]).index, 0);
        busy.held = crate::routing::lease_hold(3, Some(HOUR));
        assert_eq!(pick(NOW, &[busy, other()]).index, 1);
    }
    #[test]
    fn a_stale_reading_never_wins_but_still_rules_an_account_out() {
        let aged = |left: f64, age: u64| Candidate {
            age_s: Some(age),
            ..named("Soon", weekly_at(left, 80 * 60))
        };
        let other = || named("Later", weekly_at(38.0, 54 * HOUR));
        assert_eq!(pick(NOW, &[aged(24.0, 300), other()]).index, 0, "5 minutes is recent");
        let p = pick(NOW, &[aged(24.0, 6 * 3_600), other()]);
        assert_eq!((p.index, p.breakdown[0].state, p.breakdown[0].score), (1, "stale", None));
        assert_eq!(p.reason, "picked Later (38% left, resets in 2d) over Soon (24% left, resets in 1h); skipped Soon was last read 6h ago at 24% left");
        // Alone, or next to a low account, it blocks instead of running.
        assert!(pick(NOW, &[aged(90.0, 6 * 3_600)]).blocked);
        assert!(pick(NOW, &[weekly(4.0, 3), aged(90.0, 6 * 3_600)]).blocked);
        assert!(pick(NOW, &[aged(4.0, 6 * 3_600)]).breakdown[0].low);
    }
    #[test]
    fn a_missing_reset_time_gives_zero_surplus() {
        let c = Candidate::new("c", Reading::Known(vec![window("weekly", 30.0, None)]));
        let p = pick(NOW, &[c]);
        assert_eq!(
            (p.breakdown[0].surplus, p.breakdown[0].resets_in_s),
            (0.0, None)
        );
    }
    #[test]
    fn candidates_json_carries_held_usable_and_ineligible() {
        let mut c = weekly(100.0, 7);
        c.held = 10.0;
        c.ineligible = Some("nope".into());
        let v = pick(NOW, &[c]).candidates_json(&["acct".to_string()]);
        assert_eq!(v[0]["held"], 10.0);
        assert_eq!(v[0]["usable"], 90.0);
        assert_eq!(v[0]["ineligible"], "nope");
    }
}
