use crate::runtime::{LaunchOptions, Session};
use crate::usage::UsageWindow;
use chrono::{TimeZone, Timelike, Utc};
use serde::{Deserialize, Serialize};
use std::str::FromStr;
#[derive(Clone, Serialize, Deserialize)]
pub struct Schedule {
    pub id: String,
    pub name: String,
    pub project: String,
    pub account: String,
    pub routing: String,
    pub cron: String,
    pub timezone: String,
    #[serde(default)]
    pub end_date: Option<String>,
    #[serde(default)]
    pub max_runs: Option<u32>,
    #[serde(default = "default_new_chat")]
    pub new_chat: bool,
    #[serde(default)]
    pub thread: Option<String>,
    #[serde(default)]
    pub notifications: Option<String>,
    pub prompt: String,
    pub enabled: bool,
    #[serde(default)]
    pub options: LaunchOptions,
    /// Ordered model sequence. Entry 0 is the primary; empty means the schedule's own account and options.
    #[serde(default)]
    pub models: Vec<ScheduleModel>,
    #[serde(default)]
    pub next_due: u64,
    #[serde(default)]
    pub run_now: Option<u64>,
    #[serde(default)]
    pub runs: Vec<Run>,
    /// Set when the primary agent or model no longer resolves (a fallback may still run). Host-owned:
    /// recomputed on save, at dispatch and by the proactive check; never trusted from a client.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub problem: Option<ScheduleProblem>,
    /// Approval kinds (`claude:tool:<name>`) the owner allowed "for this schedule" on one of its runs. Later runs
    /// auto-allow them. Host-owned: never trusted from a client; cleared when the prompt changes.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub approved_kinds: Vec<String>,
}
/// Why a schedule's primary agent or model cannot run. Serialised snake_case like the rest of `Schedule`:
/// `{"kind":"agent_missing"|"model_unavailable","message":"...","entry":0,"detected_at":1760000000000}`.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct ScheduleProblem {
    pub kind: String,
    pub message: String,
    /// Index in the model sequence; None for a schedule without one.
    #[serde(default)]
    pub entry: Option<usize>,
    /// Epoch ms (same clock as `Run.due` / `next_due`).
    #[serde(default)]
    pub detected_at: u64,
}
pub const PROBLEM_AGENT_MISSING: &str = "agent_missing";
pub const PROBLEM_MODEL_UNAVAILABLE: &str = "model_unavailable";
/// One step of a schedule's model sequence.
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
pub struct ScheduleModel {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reserve_percent: Option<u8>,
    /// Account id, same ids as `Schedule.account`.
    pub account: String,
    /// "freddai-level:smart|normal|fast", a concrete model id, or None = project default.
    #[serde(default)]
    pub model: Option<String>,
    #[serde(default)]
    pub effort: Option<String>,
    #[serde(default)]
    pub speed: Option<String>,
}
/// An entry with less than this much quota left is skipped in favour of the next one.
pub const SCHEDULE_LOW_REMAINING_PERCENT: f64 = 10.0;
pub const MAX_SCHEDULE_MODELS: usize = 5;

/// A usage window narrowed to one model ("Fable only") or model group (Antigravity "Gemini · Weekly")
/// instead of the whole account. Mirrors `isUnscoped` in packages/app/src/desktop/usage.ts.
fn window_scope(label: &str) -> Option<Vec<String>> {
    let lower = label.to_lowercase();
    if let Some(at) = lower.find(" only") {
        return Some(vec![lower[..at].trim().to_owned()]);
    }
    let head = lower.split(" · ").next().unwrap_or("").trim();
    match head {
        "gemini" => Some(vec!["gemini".into()]),
        "claude & gpt" => Some(vec!["claude".into(), "gpt".into()]),
        "argon" => Some(vec!["argon".into()]),
        _ => None,
    }
}
/// The windows that apply to `model` (lowercased concrete model or family; empty when unknown, in
/// which case only unscoped windows apply).
pub fn applicable_windows<'a>(windows: &'a [UsageWindow], model: &str) -> Vec<&'a UsageWindow> {
    let model = model.to_lowercase();
    windows
        .iter()
        .filter(|w| w.used_percent.is_finite())
        .filter(|w| match window_scope(&w.label) {
            None => true,
            Some(names) => {
                !model.is_empty()
                    && names
                        .iter()
                        .any(|n| !n.is_empty() && model.contains(n.as_str()))
            }
        })
        .collect()
}
/// Lowest remaining percent over the windows that apply to `model`. `None` when no window applies.
pub fn remaining_percent(windows: &[UsageWindow], model: &str) -> Option<f64> {
    applicable_windows(windows, model)
        .into_iter()
        .map(|w| (100.0 - w.used_percent).clamp(0.0, 100.0))
        .reduce(f64::min)
}
pub const UNLOCK_SUFFIX: &str = ":unlock";
/// A run blocked for usage is retried at most this long after it was due.
const USAGE_RETRY_WINDOW_MS: u64 = 24 * 3_600_000;
/// Request id suffix of the turn that continues a run on another agent after a usage limit.
pub const RECOVER_SUFFIX: &str = ":recover";
/// A failed run is only continued automatically this long after it was due.
const LIMIT_RECOVERY_WINDOW_MS: u64 = 2 * 60 * 60 * 1000;

/// True when a stored tool message is the computer-use helper's lock error, i.e. its text (or, for a
/// persisted `tool_result` JSON block, its `content`/`text`/`error` text) starts with `mac_locked`.
/// A tool output that merely mentions the word (a grep of the repo) does not count.
fn tool_reports_mac_locked(text: &str) -> bool {
    fn starts(t: &str) -> bool {
        t.trim_start().starts_with("mac_locked")
    }
    fn walk(v: &serde_json::Value) -> bool {
        match v {
            serde_json::Value::String(t) => starts(t),
            serde_json::Value::Array(a) => a.iter().any(walk),
            serde_json::Value::Object(o) => ["content", "text", "error"]
                .iter()
                .any(|k| o.get(*k).is_some_and(walk)),
            _ => false,
        }
    }
    if starts(text) {
        return true;
    }
    text.trim_start().starts_with(['{', '['])
        && serde_json::from_str::<serde_json::Value>(text).is_ok_and(|v| walk(&v))
}
const UNLOCK_RETRY_WINDOW_MS: u64 = 12 * 60 * 60 * 1000;
const MAC_LOCKED_REASON: &str =
    "mac_locked: Mac was locked with password required; will retry once after unlock";
fn default_new_chat() -> bool {
    true
}
fn terminal(state: &str) -> bool {
    [
        "done",
        "failed",
        "interrupted",
        "stopped",
        "blocked",
        "skipped",
        "missed",
        "archived",
    ]
    .contains(&state)
}

