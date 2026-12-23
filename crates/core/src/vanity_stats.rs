//! Per-day activity aggregates for the desktop Stats section. Computed in place under the database
//! lock from message/attempt timestamps, so the UI never needs transcripts.
//!
//! Day boundaries come from the client (local-midnight epoch milliseconds), so "today" is the user's
//! local day and DST is the client's problem. Legacy records without `at` / `created_at` are dated from
//! execution attempts where that is possible, otherwise counted in the `undated_*` fields.
use crate::execution::State;
use crate::runtime::{message_is_owner, Database, Session};
use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Deserialize)]
pub struct Request {
    /// Ascending local-midnight epoch ms; day `i` covers `[day_starts[i], day_starts[i+1])`. Needs N+1 entries for N days.
    pub day_starts: Vec<u64>,
    /// Ascending hour boundaries (25 entries) of the current local day; empty skips the hourly series.
    #[serde(default)]
    pub hour_starts: Vec<u64>,
    /// Ascending local month-start epoch ms (N+1 entries for N months); empty skips the monthly series.
    /// Used for the year / all-time ranges, which are wider than the daily window.
    #[serde(default)]
    pub month_starts: Vec<u64>,
}

#[derive(Debug, Clone, Default, Serialize, PartialEq, Eq)]
pub struct DayStats {
    pub project_ids: std::collections::BTreeSet<String>,
    pub threads_started: u64,
    pub owner_messages: u64,
    pub owner_words: u64,
    /// Agent turns that finished successfully (attempt state `Completed`).
    pub turns_completed: u64,
}

#[derive(Debug, Clone, Default, Serialize, PartialEq, Eq)]
pub struct VanityStats {
    pub days: Vec<DayStats>,
    /// One entry per `month_starts` bucket (empty when not requested).
    pub months: Vec<DayStats>,
    /// Every dated record ever, regardless of the requested windows (unbounded, so All time is never truncated).
    pub all_time: DayStats,
    pub hours_today: Vec<u64>,
    /// Threads with neither `created_at` nor any execution attempt, so no start time at all.
    pub undated_threads: u64,
    /// Owner messages that could not be dated (excluded from every day).
    pub undated_owner_messages: u64,
    /// Threads / messages dated from execution attempts rather than a stored timestamp.
    pub inferred_threads: u64,
    pub inferred_messages: u64,
}

/// Applies `f` to the day bucket, month bucket and the all-time total containing `t`.
fn bump(out: &mut VanityStats, req: &Request, t: u64, f: impl Fn(&mut DayStats)) {
    f(&mut out.all_time);
    if let Some(d) = bucket(&req.day_starts, t) {
        f(&mut out.days[d]);
    }
    if let Some(m) = bucket(&req.month_starts, t) {
        f(&mut out.months[m]);
    }
}

/// Index of the bucket `[b[i], b[i+1])` containing `t`, if any.
fn bucket(bounds: &[u64], t: u64) -> Option<usize> {
    if bounds.len() < 2 || t < bounds[0] || t >= bounds[bounds.len() - 1] {
        return None;
    }
    Some(bounds.partition_point(|b| *b <= t) - 1)
}

pub fn word_count(text: &str) -> u64 {
    text.split_whitespace().count() as u64
}

/// Time of the `n`-th user-role message (0-based among user-role messages) inferred from attempts.
/// By request id when the message id equals an attempt's request id (queued sends); otherwise by
/// position, but only when every user message has exactly one attempt (so pairing cannot drift).
fn inferred_message_time(
    s: &Session,
    id: &str,
    user_index: usize,
    user_total: usize,
) -> Option<u64> {
    if let Some(a) = s
        .executions
        .iter()
        .find(|a| a.request_id.as_deref() == Some(id))
    {
        return Some(a.accepted_at);
    }
    if s.executions.len() == user_total {
        return s.executions.get(user_index).map(|a| a.accepted_at);
    }
    None
}

pub fn compute(db: &Database, req: &Request) -> VanityStats {
    let mut acc = Accumulator::new(req);
    for s in db.sessions.iter().filter(|s| !s.private) {
        let users: Vec<&crate::runtime::Message> =
            s.messages.iter().filter(|m| m.role == "user").collect();
        acc.add(s, &users);
    }
    acc.out
}

