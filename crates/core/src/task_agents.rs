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
    Unknown(String),
    AuthExpired,
    Known(Vec<UsageWindow>),
}
#[derive(Clone, Debug)]
pub struct Candidate {
    /// Display name for the human reason.
    pub label: String,
    pub reading: Reading,
}
#[derive(Clone, Debug, PartialEq)]
pub struct Breakdown {
    /// `known`, `unknown` or `auth_expired`.
    pub state: &'static str,
    pub unknown_reason: Option<String>,
    pub remaining: Option<f64>,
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
    pub breakdown: Vec<Breakdown>,
    pub reason: String,
}
impl Pick {
    /// Structured form for logs: `[{account,state,remaining,surplus,resets_in_s,score}]`.
    pub fn candidates_json(&self, accounts: &[String]) -> Value {
        Value::Array(self.breakdown.iter().enumerate().map(|(n, b)| json!({
            "account": accounts.get(n), "state": b.state, "remaining": b.remaining.map(round1), "surplus": round1(b.surplus),
            "resets_in_s": b.resets_in_s, "score": b.score.map(round1),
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
fn duration(seconds: i64) -> String {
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
        .map(|c| match &c.reading {
            Reading::AuthExpired => Breakdown {
                state: "auth_expired",
                unknown_reason: None,
                remaining: None,
                low: false,
                surplus: 0.0,
                resets_in_s: None,
                score: None,
            },
            Reading::Unknown(reason) => Breakdown {
                state: "unknown",
                unknown_reason: Some(reason.clone()),
                remaining: None,
                low: false,
                surplus: 0.0,
                resets_in_s: None,
                score: None,
            },
            Reading::Known(windows) if windows.is_empty() => Breakdown {
                state: "unknown",
                unknown_reason: Some("no usage window applies".into()),
                remaining: None,
                low: false,
                surplus: 0.0,
                resets_in_s: None,
                score: None,
            },
            Reading::Known(windows) => {
                let remaining = windows
                    .iter()
                    .map(|w| (100.0 - w.used_percent).clamp(0.0, 100.0))
                    .reduce(f64::min)
                    .unwrap_or(100.0);
                let (surplus, resets_in_s) = match surplus_window(windows) {
                    Some((w, length)) => match w.resets_at {
                        Some(at) => {
                            let left = (at - now) as f64;
                            (
                                ((100.0 - w.used_percent).clamp(0.0, 100.0)
                                    - 100.0 * (left / length).clamp(0.0, 1.0)),
                                Some(at - now),
                            )
                        }
                        None => (0.0, None),
                    },
                    None => (0.0, None),
                };
                Breakdown {
                    state: "known",
                    unknown_reason: None,
                    remaining: Some(remaining),
                    low: remaining < LOW_REMAINING_PERCENT,
                    surplus,
                    resets_in_s,
                    score: None,
                }
            }
        })
        .collect();
    let mut best: Option<(usize, f64)> = None;
    for (rank, b) in breakdown.iter_mut().enumerate() {
        if b.state == "auth_expired" || b.low {
            continue;
        }
        let score = b.surplus - RANK_PENALTY * rank as f64;
        b.score = Some(score);
        if best.is_none_or(|(_, top)| score > top) {
            best = Some((rank, score));
        }
    }
    let mut all_exhausted = false;
    let index = match best {
        Some((rank, _)) => rank,
        None => {
            let mut fallback: Option<(usize, f64)> = None;
            for (rank, b) in breakdown.iter().enumerate() {
                if let Some(r) = b.remaining.filter(|r| *r > 0.0) {
                    if fallback.is_none_or(|(_, top)| r > top) {
                        fallback = Some((rank, r));
                    }
                }
            }
            match fallback {
                Some((rank, _)) => rank,
                None => {
                    all_exhausted = true;
                    0
                }
            }
        }
    };
    let label = |n: usize| candidates.get(n).map_or("", |c| c.label.as_str());
    let reason = if candidates.is_empty() {
        "no agents to choose from".to_string()
    } else if all_exhausted {
        format!(
            "every preferred agent is out of usage; used first choice {}",
            describe(label(0), &breakdown[0])
        )
    } else if index == 0 {
        format!("first choice {}", describe(label(0), &breakdown[0]))
    } else {
        format!(
            "picked {} over {}",
            describe(label(index), &breakdown[index]),
            describe(label(0), &breakdown[0])
        )
    };
    Pick {
        index,
        all_exhausted,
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
        Candidate {
            label: "x".into(),
            reading: Reading::Known(vec![window("weekly", 100.0 - left, Some(resets_in_days))]),
        }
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
        assert_eq!((p.index, p.all_exhausted), (1, false));
    }
    #[test]
    fn exhausted_or_signed_out_falls_back_to_first_choice_flagged() {
        let p = pick(NOW, &[weekly(0.0, 3), weekly(0.0, 3)]);
        assert_eq!((p.index, p.all_exhausted), (0, true));
        let p = pick(
            NOW,
            &[
                Candidate {
                    label: "a".into(),
                    reading: Reading::AuthExpired,
                },
                Candidate {
                    label: "b".into(),
                    reading: Reading::AuthExpired,
                },
            ],
        );
        assert_eq!((p.index, p.all_exhausted), (0, true));
        let p = pick(
            NOW,
            &[
                weekly(0.0, 3),
                Candidate {
                    label: "b".into(),
                    reading: Reading::AuthExpired,
                },
            ],
        );
        assert_eq!((p.index, p.all_exhausted), (0, true));
    }
    #[test]
    fn unknown_readings_have_zero_surplus_and_are_never_low() {
        let unknown = || Candidate {
            label: "u".into(),
            reading: Reading::Unknown("offline".into()),
        };
        let p = pick(NOW, &[unknown(), weekly(100.0, 7)]);
        assert_eq!(p.index, 0);
        assert_eq!(
            (
                p.breakdown[0].surplus,
                p.breakdown[0].low,
                p.breakdown[0].remaining
            ),
            (0.0, false, None)
        );
        // An unknown first choice still loses to a clearly better-than-penalty surplus.
        let p = pick(NOW, &[unknown(), weekly(100.0, 1)]);
        assert_eq!(p.index, 1);
        // A known-low first choice loses to an unknown second.
        assert_eq!(pick(NOW, &[weekly(2.0, 1), unknown()]).index, 1);
    }
    #[test]
    fn a_nearly_used_session_window_gates_but_adds_no_surplus() {
        let session = Candidate {
            label: "s".into(),
            reading: Reading::Known(vec![
                window("session", 95.0, Some(0)),
                window("weekly", 10.0, Some(5)),
            ]),
        };
        let p = pick(NOW, &[session, weekly(60.0, 7)]);
        assert_eq!(p.index, 1);
        assert!(p.breakdown[0].low);
        // Session windows alone never produce surplus.
        let only_session = Candidate {
            label: "s".into(),
            reading: Reading::Known(vec![window("session", 10.0, Some(0))]),
        };
        assert_eq!(pick(NOW, &[only_session]).breakdown[0].surplus, 0.0);
    }
    #[test]
    fn ties_go_to_the_lower_rank() {
        // Rank 1 is exactly one penalty better in surplus than rank 0: equal score, rank 0 wins.
        let a = Candidate {
            label: "a".into(),
            reading: Reading::Known(vec![window("weekly", 0.0, Some(7))]),
        }; // surplus 0
        let target = RANK_PENALTY;
        // surplus = left - 100 * time_left; with resets in 0 days surplus = left, so left = 15.
        let b = Candidate {
            label: "b".into(),
            reading: Reading::Known(vec![UsageWindow {
                label: "All models".into(),
                window: "weekly".into(),
                used_percent: 100.0 - target,
                resets_at: Some(NOW),
            }]),
        };
        let p = pick(NOW, &[a, b]);
        assert_eq!(p.breakdown[0].score, Some(0.0));
        assert_eq!(p.breakdown[1].score, Some(0.0));
        assert_eq!(p.index, 0);
    }
    #[test]
    fn weekly_beats_other_for_surplus_and_missing_reset_means_zero() {
        let c = Candidate {
            label: "c".into(),
            reading: Reading::Known(vec![
                window("other", 0.0, Some(30)),
                window("weekly", 50.0, None),
            ]),
        };
        assert_eq!(
            pick(NOW, &[c]).breakdown[0].surplus,
            0.0,
            "weekly chosen, no reset time"
        );
        let c = Candidate {
            label: "c".into(),
            reading: Reading::Known(vec![window("other", 50.0, Some(15))]),
        };
        assert!(
            (pick(NOW, &[c]).breakdown[0].surplus - 0.0).abs() < 1e-9,
            "50% left, half of 30 days left"
        );
    }
}