impl Schedule {
    pub fn validate_delivery(&self, sessions: &[Session]) -> Result<(), String> {
        if ![None, Some("off"), Some("important"), Some("all")]
            .contains(&self.notifications.as_deref())
        {
            return Err("Choose a valid notification setting".into());
        }
        if !self.new_chat {
            self.target_thread(sessions)?;
        }
        Ok(())
    }
    pub(crate) fn routed_account<'a>(
        &'a self,
        project: Option<&'a crate::runtime::Project>,
    ) -> Option<&'a str> {
        if self.routing == "project" {
            let project = project?;
            match project.policy.as_str() {
                "fixed" => project.account.as_deref(),
                "last" => project.last.as_deref().or(Some(self.account.as_str())),
                _ => Some(self.account.as_str()),
            }
        } else {
            Some(self.account.as_str())
        }
    }

    pub(crate) fn validate_scoped_permission(
        &self,
        db: &crate::runtime::Database,
    ) -> Result<(), String> {
        if self.options.restricted {
            return Err("This schedule is restricted and cannot run with Full Access.".into());
        }
        if !self.new_chat {
            return Err("Full Access requires a new chat for each scheduled run.".into());
        }
        let project = db
            .projects
            .iter()
            .find(|p| p.id == self.project)
            .ok_or("Project not found")?;
        if project.is_chief() {
            return Err("Master Chief threads cannot run with Full Access.".into());
        }
        let accounts = if self.models.is_empty() {
            vec![self
                .routed_account(Some(project))
                .ok_or("Project account is unavailable")?]
        } else {
            self.models
                .iter()
                .map(|entry| entry.account.as_str())
                .collect()
        };
        for id in accounts {
            let account = db
                .accounts
                .iter()
                .find(|a| a.id == id)
                .ok_or_else(|| format!("Schedule account {id:?} is unavailable"))?;
            crate::provider_capabilities::resolve(&account.provider)
                .and_then(|capabilities| capabilities.validate_controls(true, None, None))
                .map_err(|e| format!("Full Access is unavailable for {}: {e}", account.name))?;
        }
        Ok(())
    }

    pub fn target_thread<'a>(
        &self,
        sessions: &'a [Session],
    ) -> Result<Option<&'a Session>, String> {
        if self.new_chat {
            return Ok(None);
        }
        let thread = self
            .thread
            .as_ref()
            .and_then(|id| sessions.iter().find(|s| &s.id == id && !s.private))
            .ok_or("Choose an existing thread for this routine")?;
        // After a model-sequence fallback the thread legitimately sits on another entry's account.
        let account_ok = thread.account == self.account
            || self.models.iter().any(|m| m.account == thread.account);
        if thread.project != self.project || !account_ok || self.routing != "fixed" {
            return Err("The selected thread must use this project and agent".into());
        }
        if thread.archived
            || thread.deleted_at.is_some()
            || thread.status == "archived"
            || thread.provider_id.is_none()
        {
            return Err("Choose an available thread with an established agent conversation".into());
        }
        Ok(Some(thread))
    }
    /// Copies the thread's outcome onto its unfinished runs. Returns `(run id, account, failure class)` for every run
    /// that turned `failed` in this call, so the caller can log it.
    pub fn observe_session(&mut self, session: &Session) -> Vec<(String, Option<String>, String)> {
        let mode = self.notifications.as_deref();
        let mut failed = Vec::new();
        for run in &mut self.runs {
            // After an automatic usage-limit recovery the run's own turn carries the `:recover` request id.
            let own = if run
                .recovery
                .as_deref()
                .is_some_and(|r| r.starts_with("handed_off:"))
            {
                format!("{}{RECOVER_SUFFIX}", run.id)
            } else {
                run.id.clone()
            };
            if run.finished || !session.requests.contains(&own) {
                continue;
            }
            run.session = Some(session.id.clone());
            // An old run must never inherit a later turn's status or output.
            if session.requests.last() != Some(&own) {
                if !terminal(&run.state) {
                    run.state = "interrupted".into();
                    run.reason = Some(
                        "The thread advanced before this run's outcome could be recovered.".into(),
                    );
                }
                run.queue_notice(&self.name, mode, "");
                run.finished = true;
                continue;
            }
            run.state = session.status.clone();
            run.reason = session.error.clone();
            let start = session
                .messages
                .iter()
                .rposition(|m| m.role == "user")
                .map_or(0, |i| i + 1);
            let reply = session.messages[start..]
                .iter()
                .rev()
                .find(|m| m.role == "assistant")
                .map(|m| m.text.as_str())
                .unwrap_or("");
            let turn_locked = session.messages[start..]
                .iter()
                .any(|m| m.role == "tool" && tool_reports_mac_locked(&m.text));
            if run.state == "done" && reply.trim().starts_with("FAILED:") {
                run.state = "failed".into();
                run.reason = Some(
                    reply
                        .trim()
                        .lines()
                        .next()
                        .unwrap_or("")
                        .chars()
                        .take(300)
                        .collect(),
                );
            }
            if turn_locked && run.state == "failed" && run.lock_retry.is_none() {
                run.state = "blocked".into();
                run.reason = Some(MAC_LOCKED_REASON.into());
                // One retry per original run, ever: a retry that is locked again is not retried.
                run.lock_retry = Some(
                    if run.id.ends_with(UNLOCK_SUFFIX) {
                        "expired"
                    } else {
                        "pending"
                    }
                    .into(),
                );
            }
            if run.state == "failed" && run.failure_class.is_none() {
                let text = session
                    .error
                    .clone()
                    .filter(|e| !e.trim().is_empty())
                    .or_else(|| run.reason.clone())
                    .unwrap_or_default();
                let class = crate::routing::classify_failure(&text).as_str().to_owned();
                run.failure_class = Some(class.clone());
                failed.push((run.id.clone(), run.account.clone(), class));
            }
            run.queue_notice(&self.name, mode, reply);
            run.finished = terminal(&run.state);
        }
        failed
    }
    /// Runs that failed on a usage limit and may still be continued on another allowed agent, as `run ids`:
    /// not recovered before, thread idle, within two hours of the due time. At most once per run, ever.
    pub fn plan_limit_recoveries(&self, time: u64, sessions: &[Session]) -> Vec<String> {
        self.runs
            .iter()
            .filter(|r| {
                r.state == "failed"
                    && r.failure_class.as_deref() == Some("usage_limit")
                    && r.recovery.is_none()
                    && time.saturating_sub(r.due) <= LIMIT_RECOVERY_WINDOW_MS
                    && r.session.as_ref().is_some_and(|id| {
                        sessions.iter().any(|s| {
                            &s.id == id
                                && !["starting", "running", "waiting"].contains(&s.status.as_str())
                        })
                    })
            })
            .map(|r| r.id.clone())
            .collect()
    }

    /// Runs blocked for usage that are due for another try, as occurrence ids to dispatch. The same run is reused, so it
    /// cannot run twice. Given up when a newer run exists, the user turned the routine off, or the run is too old.
    pub fn plan_usage_retries(&mut self, time: u64, sessions: &[Session]) -> Vec<String> {
        let live = |state: &str| ["dispatching", "starting", "running", "waiting"].contains(&state);
        let busy = self
            .target_thread(sessions)
            .ok()
            .flatten()
            .is_some_and(|t| live(&t.status))
            || self.runs.iter().any(|r| live(&r.state));
        let enabled = self.enabled;
        let newest = self.runs.iter().map(|r| r.due).max().unwrap_or(0);
        let mut out = Vec::new();
        for run in &mut self.runs {
            let Some(at) = run.usage_retry_at else {
                continue;
            };
            if run.due < newest
                || !(enabled || run.usage_retry_ended)
                || time.saturating_sub(run.due) > USAGE_RETRY_WINDOW_MS
            {
                run.usage_retry_at = None;
                continue;
            }
            if busy || at > time {
                continue;
            }
            run.usage_retry_at = None;
            run.usage_retry_ended = false;
            run.state = "dispatching".into();
            run.reason = None;
            run.failure_class = None;
            run.finished = false;
            out.push(run.id.clone());
            break;
        }
        out
    }
    /// Expire stale lock retries and record one `:unlock` retry run per still-valid pending original.
    /// Returns the occurrence ids to dispatch. Call only while the session is known unlocked.
    pub fn plan_unlock_retries(&mut self, time: u64, sessions: &[Session]) -> Vec<String> {
        let mut out = Vec::new();
        let busy = self
            .target_thread(sessions)
            .ok()
            .flatten()
            .is_some_and(|t| ["starting", "running", "waiting"].contains(&t.status.as_str()))
            || self
                .runs
                .iter()
                .any(|r| ["starting", "running", "waiting"].contains(&r.state.as_str()));
        for index in 0..self.runs.len() {
            if self.runs[index].lock_retry.as_deref() != Some("pending") {
                continue;
            }
            let original = self.runs[index].clone();
            let id = format!("{}{UNLOCK_SUFFIX}", original.id);
            let superseded = self.runs.iter().any(|r| {
                r.due > original.due
                    && !["skipped", "missed", "blocked"].contains(&r.state.as_str())
            });
            if !self.enabled
                || superseded
                || time.saturating_sub(original.due) > UNLOCK_RETRY_WINDOW_MS
            {
                self.runs[index].lock_retry = Some("expired".into());
                continue;
            }
            if self.runs.iter().any(|r| r.id == id) {
                self.runs[index].lock_retry = Some("dispatched".into());
                continue;
            }
            if busy {
                continue;
            }
            self.runs[index].lock_retry = Some("dispatched".into());
            self.runs.push(Run {
                id: id.clone(),
                due: original.due,
                state: "dispatching".into(),
                ..Default::default()
            });
            out.push(id);
            // One retry per tick; any other pending run waits for the next one.
            break;
        }
        out
    }

    /// Keep uncertain post-crash dispatches reserved rather than risk exceeding the cap.
    /// `:unlock` retries do not count: the blocked original already consumed the slot.
    pub fn run_limit_reached(&self) -> bool {
        self.max_runs
            .is_some_and(|limit| self.counted_runs() >= limit as usize)
    }
    /// Runs that already used up part of `max_runs`.
    fn counted_runs(&self) -> usize {
        self.runs
            .iter()
            .filter(|r| !r.id.ends_with(UNLOCK_SUFFIX))
            .filter(|r| r.session.is_some() || r.state == "uncertain")
            .count()
    }
    /// The valid arguments that stop this schedule at the instant wrongly given as `end_date` (a date with a time).
    /// `None` when `end_date` is not such an instant, it has passed, no run is left before it, or it is too many runs away.
    /// Prefers a hard stop (`end_date` for the day, with the hours narrowed when that is what it takes), which holds
    /// however late the owner approves; otherwise a run count from `now`, which only holds while no run time passes first.
    pub fn stop_at_instant(&self, now: u64) -> Option<StopFix> {
        const CAP: usize = 1000;
        let tz = chrono_tz::Tz::from_str(&self.timezone).ok()?;
        let end = self.end_date.as_deref()?.trim();
        let cutoff = chrono::DateTime::parse_from_rfc3339(end)
            .map(|t| t.with_timezone(&tz))
            .ok()
            .or_else(|| {
                ["%Y-%m-%dT%H:%M:%S%.f", "%Y-%m-%dT%H:%M", "%Y-%m-%d %H:%M:%S%.f", "%Y-%m-%d %H:%M"]
                    .iter()
                    .find_map(|f| chrono::NaiveDateTime::parse_from_str(end, f).ok())
                    .and_then(|t| tz.from_local_datetime(&t).single())
            })?;
        let cutoff_ms = u64::try_from(cutoff.timestamp_millis()).ok()?;
        let open = Schedule { end_date: None, max_runs: None, ..self.clone() };
        let left = open.occurrences_between(now, cutoff_ms, CAP);
        if left == 0 || left == CAP {
            return None;
        }
        let day = cutoff.format("%Y-%m-%d").to_string();
        let start = Utc.timestamp_millis_opt(now as i64).single()?.with_timezone(&tz);
        let fields: Vec<&str> = self.cron.split_whitespace().collect();
        let narrowed = (fields.len() == 5 && fields[1] == "*" && start.hour() <= cutoff.hour()).then(|| {
            format!("{} {}-{} {} {} {}", fields[0], start.hour(), cutoff.hour(), fields[2], fields[3], fields[4])
        });
        for cron in std::iter::once(self.cron.clone()).chain(narrowed) {
            let candidate = Schedule { cron: cron.clone(), end_date: Some(day.clone()), max_runs: None, ..self.clone() };
            // Exactly the wanted runs: the same number before the cutoff, and none after it.
            if candidate.occurrences_between(now, cutoff_ms, CAP) == left
                && candidate.next_automatic(cutoff_ms) == Ok(None)
            {
                return Some(StopFix::Day { cron: (cron != self.cron).then_some(cron), end_date: day });
            }
        }
        Some(StopFix::Runs((left + self.counted_runs()) as u32))
    }
    pub fn validate_stop(&self) -> Result<(), String> {
        if self.max_runs == Some(0) {
            return Err("Number of runs must be at least 1".into());
        }
        if self.max_runs.is_some() && self.end_date.is_some() {
            return Err("Choose an end date or a run limit, not both".into());
        }
        Ok(())
    }
    /// Inclusive calendar date in the routine's timezone; no UTC-midnight assumption.
    pub fn allows_automatic_at(&self, at: u64) -> Result<bool, String> {
        let Some(end) = self.end_date.as_deref() else {
            return Ok(true);
        };
        let date = chrono::NaiveDate::parse_from_str(end, "%Y-%m-%d")
            .map_err(|_| "Choose a valid end date (YYYY-MM-DD)")?;
        if date.format("%Y-%m-%d").to_string() != end {
            return Err("Choose a valid end date (YYYY-MM-DD)".into());
        }
        let tz =
            chrono_tz::Tz::from_str(&self.timezone).map_err(|_| "Use a valid IANA timezone")?;
        let instant = Utc
            .timestamp_millis_opt(at as i64)
            .single()
            .ok_or("Invalid date")?;
        Ok(instant.with_timezone(&tz).date_naive() <= date)
    }
    pub fn next_automatic(&self, after: u64) -> Result<Option<u64>, String> {
        // Validate the end date even when it has already passed.
        self.validate_stop()?;
        self.allows_automatic_at(after)?;
        let due = next(&self.cron, &self.timezone, after)?;
        Ok((!self.run_limit_reached() && self.allows_automatic_at(due)?).then_some(due))
    }
    /// How many automatic runs fall in `(from_ms, to_ms]`, counting at most `cap`. Stops at the end date or on an invalid rule.
    pub fn occurrences_between(&self, from_ms: u64, to_ms: u64, cap: usize) -> usize {
        let mut count = 0;
        let mut at = from_ms;
        while count < cap {
            let Ok(due) = next(&self.cron, &self.timezone, at) else {
                break;
            };
            if due > to_ms || !self.allows_automatic_at(due).unwrap_or(false) {
                break;
            }
            count += 1;
            at = due;
        }
        count
    }
}
/// See [`Schedule::stop_at_instant`].
#[derive(Clone, Debug, PartialEq)]
pub enum StopFix {
    /// `end_date`, plus the cron to use when the given one would run on after the cutoff that day.
    Day { cron: Option<String>, end_date: String },
    /// `max_runs`, including the runs already made.
    Runs(u32),
}
#[derive(Clone, Default, Serialize, Deserialize)]
pub struct Run {
    pub id: String,
    pub due: u64,
    pub state: String,
    pub session: Option<String>,
    pub reason: Option<String>,
    #[serde(default)]
    pub finished: bool,
    #[serde(default)]
    pub notices: Vec<Notice>,
    /// Why this run did not use the primary model (model-sequence fallback). Informational; never a failure reason.
    #[serde(default)]
    pub note: Option<String>,
    /// Unlock retry after the Mac was locked mid-run: `pending` | `dispatched` | `expired`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub lock_retry: Option<String>,
    /// Why the run failed (`routing::FailureClass::as_str`): `usage_limit`, `auth`, `model_unavailable`, `locked`, `other`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub failure_class: Option<String>,
    /// The account that executed the run (set at dispatch, updated when the run is continued on another agent).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub account: Option<String>,
    /// Usage-limit recovery: `handed_off:<account>`, `none_available` or `skipped_uncertain_write`. Set once.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub recovery: Option<String>,
    /// Blocked before launch because no allowed agent had verified usage: when the same run is tried again (epoch ms).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub usage_retry_at: Option<u64>,
    /// The routine had already ended by itself when this run was blocked (its last run), so being off does not cancel the retry.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub usage_retry_ended: bool,
}
#[derive(Clone, Serialize, Deserialize)]
pub struct Notice {
    pub id: String,
    pub title: String,
    pub body: String,
    pub session: Option<String>,
    #[serde(default)]
    pub delivered: bool,
    /// Only notices queued by the routine's notification policy are eligible for phone push.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub phone_attempted: Option<bool>,
}
impl Run {
    pub fn queue_notice(&mut self, name: &str, mode: Option<&str>, reply: &str) {
        if !matches!(mode, Some("all" | "important")) {
            return;
        }
        let attention = ["waiting", "failed", "blocked", "interrupted", "uncertain"]
            .contains(&self.state.as_str());
        let completed = self.state == "done";
        let quiet = reply
            .trim()
            .trim_end_matches('.')
            .eq_ignore_ascii_case("No important updates");
        if !attention
            && !(completed && (mode == Some("all") || (!reply.trim().is_empty() && !quiet)))
        {
            return;
        }
        let id = format!("{}:{}", self.id, self.state);
        if self.notices.iter().any(|n| n.id == id) {
            return;
        }
        let limit = self.state == "failed" && self.failure_class.as_deref() == Some("usage_limit");
        let body = if self.state == "waiting" {
            "Approval or an answer is needed.".to_owned()
        } else if limit {
            format!(
                "The agent hit its usage limit. {}",
                self.reason.as_deref().unwrap_or("")
            )
        } else if attention {
            self.reason
                .as_deref()
                .unwrap_or("This routine needs your attention.")
                .to_owned()
        } else if reply.trim().is_empty() {
            "Routine completed.".to_owned()
        } else {
            reply.trim().to_owned()
        };
        self.notices.push(Notice {
            id,
            title: format!(
                "{} · {}",
                name,
                if attention {
                    "Needs attention"
                } else {
                    "Update"
                }
            ),
            body: crate::notice_text::notification_body(&body, 240),
            session: self.session.clone(),
            delivered: false,
            phone_attempted: Some(false),
        });
    }
}
/// A routine is the union of up to 32 newline-separated cron entries.
/// Taking the earliest timestamp coalesces entries that coincide into one run.
/// Single-entry records need no migration; older hosts reject multi-entry input.
pub fn next(expression: &str, timezone: &str, after: u64) -> Result<u64, String> {
    let entries = expression.split('\n').collect::<Vec<_>>();
    if entries.len() > 32 {
        return Err("Use at most 32 schedule entries".into());
    }
    let mut earliest = u64::MAX;
    for (index, entry) in entries.iter().enumerate() {
        let due = next_entry(entry.trim(), timezone, after).map_err(|error| {
            if entries.len() == 1 {
                error
            } else {
                format!("Schedule {}: {error}", index + 1)
            }
        })?;
        earliest = earliest.min(due);
    }
    Ok(earliest)
}
fn next_entry(expression: &str, timezone: &str, after: u64) -> Result<u64, String> {
    let tz = chrono_tz::Tz::from_str(timezone)
        .map_err(|_| "Use a valid IANA timezone, e.g. America/Los_Angeles")?;
    if expression.split_whitespace().count() != 5 {
        return Err("Use five cron fields: minute hour day month weekday".into());
    }
    let fields = expression.split_whitespace().collect::<Vec<_>>();
    // cron crate numbers Sunday as 1; UI accepts standard five-field cron (Sunday 0/7).
    let day = fields[4];
    let mut weekdays = std::collections::BTreeSet::new();
    for part in day.split(',') {
        let (range, step) = part
            .split_once('/')
            .map(|(r, n)| n.parse::<u32>().map(|n| (r, n)))
            .transpose()
            .map_err(|_| "Invalid weekday step")?
            .unwrap_or((part, 1));
        if step == 0 {
            return Err("Invalid weekday step".into());
        }
        let number = |v: &str| -> Result<u32, String> {
            match v.to_ascii_uppercase().as_str() {
                "SUN" => Ok(0),
                "MON" => Ok(1),
                "TUE" => Ok(2),
                "WED" => Ok(3),
                "THU" => Ok(4),
                "FRI" => Ok(5),
                "SAT" => Ok(6),
                _ => v.parse().map_err(|_| "Invalid weekday".into()),
            }
        };
        let (first, last) = if range == "*" {
            (0, 6)
        } else if let Some((a, b)) = range.split_once('-') {
            (number(a)?, number(b)?)
        } else {
            let n = number(range)?;
            (n, if part.contains('/') { 7 } else { n })
        };
        if first > 7 || last > 7 || first > last {
            return Err("Weekdays must be 0-7 (Sunday is 0 or 7)".into());
        }
        for n in (first..=last).step_by(step as usize) {
            weekdays.insert(n % 7 + 1);
        }
    }
    if fields[2] != "*" && fields[4] != "*" {
        return Err("Choose either day of month or weekday, leaving the other as *".into());
    }
    let days = weekdays
        .into_iter()
        .map(|n| n.to_string())
        .collect::<Vec<_>>()
        .join(",");
    let expr = format!(
        "0 {} {} {} {} {}",
        fields[0], fields[1], fields[2], fields[3], days
    );
    let schedule = cron::Schedule::from_str(&expr).map_err(|e| e.to_string())?;
    let start = Utc
        .timestamp_millis_opt(after as i64)
        .single()
        .ok_or("Invalid date")?
        .with_timezone(&tz);
    let mut upcoming = schedule.after(&start);
    let date = upcoming.next().ok_or("Schedule has no future occurrence")?;
    if upcoming
        .next()
        .is_some_and(|next| next.timestamp_millis() - date.timestamp_millis() < 60_000)
    {
        return Err("Schedules must be at least one minute apart".into());
    }
    Ok(date.timestamp_millis() as u64)
}
pub fn wall_slot(time: u64, timezone: &str) -> Option<String> {
    let tz = chrono_tz::Tz::from_str(timezone).ok()?;
    Some(
        Utc.timestamp_millis_opt(time as i64)
            .single()?
            .with_timezone(&tz)
            .format("%Y-%m-%d %H:%M")
            .to_string(),
    )
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn weekdays_follow_standard_cron() {
        let friday = chrono::DateTime::parse_from_rfc3339("2026-11-06T18:00:00Z")
            .unwrap()
            .timestamp_millis() as u64;
        let monday = chrono::DateTime::parse_from_rfc3339("2026-11-09T17:00:00Z")
            .unwrap()
            .timestamp_millis() as u64;
        assert_eq!(
            next("0 9 * * 1-5", "America/Los_Angeles", friday).unwrap(),
            monday
        );
        assert_eq!(
            next("0 9 * * MON-FRI", "America/Los_Angeles", friday).unwrap(),
            monday
        );
    }
    #[test]
    fn timezone_and_invalid_rules() {
        let t = 1700000000000;
        assert!(next("0 9 * * *", "America/Los_Angeles", t).unwrap() > t);
        assert!(next("invalid", "UTC", t).is_err());
        assert!(next("* * * * * *", "UTC", t).is_err());
        assert!(next("0 9 * * *", "bad-zone", t).is_err());
    }
    fn stamp(date: &str) -> u64 {
        chrono::DateTime::parse_from_rfc3339(date)
            .unwrap()
            .timestamp_millis() as u64
    }
    #[test]
    fn schedule_entries_form_a_union_of_days_and_times() {
        let rules = "0 9 * * 1,3,5\n30 15 * * 1,2,4";
        let mut cursor = stamp("2026-11-09T00:00:00Z");
        for expected in [
            "2026-11-09T09:00:00Z",
            "2026-11-09T15:30:00Z",
            "2026-11-10T15:30:00Z",
            "2026-11-11T09:00:00Z",
            "2026-11-12T15:30:00Z",
            "2026-11-13T09:00:00Z",
            "2026-11-16T09:00:00Z",
        ] {
            cursor = next(rules, "UTC", cursor).unwrap();
            assert_eq!(cursor, stamp(expected));
        }
        assert_eq!(
            next(rules, "America/Los_Angeles", stamp("2026-11-09T00:00:00Z")).unwrap(),
            stamp("2026-11-09T17:00:00Z")
        );
    }
    #[test]
    fn coincident_entries_produce_one_timestamp_and_validate_all_rows() {
        let rules = "0 9 * * 1,3,5\n0 9 * * 1,2,4";
        let monday = next(rules, "UTC", stamp("2026-11-09T00:00:00Z")).unwrap();
        assert_eq!(monday, stamp("2026-11-09T09:00:00Z"));
        assert_eq!(
            next(rules, "UTC", monday).unwrap(),
            stamp("2026-11-10T09:00:00Z")
        );
        assert!(next("0 9 * * *\nbad", "UTC", monday)
            .unwrap_err()
            .starts_with("Schedule 2:"));
        assert!(next("0 9 * * *\n", "UTC", monday).is_err());
        assert!(next(&vec!["0 9 * * *"; 33].join("\n"), "UTC", monday).is_err());
    }
    #[test]
    fn multiple_entries_survive_record_roundtrip_without_migrating_legacy_data() {
        let mut record: Schedule = serde_json::from_value(serde_json::json!({
            "id":"routine", "name":"Review", "project":"removed-project", "account":"removed-account",
            "routing":"fixed", "cron":"0 9 * * 1-5", "timezone":"UTC", "prompt":"Review", "enabled":false
        })).unwrap();
        let after = stamp("2026-11-09T00:00:00Z");
        assert_eq!(
            next(&record.cron, &record.timezone, after).unwrap(),
            stamp("2026-11-09T09:00:00Z")
        );
        record.cron = "0 9 * * 1,3,5\n30 15 * * 1,2,4".into();
        let restored: Schedule =
            serde_json::from_str(&serde_json::to_string(&record).unwrap()).unwrap();
        assert_eq!(restored.cron, record.cron);
        assert!(!restored.enabled);
        assert_eq!(
            next(&restored.cron, &restored.timezone, after).unwrap(),
            stamp("2026-11-09T09:00:00Z")
        );
    }

    fn ending(date: Option<&str>, timezone: &str) -> Schedule {
        serde_json::from_value(serde_json::json!({"id":"routine","name":"Review","project":"removed-project","account":"removed-account","routing":"fixed","cron":"0 9 * * *\n30 23 * * *","timezone":timezone,"prompt":"Review","enabled":true,"end_date":date})).unwrap()
    }
    #[test]
    fn schedule_end_date_is_inclusive_in_its_timezone_and_handles_dst() {
        let routine = ending(Some("2026-11-01"), "America/Los_Angeles");
        assert!(routine
            .allows_automatic_at(stamp("2026-11-02T07:59:59Z"))
            .unwrap());
        assert!(!routine
            .allows_automatic_at(stamp("2026-11-02T08:00:00Z"))
            .unwrap());
        assert_eq!(
            routine
                .next_automatic(stamp("2026-11-02T06:00:00Z"))
                .unwrap(),
            Some(stamp("2026-11-02T07:30:00Z"))
        );
        assert_eq!(
            routine
                .next_automatic(stamp("2026-11-02T07:30:00Z"))
                .unwrap(),
            None
        );
        let spring = ending(Some("2026-03-08"), "America/Los_Angeles");
        assert!(spring
            .allows_automatic_at(stamp("2026-03-09T06:59:59Z"))
            .unwrap());
        assert!(!spring
            .allows_automatic_at(stamp("2026-03-09T07:00:00Z"))
            .unwrap());
    }
    #[test]
    fn a_cutoff_time_given_as_end_date_becomes_limits_that_stop_exactly_there() {
        let fix = |cron: &str, end: &str, now: &str| {
            let s: Schedule = serde_json::from_value(serde_json::json!({
                "id":"", "name":"n", "project":"p", "account":"a", "routing":"fixed", "cron":cron,
                "timezone":"America/Los_Angeles", "prompt":"x", "enabled":true, "end_date":end
            }))
            .unwrap();
            s.stop_at_instant(stamp(now))
        };
        let day = |cron: Option<&str>| Some(StopFix::Day { cron: cron.map(str::to_owned), end_date: "2026-12-24".into() });
        // Proposal 40de6727: every ten minutes until 10:59:05. A hard stop, however late it is approved.
        assert_eq!(fix("*/10 * * * *", "2026-12-24T10:59:05-08:00", "2026-12-24T16:59:26Z"), day(Some("*/10 8-10 * * *")));
        // Already bounded by its hours: only the date was wrong. The same instant in UTC, or without an offset, is the same day.
        for end in ["2026-12-24T10:59:05-08:00", "2026-12-24T18:59:05Z", "2026-12-24T10:59:05", "2026-12-24 10:59"] {
            assert_eq!(fix("*/10 9,10 * * *", end, "2026-12-24T17:01:59Z"), day(None), "{end}");
        }
        // Proposal 11d5aed2: 10:16 is inside an hour that would run on, so only a count can stop there (07:26 to 10:16).
        assert_eq!(fix("6,16,26,36,46,56 * * * *", "2026-12-24T10:16:59-08:00", "2026-12-24T15:17:28Z"), Some(StopFix::Runs(18)));
        // Across midnight the hours cannot be narrowed either.
        assert_eq!(fix("0 * * * *", "2026-12-25T01:30:00-08:00", "2026-12-25T06:30:00Z"), Some(StopFix::Runs(3)));
        // Nothing to suggest: passed, no run before it, a plain date, nonsense.
        for (end, now) in [("2026-12-24T08:00:00-08:00", "2026-12-24T17:00:00Z"), ("2026-12-24T09:05:00-08:00", "2026-12-24T17:01:00Z"), ("2026-12-24", "2026-12-24T17:00:00Z"), ("soon", "2026-12-24T17:00:00Z")] {
            assert_eq!(fix("*/10 * * * *", end, now), None, "{end}");
        }
    }
    #[test]
    fn schedule_end_date_validation_clear_extension_and_persistence() {
        let now = stamp("2026-11-09T00:00:00Z");
        let mut routine = ending(Some("2026-11-08"), "UTC");
        assert_eq!(routine.next_automatic(now).unwrap(), None);
        routine.end_date = Some("2026-11-10".into());
        assert!(routine.next_automatic(now).unwrap().is_some());
        let restored: Schedule =
            serde_json::from_str(&serde_json::to_string(&routine).unwrap()).unwrap();
        assert_eq!(restored.end_date, routine.end_date);
        routine.end_date = None;
        assert!(routine.next_automatic(now).unwrap().is_some());
        for invalid in ["2026-02-30", "2026-1-1", ""] {
            routine.end_date = Some(invalid.into());
            assert!(routine.next_automatic(now).is_err());
        }
    }

    #[test]
    fn schedule_run_limit_counts_started_runs_and_reserves_uncertain_dispatch() {
        let mut routine = ending(None, "UTC");
        routine.max_runs = Some(2);
        for (index, state) in ["skipped", "missed", "blocked"].iter().enumerate() {
            routine.runs.push(Run {
                id: index.to_string(),
                due: 0,
                state: state.to_string(),
                session: None,
                reason: None,
                ..Default::default()
            });
        }
        assert!(!routine.run_limit_reached());
        routine.runs.push(Run {
            id: "started".into(),
            due: 1,
            state: "failed".into(),
            session: Some("deleted-session".into()),
            reason: None,
            ..Default::default()
        });
        assert!(!routine.run_limit_reached());
        routine.runs.push(Run {
            id: "unknown".into(),
            due: 2,
            state: "uncertain".into(),
            session: None,
            reason: None,
            ..Default::default()
        });
        assert!(routine.run_limit_reached());
        assert_eq!(
            routine
                .next_automatic(stamp("2026-11-09T00:00:00Z"))
                .unwrap(),
            None
        );
        let restored: Schedule =
            serde_json::from_str(&serde_json::to_string(&routine).unwrap()).unwrap();
        assert!(restored.run_limit_reached());
        routine.max_runs = Some(3);
        assert!(routine
            .next_automatic(stamp("2026-11-09T00:00:00Z"))
            .unwrap()
            .is_some());
        routine.max_runs = Some(0);
        assert!(routine.validate_stop().is_err());
        routine.max_runs = Some(1);
        routine.end_date = Some("2027-01-01".into());
        assert!(routine.validate_stop().is_err());
    }

    fn routine_thread() -> Session {
        serde_json::from_value(serde_json::json!({"id":"thread","project":"removed-project","account":"removed-account","title":"Existing thread","status":"done","updated":1,"provider_id":"existing-provider-session","messages":[],"pending":null,"error":null,"requests":["first"]})).unwrap()
    }
    #[test]
    fn schedule_thread_target_preserves_binding_and_rejects_unavailable_threads() {
        let mut routine = ending(None, "UTC");
        let mut thread = routine_thread();
        assert!(routine.target_thread(&[thread.clone()]).unwrap().is_none());
        routine.new_chat = false;
        assert!(routine.target_thread(&[thread.clone()]).is_err());
        routine.thread = Some(thread.id.clone());
        assert_eq!(
            routine
                .target_thread(&[thread.clone()])
                .unwrap()
                .unwrap()
                .account,
            "removed-account"
        );
        thread.project = "another-project".into();
        assert!(routine.target_thread(&[thread.clone()]).is_err());
        thread.project = routine.project.clone();
        thread.archived = true;
        assert!(routine.target_thread(&[thread.clone()]).is_err());
        thread.archived = false;
        thread.provider_id = None;
        assert!(routine.target_thread(&[thread]).is_err());
    }
    #[test]
    fn schedule_important_notifications_quiet_success_attention_and_dedup() {
        let mut quiet = Run {
            id: "quiet".into(),
            state: "done".into(),
            ..Default::default()
        };
        quiet.queue_notice("Review", Some("important"), "No important updates.");
        assert!(quiet.notices.is_empty());
        quiet.queue_notice("Review", Some("all"), "No important updates.");
        assert_eq!(quiet.notices.len(), 1);
        quiet.queue_notice("Review", Some("all"), "No important updates.");
        assert_eq!(quiet.notices.len(), 1);
        for state in ["waiting", "failed", "blocked", "interrupted", "uncertain"] {
            let mut run = Run {
                id: state.into(),
                state: state.into(),
                ..Default::default()
            };
            run.queue_notice("Review", Some("important"), "");
            assert_eq!(run.notices.len(), 1);
        }
        let mut finding = Run {
            id: "finding".into(),
            state: "done".into(),
            ..Default::default()
        };
        finding.queue_notice("Review", None, "Action required");
        assert!(finding.notices.is_empty());
        finding.queue_notice("Review", Some("important"), "Action required");
        assert_eq!(finding.notices[0].body, "Action required");
    }
    #[test]
    fn schedule_reused_thread_freezes_history_and_reads_only_current_turn() {
        let mut routine = ending(None, "UTC");
        routine.notifications = Some("important".into());
        routine.runs.push(Run {
            id: "first".into(),
            state: "starting".into(),
            ..Default::default()
        });
        let mut thread = routine_thread();
        thread.messages = vec![
            crate::runtime::Message {
                id: "u1".into(),
                role: "user".into(),
                text: "Check".into(),
                attachments: vec![],
                origin: None,
                at: None,
                full: None,
                quotes: vec![],
                dispatch: None,
                report_back: None,
                callback: None,
            },
            crate::runtime::Message {
                id: "a1".into(),
                role: "assistant".into(),
                text: "Action required".into(),
                attachments: vec![],
                origin: None,
                at: None,
                full: None,
                quotes: vec![],
                dispatch: None,
                report_back: None,
                callback: None,
            },
        ];
        routine.observe_session(&thread);
        assert!(routine.runs[0].finished);
        assert_eq!(routine.runs[0].notices.len(), 1);
        routine.runs.push(Run {
            id: "second".into(),
            state: "starting".into(),
            ..Default::default()
        });
        thread.requests.push("second".into());
        thread.status = "running".into();
        routine.observe_session(&thread);
        assert_eq!(routine.runs[0].state, "done");
        thread.messages.push(crate::runtime::Message {
            id: "u2".into(),
            role: "user".into(),
            text: "Check again".into(),
            attachments: vec![],
            origin: None,
            at: None,
            full: None,
            quotes: vec![],
            dispatch: None,
            report_back: None,
            callback: None,
        });
        thread.messages.push(crate::runtime::Message {
            id: "a2".into(),
            role: "assistant".into(),
            text: "No important updates.".into(),
            attachments: vec![],
            origin: None,
            at: None,
            full: None,
            quotes: vec![],
            dispatch: None,
            report_back: None,
            callback: None,
        });
        thread.status = "done".into();
        routine.observe_session(&thread);
        assert!(routine.runs[1].notices.is_empty());
        assert!(routine.runs[1].finished);
        routine.max_runs = Some(2);
        assert!(routine.run_limit_reached());
    }

    fn turn_message(id: &str, role: &str, text: &str) -> crate::runtime::Message {
        crate::runtime::Message {
            id: id.into(),
            role: role.into(),
            text: text.into(),
            attachments: vec![],
            origin: None,
            at: None,
            full: None,
            quotes: vec![],
            dispatch: None,
            report_back: None,
            callback: None,
        }
    }
    fn observed(run_id: &str, messages: Vec<crate::runtime::Message>) -> Run {
        let mut routine = ending(None, "UTC");
        routine.notifications = Some("important".into());
        routine.runs.push(Run {
            id: run_id.into(),
            state: "starting".into(),
            ..Default::default()
        });
        let mut thread = routine_thread();
        thread.requests = vec!["older".into(), run_id.into()];
        thread.messages = messages;
        routine.observe_session(&thread);
        routine.runs.remove(0)
    }
    #[test]
    fn schedule_failed_reply_is_recorded_failed_with_attention_notice() {
        let run = observed(
            "r",
            vec![
                turn_message("u", "user", "Go"),
                turn_message("a", "assistant", "FAILED: no login\nmore detail"),
            ],
        );
        assert_eq!(run.state, "failed");
        assert_eq!(run.reason.as_deref(), Some("FAILED: no login"));
        assert!(run.finished);
        assert_eq!(run.notices[0].title, "Review · Needs attention");
        let ok = observed(
            "r",
            vec![
                turn_message("u", "user", "Go"),
                turn_message("a", "assistant", "Did not FAILED: here"),
            ],
        );
        assert_eq!(ok.state, "done");
    }
    #[test]
    fn failed_runs_record_their_failure_class_and_account() {
        let observe = |error: &str| {
            let mut routine = ending(None, "UTC");
            routine.notifications = Some("important".into());
            routine.runs.push(Run {
                id: "r".into(),
                state: "starting".into(),
                account: Some("acct".into()),
                ..Default::default()
            });
            let mut thread = routine_thread();
            thread.requests = vec!["r".into()];
            thread.status = "failed".into();
            thread.error = Some(error.into());
            thread.messages = vec![turn_message("u", "user", "Go")];
            let failed = routine.observe_session(&thread);
            (routine.runs.remove(0), failed)
        };
        let (run, failed) = observe("Claude usage limit reached. Your limit will reset at 4pm");
        assert_eq!(run.state, "failed");
        assert_eq!(run.failure_class.as_deref(), Some("usage_limit"));
        assert_eq!(run.account.as_deref(), Some("acct"));
        assert_eq!(
            failed,
            vec![("r".into(), Some("acct".into()), "usage_limit".into())]
        );
        assert!(
            run.notices[0]
                .body
                .starts_with("The agent hit its usage limit."),
            "{}",
            run.notices[0].body
        );
        let (run, _) = observe("No available model at this level on this account");
        assert_eq!(run.failure_class.as_deref(), Some("model_unavailable"));
        assert!(!run.notices[0].body.contains("usage limit"));
        let (run, _) = observe("something broke");
        assert_eq!(run.failure_class.as_deref(), Some("other"));
    }
    #[test]
    fn schedule_mac_locked_turn_is_blocked_pending_and_scoped_to_its_turn() {
        let run = observed(
            "r",
            vec![
                turn_message("u", "user", "Go"),
                turn_message("t", "tool", "{\"error\":\"mac_locked\"}"),
                turn_message("a", "assistant", "FAILED: Mac is locked"),
            ],
        );
        assert_eq!(run.state, "blocked");
        assert_eq!(run.lock_retry.as_deref(), Some("pending"));
        assert!(run.reason.as_deref().unwrap().starts_with("mac_locked"));
        assert_eq!(run.notices[0].title, "Review · Needs attention");
        // mac_locked only in an older turn of the same thread: not affected.
        let older = observed(
            "r",
            vec![
                turn_message("u1", "user", "Old"),
                turn_message("t1", "tool", "mac_locked"),
                turn_message("a1", "assistant", "FAILED: locked"),
                turn_message("u2", "user", "Go"),
                turn_message("a2", "assistant", "FAILED: other problem"),
            ],
        );
        assert_eq!(older.state, "failed");
        assert!(older.lock_retry.is_none());
        // A real success that saw mac_locked once and recovered stays done.
        let recovered = observed(
            "r",
            vec![
                turn_message("u", "user", "Go"),
                turn_message("t", "tool", "mac_locked"),
                turn_message("a", "assistant", "All posted."),
            ],
        );
        assert_eq!(recovered.state, "done");
        assert!(recovered.lock_retry.is_none());
        // A retry that is locked again is never retried.
        let again = observed(
            "r:unlock",
            vec![
                turn_message("u", "user", "Go"),
                turn_message("t", "tool", "mac_locked"),
                turn_message("a", "assistant", "FAILED: locked"),
            ],
        );
        assert_eq!(again.lock_retry.as_deref(), Some("expired"));
    }
    #[test]
    fn mac_locked_only_counts_when_the_tool_output_starts_with_it() {
        let grep = observed(
            "r",
            vec![
                turn_message("u", "user", "Go"),
                turn_message("t", "tool", "grep found mac_locked in main.swift"),
                turn_message("a", "assistant", "FAILED: other"),
            ],
        );
        assert_eq!(grep.state, "failed");
        assert!(grep.lock_retry.is_none());
        let json_grep = observed(
            "r",
            vec![
                turn_message("u", "user", "Go"),
                turn_message(
                    "t",
                    "tool",
                    r#"{"type":"tool_result","content":[{"type":"text","text":"main.swift:296: mac_locked: x"}]}"#,
                ),
                turn_message("a", "assistant", "FAILED: other"),
            ],
        );
        assert!(json_grep.lock_retry.is_none());
        for text in [
            "mac_locked: the Mac is locked and needs the password",
            r#"{"type":"tool_result","is_error":true,"content":[{"type":"text","text":"mac_locked: the Mac is locked"}]}"#,
            r#"{"type":"tool_result","content":"mac_locked: the Mac is locked"}"#,
        ] {
            let run = observed(
                "r",
                vec![
                    turn_message("u", "user", "Go"),
                    turn_message("t", "tool", text),
                    turn_message("a", "assistant", "FAILED: locked"),
                ],
            );
            assert_eq!(run.state, "blocked", "{text}");
        }
    }
    #[test]
    fn unlock_retry_does_not_count_toward_run_limit() {
        let mut routine = ending(None, "UTC");
        routine.max_runs = Some(1);
        routine.runs.push(Run {
            id: "s:1".into(),
            due: 1,
            state: "blocked".into(),
            session: Some("t".into()),
            lock_retry: Some("pending".into()),
            finished: true,
            ..Default::default()
        });
        assert!(routine.run_limit_reached());
        assert_eq!(routine.plan_unlock_retries(2, &[]), vec!["s:1:unlock"]);
        routine.runs[1].session = Some("t2".into());
        // Original counts once; the retry adds nothing.
        assert!(routine.run_limit_reached());
        routine.runs[0].session = None;
        assert!(!routine.run_limit_reached());
    }
    #[test]
    fn schedule_unlock_retry_plans_once_and_expires_stale_or_superseded() {
        let hour = 3_600_000u64;
        let now = 100 * hour;
        let pending = |id: &str, due: u64| Run {
            id: id.into(),
            due,
            state: "blocked".into(),
            lock_retry: Some("pending".into()),
            finished: true,
            ..Default::default()
        };
        let mut routine = ending(None, "UTC");
        routine.runs.push(pending("s:1", now - hour));
        assert_eq!(routine.plan_unlock_retries(now, &[]), vec!["s:1:unlock"]);
        assert_eq!(routine.runs[0].lock_retry.as_deref(), Some("dispatched"));
        assert_eq!(routine.runs[1].state, "dispatching");
        assert_eq!(routine.runs[1].due, now - hour);
        assert!(routine.plan_unlock_retries(now, &[]).is_empty());
        assert_eq!(routine.runs.len(), 2);
        // Stale.
        let mut stale = ending(None, "UTC");
        stale.runs.push(pending("s:1", now - 13 * hour));
        assert!(stale.plan_unlock_retries(now, &[]).is_empty());
        assert_eq!(stale.runs[0].lock_retry.as_deref(), Some("expired"));
        // Superseded by a later run that started.
        let mut later = ending(None, "UTC");
        later.runs.push(pending("s:1", now - 2 * hour));
        later.runs.push(Run {
            id: "s:2".into(),
            due: now - hour,
            state: "done".into(),
            finished: true,
            ..Default::default()
        });
        assert!(later.plan_unlock_retries(now, &[]).is_empty());
        assert_eq!(later.runs[0].lock_retry.as_deref(), Some("expired"));
        // A later run that was only skipped does not supersede.
        let mut skipped = ending(None, "UTC");
        skipped.runs.push(pending("s:1", now - 2 * hour));
        skipped.runs.push(Run {
            id: "s:2".into(),
            due: now - hour,
            state: "skipped".into(),
            finished: true,
            ..Default::default()
        });
        assert_eq!(skipped.plan_unlock_retries(now, &[]).len(), 1);
        // Disabled schedule.
        let mut off = ending(None, "UTC");
        off.enabled = false;
        off.runs.push(pending("s:1", now - hour));
        assert!(off.plan_unlock_retries(now, &[]).is_empty());
        assert_eq!(off.runs[0].lock_retry.as_deref(), Some("expired"));
        // Busy: stays pending.
        let mut busy = ending(None, "UTC");
        busy.runs.push(pending("s:1", now - hour));
        busy.runs.push(Run {
            id: "s:0".into(),
            due: now - 3 * hour,
            state: "running".into(),
            ..Default::default()
        });
        assert!(busy.plan_unlock_retries(now, &[]).is_empty());
        assert_eq!(busy.runs[0].lock_retry.as_deref(), Some("pending"));
    }

    fn win(label: &str, used: f64) -> UsageWindow {
        UsageWindow {
            label: label.into(),
            window: "weekly".into(),
            used_percent: used,
            resets_at: None,
        }
    }
    #[test]
    fn occurrences_between_counts_cron_runs_in_the_window_and_respects_cap_and_end_date() {
        let at = |text: &str| {
            chrono::DateTime::parse_from_rfc3339(text)
                .unwrap()
                .timestamp_millis() as u64
        };
        let mut daily = ending(None, "UTC");
        daily.cron = "0 9 * * *".into();
        let from = at("2026-11-02T00:00:00Z");
        // Nine o'clock on the 2nd, 3rd and 4th.
        assert_eq!(
            daily.occurrences_between(from, at("2026-11-04T12:00:00Z"), 50),
            3
        );
        // The start is exclusive, the end inclusive.
        assert_eq!(
            daily.occurrences_between(at("2026-11-02T09:00:00Z"), at("2026-11-03T09:00:00Z"), 50),
            1
        );
        assert_eq!(
            daily.occurrences_between(from, at("2026-11-02T08:59:00Z"), 50),
            0
        );
        assert_eq!(
            daily.occurrences_between(from, at("2026-11-30T00:00:00Z"), 5),
            5
        );
        let mut hourly = ending(None, "UTC");
        hourly.cron = "0 * * * *".into();
        assert_eq!(
            hourly.occurrences_between(from, from + 7 * 86_400_000, 50),
            50
        );
        let mut ends = ending(Some("2026-11-03"), "UTC");
        ends.cron = "0 9 * * *".into();
        assert_eq!(
            ends.occurrences_between(from, at("2026-11-10T00:00:00Z"), 50),
            2
        );
        let mut broken = ending(None, "UTC");
        broken.cron = "nonsense".into();
        assert_eq!(broken.occurrences_between(from, from + 86_400_000, 50), 0);
    }
    #[test]
    fn model_scoped_windows_only_affect_the_matching_model() {
        let windows = [
            win("Session", 20.0),
            win("All models", 30.0),
            win("Fable only", 98.0),
        ];
        assert_eq!(remaining_percent(&windows, "fable"), Some(2.0));
        assert_eq!(remaining_percent(&windows, "opus"), Some(70.0));
        assert_eq!(remaining_percent(&windows, ""), Some(70.0));
        let anti = [
            win("Gemini · Weekly", 95.0),
            win("Claude & GPT · Weekly", 10.0),
        ];
        assert_eq!(remaining_percent(&anti, "gemini-3-pro"), Some(5.0));
        assert_eq!(remaining_percent(&anti, "gpt-5"), Some(90.0));
        assert_eq!(remaining_percent(&anti, ""), None);
        assert_eq!(remaining_percent(&[], "x"), None);
    }
    #[test]
    fn schedules_saved_before_model_sequences_still_load() {
        let old: Schedule = serde_json::from_value(serde_json::json!({"id":"s","name":"n","project":"p","account":"a","routing":"fixed","cron":"* * * * *","timezone":"UTC","prompt":"x","enabled":true})).unwrap();
        assert!(old.models.is_empty());
        let new: Schedule = serde_json::from_value(serde_json::json!({"id":"s","name":"n","project":"p","account":"a","routing":"fixed","cron":"* * * * *","timezone":"UTC","prompt":"x","enabled":true,"models":[{"account":"a"},{"account":"b","model":"freddai-level:fast","effort":"low"}]})).unwrap();
        assert_eq!(
            new.models[1],
            ScheduleModel {
                account: "b".into(),
                model: Some("freddai-level:fast".into()),
                effort: Some("low".into()),
                speed: None,
                reserve_percent: None
            }
        );
    }
}