/// Thread-by-thread accumulation, so the host can stream transcripts from storage
/// (`Runtime::scan_transcripts`) instead of holding every thread in memory.
pub struct Accumulator<'a> {
    req: &'a Request,
    pub out: VanityStats,
}
impl<'a> Accumulator<'a> {
    pub fn new(req: &'a Request) -> Self {
        let days = req.day_starts.len().saturating_sub(1);
        Self {
            req,
            out: VanityStats {
                days: vec![DayStats::default(); days],
                months: vec![DayStats::default(); req.month_starts.len().saturating_sub(1)],
                hours_today: vec![0; req.hour_starts.len().saturating_sub(1)],
                ..Default::default()
            },
        }
    }
    /// `user_messages`: the thread's `user`-role messages, in order.
    pub fn add(&mut self, s: &Session, user_messages: &[&crate::runtime::Message]) {
        let (req, out) = (self.req, &mut self.out);
        if s.deleted_at.is_some() || s.private || crate::runtime::is_hidden(s) {
            return;
        }
        match s.created_at {
            Some(t) => bump(out, req, t, |b| {
                b.project_ids.insert(s.project.clone());
                b.threads_started += 1;
            }),
            None => match s.executions.iter().map(|a| a.accepted_at).min() {
                Some(t) => {
                    out.inferred_threads += 1;
                    bump(out, req, t, |b| {
                        b.project_ids.insert(s.project.clone());
                        b.threads_started += 1;
                    });
                }
                None => out.undated_threads += 1,
            },
        }
        for a in &s.executions {
            if a.state == State::Completed {
                if let Some(t) = a.finished_at.or(a.dispatched_at) {
                    bump(out, req, t, |b| {
                        b.project_ids.insert(s.project.clone());
                        b.turns_completed += 1;
                    });
                }
            }
        }
        let user_total = user_messages.len();
        let mut user_index = 0usize;
        for m in user_messages {
            let index = user_index;
            user_index += 1;
            if !message_is_owner(&m.role, &m.id, m.origin.as_deref()) {
                continue;
            }
            let t = match m.at {
                Some(t) => t,
                None => match inferred_message_time(s, &m.id, index, user_total) {
                    Some(t) => {
                        out.inferred_messages += 1;
                        t
                    }
                    None => {
                        out.undated_owner_messages += 1;
                        continue;
                    }
                },
            };
            let words = word_count(&m.text);
            bump(out, req, t, |b| {
                b.project_ids.insert(s.project.clone());
                b.owner_messages += 1;
                b.owner_words += words;
            });
            if let Some(h) = bucket(&req.hour_starts, t) {
                out.hours_today[h] += 1;
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::execution::Attempt;
    use crate::runtime::{Message, ORIGIN_HOST, ORIGIN_USER};

    const DAY: u64 = 86_400_000;
    fn req() -> Request {
        // Three days starting at 10 * DAY; hours of the third day.
        Request {
            day_starts: (0..=3).map(|i| (10 + i) * DAY).collect(),
            hour_starts: (0..=24).map(|h| 12 * DAY + h * 3_600_000).collect(),
            month_starts: vec![],
        }
    }
    fn db(sessions: Vec<Session>) -> Database {
        let mut db: Database = serde_json::from_value(serde_json::json!({
            "accounts": [], "projects": [], "sessions": [], "preferences": {}
        }))
        .expect("empty database");
        db.sessions = sessions;
        db
    }
    fn session(v: serde_json::Value) -> Session {
        let mut base = serde_json::json!({
            "id": "s", "project": "p", "account": "a", "title": "t", "status": "idle", "updated": 0,
            "provider_id": null, "messages": [], "pending": null, "error": null
        });
        base.as_object_mut()
            .unwrap()
            .extend(v.as_object().unwrap().clone());
        serde_json::from_value(base).expect("session")
    }
    fn msg(id: &str, role: &str, text: &str, origin: Option<&str>, at: Option<u64>) -> Message {
        Message {
            id: id.into(),
            role: role.into(),
            text: text.into(),
            attachments: vec![],
            origin: origin.map(Into::into),
            at,
            full: None,
            quotes: vec![],
            dispatch: None,
            report_back: None,
            callback: None,
        }
    }
    fn attempt(
        request: Option<&str>,
        accepted: u64,
        finished: Option<u64>,
        state: State,
    ) -> Attempt {
        Attempt {
            request_model: None,
            id: "x".into(),
            request_id: request.map(Into::into),
            provider: "p".into(),
            account: "a".into(),
            owner_host: "h".into(),
            provider_session: None,
            working_directory: "/".into(),
            accepted_at: accepted,
            dispatched_at: None,
            finished_at: finished,
            state,
            stop_cause: None,
            effects_uncertain: false,
        }
    }

    #[test]
    fn buckets_by_day_and_ignores_out_of_range() {
        let b = req().day_starts;
        assert_eq!(bucket(&b, 10 * DAY), Some(0));
        assert_eq!(bucket(&b, 11 * DAY - 1), Some(0));
        assert_eq!(bucket(&b, 11 * DAY), Some(1));
        assert_eq!(bucket(&b, 13 * DAY), None);
        assert_eq!(bucket(&b, 9 * DAY), None);
    }
    #[test]
    fn month_and_all_time_buckets_are_not_limited_to_the_day_window() {
        let mut s = session(serde_json::json!({"created_at": 2 * DAY}));
        s.messages = vec![
            msg("1", "user", "old one", Some(ORIGIN_USER), Some(2 * DAY + 1)),
            msg(
                "2",
                "user",
                "in window",
                Some(ORIGIN_USER),
                Some(10 * DAY + 1),
            ),
            msg(
                "3",
                "user",
                "later month",
                Some(ORIGIN_USER),
                Some(40 * DAY),
            ),
        ];
        let mut r = req();
        r.month_starts = vec![0, 30 * DAY, 60 * DAY];
        let out = compute(&db(vec![s]), &r);
        assert_eq!(out.days.iter().map(|d| d.owner_messages).sum::<u64>(), 1);
        assert_eq!(out.months.len(), 2);
        assert_eq!(out.months[0].owner_messages, 2);
        assert_eq!(out.months[0].threads_started, 1);
        assert_eq!(out.months[1].owner_messages, 1);
        assert_eq!(out.all_time.owner_messages, 3);
        assert_eq!(out.all_time.owner_words, 6);
        assert_eq!(out.all_time.threads_started, 1);
    }
    #[test]
    fn counts_words_and_filters_non_owner_messages() {
        let mut s = session(serde_json::json!({"created_at": 10 * DAY + 5}));
        s.messages = vec![
            msg(
                "1",
                "user",
                "hello  there\nfriend",
                Some(ORIGIN_USER),
                Some(10 * DAY + 1),
            ),
            msg(
                "2",
                "user",
                "wake card text",
                Some(ORIGIN_HOST),
                Some(10 * DAY + 2),
            ),
            msg(
                "schedule-1",
                "user",
                "legacy host",
                None,
                Some(10 * DAY + 3),
            ),
            msg("3", "assistant", "not mine", None, Some(10 * DAY + 4)),
            msg("4", "user", "one", None, Some(11 * DAY)),
        ];
        let out = compute(&db(vec![s]), &req());
        assert_eq!(
            out.days[0],
            DayStats {
                project_ids: ["p".to_string()].into(),
                threads_started: 1,
                owner_messages: 1,
                owner_words: 3,
                turns_completed: 0
            }
        );
        assert_eq!(out.days[1].owner_messages, 1);
        assert_eq!(out.days[1].owner_words, 1);
    }
    #[test]
    fn excludes_deleted_and_counts_hours() {
        let mut live = session(serde_json::json!({"created_at": 12 * DAY}));
        live.messages = vec![
            msg("a", "user", "x", None, Some(12 * DAY + 3 * 3_600_000 + 5)),
            msg("b", "user", "y", None, Some(12 * DAY + 3 * 3_600_000 + 9)),
        ];
        let mut gone = session(serde_json::json!({"created_at": 12 * DAY, "deleted_at": 5}));
        gone.messages = vec![msg("c", "user", "z", None, Some(12 * DAY + 1))];
        let out = compute(&db(vec![live, gone]), &req());
        assert_eq!(out.days[2].threads_started, 1);
        assert_eq!(out.days[2].owner_messages, 2);
        assert_eq!(out.hours_today[3], 2);
        assert_eq!(out.hours_today.iter().sum::<u64>(), 2);
    }
    #[test]
    fn legacy_records_without_timestamps_are_undated_not_guessed() {
        let mut s = session(serde_json::json!({}));
        s.messages = vec![msg("a", "user", "legacy words here", None, None)];
        let out = compute(&db(vec![s]), &req());
        assert_eq!(out.undated_threads, 1);
        assert_eq!(out.undated_owner_messages, 1);
        assert_eq!(
            out.days
                .iter()
                .map(|d| d.owner_messages + d.threads_started)
                .sum::<u64>(),
            0
        );
    }
    #[test]
    fn backfills_from_attempts_by_request_id_and_by_position() {
        let mut s = session(serde_json::json!({}));
        s.messages = vec![
            msg("q1", "user", "queued one", None, None),
            msg("r1", "assistant", "reply", None, None),
            msg("rand", "user", "second", None, None),
        ];
        s.executions = vec![
            attempt(
                Some("q1"),
                10 * DAY + 10,
                Some(10 * DAY + 20),
                State::Completed,
            ),
            attempt(
                Some("other"),
                11 * DAY + 10,
                Some(11 * DAY + 20),
                State::Failed,
            ),
        ];
        let out = compute(&db(vec![s]), &req());
        // Thread dated by earliest attempt; q1 by request id; "rand" by position (2 user msgs, 2 attempts).
        assert_eq!(out.inferred_threads, 1);
        assert_eq!(out.inferred_messages, 2);
        assert_eq!(out.days[0].threads_started, 1);
        assert_eq!(out.days[0].owner_messages, 1);
        assert_eq!(out.days[1].owner_messages, 1);
        // Only the successful attempt counts as a completed turn.
        assert_eq!(out.days[0].turns_completed, 1);
        assert_eq!(out.days[1].turns_completed, 0);
    }
    #[test]
    fn position_pairing_is_refused_when_counts_differ() {
        let mut s = session(serde_json::json!({}));
        s.messages = vec![
            msg("a", "user", "one", None, None),
            msg("b", "user", "two", None, None),
        ];
        s.executions = vec![attempt(None, 10 * DAY, Some(10 * DAY), State::Completed)];
        let out = compute(&db(vec![s]), &req());
        assert_eq!(out.undated_owner_messages, 2);
        assert_eq!(out.inferred_messages, 0);
    }
}
