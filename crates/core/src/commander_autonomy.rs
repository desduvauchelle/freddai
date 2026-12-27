//! Commander proactivity: persisted autonomy/heartbeat settings, the budgeted start gate,
//! heartbeat and due-to-do wakes, and coalesced completion notices. Pure decision functions take
//! `now` explicitly so they are unit-testable; the impure tick wires them to the runtime.
use crate::commander::{clip, write_atomic, Store, Todo, KIND};
use crate::runtime::Runtime;
use chrono::{DateTime, Local, NaiveDate, NaiveTime, TimeZone, Utc};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::{fs, sync::Mutex};

const SETTINGS_FILE: &str = "autonomy_settings.json";
const STATE_FILE: &str = "autonomy_state.json";
/// Request-id prefix shared by every automated Commander wake (heartbeat / completions / due).
/// Completion cards are notifications, never executable queue entries.
pub fn is_completion_card(id: &str) -> bool {
    id.starts_with("commander-completions-")
}

pub const WAKE_ID_PREFIX: &str = "commander-";
pub const COMPLETION_COALESCE_MINUTES: i64 = 0;
/// Minimum gap between automatic Commander wakes of any kind (completion, due, heartbeat).
pub const MIN_WAKE_GAP_MINUTES: i64 = 30;
/// The host tick runs every 2s; Commander checks run at most this often.
const TICK_EVERY_SECS: u64 = 30;
static STATE_LOCK: Mutex<()> = Mutex::new(());
/// Last tick per chief folder, so Master Chief and every manager each keep their own 30 second throttle.
static LAST_TICK: Mutex<std::collections::BTreeMap<String, u64>> =
    Mutex::new(std::collections::BTreeMap::new());
/// Serialises check-then-queue so two wake sources cannot both pass the pending-wake check.
static WAKE_LOCK: Mutex<()> = Mutex::new(());
static LAST_DEFERRED: Mutex<Option<String>> = Mutex::new(None);

// ---------------------------------------------------------------- settings

#[derive(Clone, Serialize, Deserialize, Debug, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct Autonomy {
    pub mode: String,
    pub max_concurrent: u32,
    pub daily_start_cap: u32,
    pub allowed_project_ids: Vec<String>,
    /// `auto`: Master Chief reviews finished delegations itself and only raises what needs the user. `manual`: every
    /// finished delegation is raised to the user in the conversation.
    pub review_policy: String,
}
impl Default for Autonomy {
    fn default() -> Self {
        Self {
            mode: "propose".into(),
            max_concurrent: 2,
            daily_start_cap: 5,
            allowed_project_ids: Vec::new(),
            review_policy: "auto".into(),
        }
    }
}
#[derive(Clone, Serialize, Deserialize, Debug, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct Heartbeat {
    pub enabled: bool,
    pub interval_minutes: u32,
    pub active_start: String,
    pub active_end: String,
}
impl Default for Heartbeat {
    fn default() -> Self {
        Self {
            enabled: false,
            interval_minutes: 60,
            active_start: "08:00".into(),
            active_end: "20:00".into(),
        }
    }
}
#[derive(Clone, Serialize, Deserialize, Debug, PartialEq, Default)]
#[serde(rename_all = "camelCase", default)]
pub struct Settings {
    pub autonomy: Autonomy,
    pub heartbeat: Heartbeat,
}

fn parse_hhmm(field: &str, s: &str) -> Result<NaiveTime, String> {
    let ok_shape = s.len() == 5 && s.as_bytes()[2] == b':';
    NaiveTime::parse_from_str(s, "%H:%M")
        .ok()
        .filter(|_| ok_shape)
        .ok_or_else(|| format!("{field} must be HH:MM (24-hour), got \"{s}\""))
}
pub fn validate(s: &Settings) -> Result<(), String> {
    if !matches!(s.autonomy.mode.as_str(), "propose" | "budgeted") {
        return Err(format!(
            "autonomy.mode must be \"propose\" or \"budgeted\", got \"{}\"",
            s.autonomy.mode
        ));
    }
    if !matches!(s.autonomy.review_policy.as_str(), "auto" | "manual") {
        return Err(format!(
            "autonomy.reviewPolicy must be \"auto\" or \"manual\", got \"{}\"",
            s.autonomy.review_policy
        ));
    }
    if !(1..=10).contains(&s.autonomy.max_concurrent) {
        return Err(format!(
            "autonomy.maxConcurrent must be between 1 and 10, got {}",
            s.autonomy.max_concurrent
        ));
    }
    if s.autonomy.daily_start_cap > 50 {
        return Err(format!(
            "autonomy.dailyStartCap must be between 0 and 50, got {}",
            s.autonomy.daily_start_cap
        ));
    }
    if s.heartbeat.interval_minutes < 15 {
        return Err(format!(
            "heartbeat.intervalMinutes must be at least 15, got {}",
            s.heartbeat.interval_minutes
        ));
    }
    parse_hhmm("heartbeat.activeStart", &s.heartbeat.active_start)?;
    parse_hhmm("heartbeat.activeEnd", &s.heartbeat.active_end)?;
    Ok(())
}
pub fn load_settings(store: &Store) -> Result<Settings, String> {
    let path = store.dir().join(SETTINGS_FILE);
    match fs::read(&path) {
        Ok(b) if b.iter().all(u8::is_ascii_whitespace) => Ok(Settings::default()),
        Ok(b) => {
            let s: Settings = serde_json::from_slice(&b)
                .map_err(|e| format!("Cannot read {SETTINGS_FILE} (left untouched): {e}"))?;
            validate(&s).map_err(|e| format!("Invalid {SETTINGS_FILE}: {e}"))?;
            Ok(s)
        }
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(Settings::default()),
        Err(e) => Err(format!("Cannot read {SETTINGS_FILE}: {e}")),
    }
}
pub fn save_settings(store: &Store, raw: &Value) -> Result<Settings, String> {
    let s: Settings =
        serde_json::from_value(raw.clone()).map_err(|e| format!("Invalid settings: {e}"))?;
    validate(&s)?;
    fs::create_dir_all(store.dir()).map_err(|e| e.to_string())?;
    write_atomic(
        &store.dir().join(SETTINGS_FILE),
        &serde_json::to_vec_pretty(&s).map_err(|e| e.to_string())?,
    )?;
    Ok(s)
}

// ---------------------------------------------------------------- state

#[derive(Clone, Serialize, Deserialize, Debug, PartialEq, Default)]
#[serde(rename_all = "camelCase", default)]
pub struct State {
    pub last_heartbeat: Option<String>,
    /// `todoId|due|timestamp` keys already woken for.
    pub due_fired: Vec<String>,
    pub last_completion_wake: Option<String>,
    /// Last automatic wake of any kind; drives `MIN_WAKE_GAP_MINUTES`.
    pub last_auto_wake_at: Option<String>,
    pub pending_completions: Vec<Completion>,
    /// Open to-do signatures (`id|status|title|due|check_back_at`) as of the last queued heartbeat.
    pub hb_todos: Vec<String>,
    /// Failed thread ids / needs-review to-do ids already shown to Commander by the last queued heartbeat.
    pub hb_attention: Vec<String>,
    /// `thread:card` keys of approval/question cards already recorded, so one card wakes Commander once.
    pub attention_seen: Vec<String>,
}
/// Most card keys remembered in `State::attention_seen`.
const ATTENTION_SEEN_CAP: usize = 200;
#[derive(Clone, Serialize, Deserialize, Debug, PartialEq, Default)]
pub struct Completion {
    pub id: String,
    pub title: String,
    pub status: String,
    /// RFC 3339 time the thread finished (empty on legacy state files).
    #[serde(default)]
    pub at: String,
    /// `""` for a finished thread (status done/failed); `"attention"` for a thread waiting for the user.
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub kind: String,
    /// For `attention`: what the user is being asked (question or pending action).
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub detail: String,
    /// The user's request this thread was started or messaged for (the to-do's trigger when the thread finished).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub quote: Option<crate::runtime::Quote>,
    /// Short request line (the to-do's title), snapshotted when the thread finished.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub subject: Option<String>,
    /// The thread's last assistant digest at the moment it finished.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub card: Option<crate::workspace_store::AssistantDigest>,
}
impl Completion {
    pub fn is_attention(&self) -> bool {
        self.kind == "attention"
    }
}
fn load_state(store: &Store) -> Result<State, String> {
    match fs::read(store.dir().join(STATE_FILE)) {
        Ok(b) if b.iter().all(u8::is_ascii_whitespace) => Ok(State::default()),
        Ok(b) => serde_json::from_slice(&b)
            .map_err(|e| format!("Cannot read {STATE_FILE} (left untouched): {e}")),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(State::default()),
        Err(e) => Err(format!("Cannot read {STATE_FILE}: {e}")),
    }
}
fn save_state(store: &Store, s: &State) -> Result<(), String> {
    fs::create_dir_all(store.dir()).map_err(|e| e.to_string())?;
    write_atomic(
        &store.dir().join(STATE_FILE),
        &serde_json::to_vec_pretty(s).map_err(|e| e.to_string())?,
    )
}
#[cfg(test)]
pub(crate) fn with_state_for_test(store: &Store, f: impl FnOnce(&mut State)) {
    with_state(store, f).unwrap();
}
fn with_state<T>(store: &Store, f: impl FnOnce(&mut State) -> T) -> Result<T, String> {
    let _g = STATE_LOCK.lock().unwrap();
    let mut s = load_state(store)?;
    let out = f(&mut s);
    save_state(store, &s)?;
    Ok(out)
}

// ---------------------------------------------------------------- pure decisions

pub(crate) fn parse_ts(s: &str) -> Option<DateTime<Utc>> {
    DateTime::parse_from_rfc3339(s)
        .ok()
        .map(|t| t.with_timezone(&Utc))
}
/// Is `now` (local) inside the active window? A window whose end is before its start wraps midnight.
pub fn in_active_window(h: &Heartbeat, now: DateTime<Local>) -> bool {
    let (Ok(start), Ok(end)) = (
        parse_hhmm("start", &h.active_start),
        parse_hhmm("end", &h.active_end),
    ) else {
        return false;
    };
    let t = now.time();
    if start <= end {
        t >= start && t < end
    } else {
        t >= start || t < end
    }
}
pub fn heartbeat_due(h: &Heartbeat, last: Option<DateTime<Utc>>, now: DateTime<Local>) -> bool {
    if !h.enabled || !in_active_window(h, now) {
        return false;
    }
    match last {
        None => true,
        Some(last) => {
            now.with_timezone(&Utc) - last >= chrono::Duration::minutes(h.interval_minutes as i64)
        }
    }
}
/// Parses a to-do timestamp: RFC 3339, or a bare date (treated as the start of that local day).
fn todo_time(s: &str) -> Option<DateTime<Utc>> {
    parse_ts(s).or_else(|| {
        let d = NaiveDate::parse_from_str(s.trim(), "%Y-%m-%d").ok()?;
        Local
            .from_local_datetime(&d.and_hms_opt(0, 0, 0)?)
            .earliest()
            .map(|t| t.with_timezone(&Utc))
    })
}
/// A due or check-back time that has passed on an open to-do and has not yet woken Commander.
#[derive(Debug, PartialEq, Clone)]
pub struct DueWake {
    pub key: String,
    pub todo_id: String,
    pub title: String,
    pub kind: &'static str,
    pub at: String,
}
pub fn due_wakes(todos: &[Todo], fired: &[String], now: DateTime<Utc>) -> Vec<DueWake> {
    let mut out = Vec::new();
    for t in todos
        .iter()
        .filter(|t| matches!(t.status.as_str(), "open" | "in_progress"))
    {
        for (kind, value) in [("due", &t.due), ("check_back_at", &t.check_back_at)] {
            let Some(at) = value else { continue };
            let Some(when) = todo_time(at) else { continue };
            let key = format!("{}|{kind}|{at}", t.id);
            if when <= now && !fired.contains(&key) {
                out.push(DueWake {
                    key,
                    todo_id: t.id.clone(),
                    title: t.title.clone(),
                    kind,
                    at: at.clone(),
                });
            }
        }
    }
    out
}
fn stamp(now: DateTime<Utc>) -> String {
    now.to_rfc3339_opts(chrono::SecondsFormat::Millis, true)
}
/// Record a finished thread for the next coalesced notice (deduped by thread id).
pub fn completion_push(s: &mut State, c: Completion) {
    if !s
        .pending_completions
        .iter()
        .any(|p| p.id == c.id && p.kind == c.kind)
    {
        s.pending_completions.push(c);
    }
}
/// The trigger can land after a very fast thread's completion was recorded: give that pending completion its quote.
pub(crate) fn backfill_completion_quote(
    store: &Store,
    thread: &str,
    quote: &crate::runtime::Quote,
) -> Result<(), String> {
    with_state(store, |s| {
        for c in s
            .pending_completions
            .iter_mut()
            .filter(|c| c.id == thread && c.quote.is_none())
        {
            c.quote = Some(quote.clone());
        }
    })
}
pub fn record_completion(store: &Store, c: Completion) -> Result<(), String> {
    with_state(store, |s| completion_push(s, c))
}
/// Record that a thread waits for the user. `key` identifies the card; the same card is recorded once
/// even after its notice was delivered. Returns false when it was already recorded.
pub fn record_attention(store: &Store, key: &str, c: Completion) -> Result<bool, String> {
    with_state(store, |s| {
        if s.attention_seen.iter().any(|k| k == key) {
            return false;
        }
        s.attention_seen.push(key.to_owned());
        let excess = s.attention_seen.len().saturating_sub(ATTENTION_SEEN_CAP);
        s.attention_seen.drain(..excess);
        completion_push(s, c);
        true
    })
}
pub fn pending_completions(store: &Store) -> Vec<Completion> {
    load_state(store)
        .map(|s| s.pending_completions)
        .unwrap_or_default()
}
/// True when at least `MIN_WAKE_GAP_MINUTES` have passed since the last automatic wake.
pub fn wake_gap_ok(s: &State, now: DateTime<Utc>) -> bool {
    s.last_auto_wake_at
        .as_deref()
        .and_then(parse_ts)
        .is_none_or(|last| now - last >= chrono::Duration::minutes(MIN_WAKE_GAP_MINUTES))
}
/// True when the oldest pending completion has waited out the coalescing window.
pub fn completions_coalesced(s: &State, now: DateTime<Utc>) -> bool {
    s.pending_completions
        .iter()
        .map(|c| {
            parse_ts(&c.at).unwrap_or(now - chrono::Duration::minutes(COMPLETION_COALESCE_MINUTES))
        })
        .min()
        .is_some_and(|oldest| {
            now - oldest >= chrono::Duration::minutes(COMPLETION_COALESCE_MINUTES)
        })
}
/// Result of revalidating one queued notice (see `revalidate_review_report`).
#[derive(Debug, PartialEq, Default)]
pub(crate) struct Revalidation {
    /// False when the whole notice must leave the queue (nothing in it is still relevant).
    pub keep: bool,
    /// `(thread, reason)` of every entry removed from the notice.
    pub dropped: Vec<(String, &'static str)>,
}
/// Entries of a wake message: `(thread id, text after "): ")` of each `- <title> (thread <id>): <rest>` line.
fn wake_entries(prompt: &str) -> Vec<(String, String)> {
    prompt
        .lines()
        .filter_map(|line| {
            let (_, tail) = line.strip_prefix("- ")?.rsplit_once(" (thread ")?;
            let (id, rest) = tail.split_once("): ")?;
            Some((id.to_owned(), rest.to_owned()))
        })
        .collect()
}
/// Threads of the finished (non-attention) entries of a wake message: the ones whose watch ends with its delivery.
pub(crate) fn finished_threads_of(prompt: &str) -> Vec<String> {
    wake_entries(prompt)
        .into_iter()
        .filter(|(_, rest)| !rest.starts_with(ATTENTION_LEAD))
        .map(|(id, _)| id)
        .collect()
}
/// Named event for a queued Commander wake (or one of its lines) that left the queue without being dispatched.
/// Ids and reasons only, never the message text.
pub(crate) fn log_wake_dropped(wake: &str, prompt: &str, reason: &str) {
    let threads: Vec<String> = wake_entries(prompt).into_iter().map(|(id, _)| id).collect();
    eprintln!(
        "{}",
        json!({"event":"commander.wake_dropped","wake":wake,"threads":threads,"reason":reason})
    );
}
/// Revalidate notices already in the FIFO before the monitoring policy changed.
/// User messages and other wake types are left intact; old review batches are
/// rebuilt from recorded origins, never from a to-do link or a title match.
/// Every removed entry is a named `commander.wake_dropped` event.
pub(crate) fn revalidate_review(
    message: &mut crate::runtime::QueuedMessage,
    sessions: &[crate::runtime::Session],
) -> bool {
    let report = revalidate_review_report(message, sessions);
    for (thread, reason) in &report.dropped {
        eprintln!(
            "{}",
            json!({"event":"commander.wake_dropped","wake":message.id,"threads":[thread],"scope":"line","reason":reason})
        );
    }
    if !report.keep {
        eprintln!(
            "{}",
            json!({"event":"commander.wake_dropped","wake":message.id,"threads":report.dropped.iter().map(|(t, _)| t).collect::<Vec<_>>(),"scope":"whole","reason":"no_relevant_threads"})
        );
    }
    report.keep
}
/// [`revalidate_review`] without the logging: says what was removed. A notice with nothing to remove is untouched.
pub(crate) fn revalidate_review_report(
    message: &mut crate::runtime::QueuedMessage,
    sessions: &[crate::runtime::Session],
) -> Revalidation {
    if !message.id.starts_with("commander-wake-batch-") {
        return Revalidation {
            keep: true,
            dropped: vec![],
        };
    }
    let mut dropped: Vec<(String, &'static str)> = Vec::new();
    let batch: Vec<Completion> = wake_entries(&message.prompt)
        .into_iter()
        .filter_map(|(id, rest)| {
            let Some(thread) = sessions.iter().find(|s| s.id == id) else {
                dropped.push((id, "thread_missing"));
                return None;
            };
            if !crate::commander::completion_is_relevant(
                thread.origin.as_ref(),
                thread.commander_watch,
            ) {
                dropped.push((id, "not_watched_or_delegated"));
                return None;
            }
            let detail = rest.strip_prefix(ATTENTION_LEAD).map(str::to_owned);
            // Keep the "answers the user's request" excerpt of a finished line (the queued options still carry the quote ids).
            let quote = rest
                .split_once(ANSWERS_LEAD)
                .map(|(_, e)| crate::runtime::Quote {
                    id: String::new(),
                    author: "user".into(),
                    excerpt: e.trim().trim_matches('"').to_owned(),
                });
            Some(Completion {
                id: thread.id.clone(),
                title: clip(&thread.title, 80),
                status: thread.status.clone(),
                kind: if detail.is_some() {
                    "attention".into()
                } else {
                    String::new()
                },
                detail: detail.unwrap_or_default(),
                quote,
                ..Default::default()
            })
        })
        .collect();
    if batch.is_empty() {
        return Revalidation {
            keep: false,
            dropped,
        };
    }
    if !dropped.is_empty() {
        if let Some(callback) = &mut message.options.callback {
            callback.targets.retain(|target| batch.iter().any(|c| c.id == target.thread));
        }
        // Rebuild only what changed; keep the report-owed lines of the threads that stay.
        let owed: Vec<(String, String)> = owed_entries(&message.prompt)
            .into_iter()
            .filter(|(thread, _)| batch.iter().any(|c| &c.id == thread))
            .collect();
        message.prompt = completion_message_with_reports(&batch, "auto", &owed);
    }
    Revalidation {
        keep: true,
        dropped,
    }
}
/// `(thread, mode)` of the "report owed" lines of a wake message.
fn owed_entries(prompt: &str) -> Vec<(String, String)> {
    prompt
        .lines()
        .filter_map(|line| {
            let tail = line.strip_prefix("* ")?;
            let (_, rest) = tail.rsplit_once(" [thread ")?;
            let (id, text) = rest.split_once("]: ")?;
            let mode = if text.contains("status only") {
                crate::report_back::MODE_STATUS
            } else {
                crate::report_back::MODE_RESULT
            };
            Some((id.to_owned(), mode.to_owned()))
        })
        .collect()
}

/// A queued wake's text with the "report owed" line of `thread` removed (and the whole owed section when no owed line
/// is left), for a report that was delivered after the wake was queued. `None` when `thread` has no owed line there.
/// Used so a wake dispatched later never tells the chief to repeat what the user already has.
pub(crate) fn without_owed(prompt: &str, thread: &str) -> Option<String> {
    let marker = format!(" [thread {thread}]: ");
    let is_owed_line = |l: &str| l.starts_with("* ") && l.contains(" [thread ");
    if !prompt.lines().any(|l| is_owed_line(l) && l.contains(&marker)) {
        return None;
    }
    let kept: Vec<&str> = prompt
        .lines()
        .filter(|l| !(is_owed_line(l) && l.contains(&marker)))
        .collect();
    let any_left = kept.iter().any(|l| is_owed_line(l));
    let lines: Vec<&str> = kept
        .into_iter()
        .filter(|l| {
            any_left
                || !(l.starts_with("Reports owed to the user")
                    || *l == crate::report_back::OWED_DELIVERED_HINT)
        })
        .collect();
    Some(lines.join("\n").trim_end().to_owned())
}

/// Line lead of an attention entry in a wake message: `- <title> (thread <id>): waiting for the user — <detail>`.
const ATTENTION_LEAD: &str = "waiting for the user \u{2014} ";
/// Distinct quotes of a batch, in order, at most `MAX_REPLY_QUOTES`: what the chief's report turn quotes.
fn reply_quotes_of(batch: &[Completion]) -> Vec<crate::runtime::Quote> {
    let mut out: Vec<crate::runtime::Quote> = Vec::new();
    for q in batch
        .iter()
        .filter_map(|c| c.quote.as_ref())
        .filter(|q| !q.id.is_empty())
    {
        if out.len() < crate::runtime::MAX_REPLY_QUOTES && !out.iter().any(|o| o.id == q.id) {
            out.push(q.clone());
        }
    }
    out
}
/// Tail of a finished-thread line whose thread answers a user request: ` — answers the user's request: "<excerpt>"`.
const ANSWERS_LEAD: &str = " \u{2014} answers the user's request: ";
/// How the chief words a report to the user about a finished delegated thread (appended to the wake instruction).
pub(crate) const REPORT_FORMAT: &str = "When you do post a report to the user about a thread, keep it compact, in this order: `**REQUEST:** ` one short sentence with the goal of the work in plain words (never the user's dictated message verbatim); then 1 to 3 short sentences on what happened, with no file lists and no git state; then `**PROOF:** ` one short phrase saying what was actually exercised (for example \"Checked on phone\" or \"Tested locally, 13 checks pass, not deployed\"), with the thread's screenshot as a markdown image on its own line right after if it made one, and leave PROOF out when nothing was verified and say so in those sentences; then `**DECIDE:** ` or `**YOU CHECK:** ` only when the user must decide or check something, one exact question answerable in a few words, never both and never more than one.";
pub fn completion_message(batch: &[Completion]) -> String {
    completion_message_for(batch, "auto")
}
/// Notice for a batch, worded for the chief's review policy.
pub fn completion_message_for(batch: &[Completion], review_policy: &str) -> String {
    completion_message_with_reports(batch, review_policy, &[])
}
/// [`completion_message_for`] plus one explicit "report owed" line per `(thread, mode)` in `owed`: those threads
/// have a durable report-back obligation, so even an accepted result is reported to the user in this conversation.
/// Threads without one are told to end the turn with no text at all after an accepted result.
pub fn completion_message_with_reports(
    batch: &[Completion],
    review_policy: &str,
    _owed: &[(String, String)],
) -> String {
    let finished: Vec<&Completion> = batch.iter().filter(|c| !c.is_attention()).collect();
    let waiting: Vec<&Completion> = batch.iter().filter(|c| c.is_attention()).collect();
    let mut parts = Vec::new();
    if !finished.is_empty() {
        let list = finished
            .iter()
            .map(|c| {
                let answers = c
                    .quote
                    .as_ref()
                    .map(|q| {
                        format!(
                            "{ANSWERS_LEAD}\"{}\"",
                            crate::runtime::quote_excerpt(&q.excerpt, 120)
                        )
                    })
                    .unwrap_or_default();
                format!(
                    "- {} (thread {}): {}{answers}",
                    clip(&c.title, 80),
                    c.id,
                    c.status
                )
            })
            .collect::<Vec<_>>()
            .join("\n");
        let instruction = if review_policy == "manual" {
            "Review policy: manual. Do a light review of each: read it with freddai_read_thread (thread ID required, 20 messages per page, maximum 50, follow messages.next_offset), fill verification[] on its to-do via freddai_todo_update, then post one short message to the user in your voice with links."
        } else {
            "Review policy: auto (the user wants set and forget). For each finished thread, read it with freddai_read_thread (thread ID required, 20 messages per page, maximum 50, follow messages.next_offset), compare the result and its proof against the user's original request (the quoted trigger) and the to-do, then call freddai_review_result exactly once per to-do. Use accepted when the work is done and proven (verification[] with a met row per thing asked and its evidence). After accepted, end your turn at once with NO text at all: no confirmation, no summary, no note that you are staying silent (the host posts the finished-result card to the user; any text you write is shown on top of it). Use not_met when something is missing, then send that thread a corrective message with freddai_send_message saying exactly what is missing, and post NO text. Use needs_user only when a human decision is truly required, the thread says NEEDS YOUR CHECK, DECISION NEEDED or BLOCKED, or the result cannot be verified: write ONE short question in user_question and post ONE short chat message with the thread link in the report format below. A failed thread is never accepted: use not_met to retry it, or needs_user. A thread you stopped because its work moved to another thread is neither accepted nor a question for the user: use superseded with superseded_by (the successor's thread ID) and post NO text. Always give outcome_line, one plain sentence."
        };
        // No owed-report override: the host posts the final card after `accepted`, the chief posts nothing after
        // `accepted` or `not_met`, and one short report after `needs_user`.
        parts.push(format!(
            "Delegated notice (not a user message): these threads finished. {instruction} {REPORT_FORMAT}\n{list}"
        ));
    }
    if !waiting.is_empty() {
        let list = waiting
            .iter()
            .map(|c| {
                format!(
                    "- {} (thread {}): {ATTENTION_LEAD}{}",
                    clip(&c.title, 80),
                    c.id,
                    c.detail
                )
            })
            .collect::<Vec<_>>()
            .join("\n");
        parts.push(format!("Attention notice (not a user message): these threads are stopped and waiting for the user. You cannot approve, answer or decline for them. Tell the user in your voice what is being asked (the question, or the action that needs approval) and give each thread link so they can answer it in Freddai. Read the thread with freddai_read_thread first if you need context. Do not retry or start duplicate work.\n{list}"));
    }
    parts.join("\n\n")
}
/// Ids of to-dos awaiting Master Chief's review (`in_progress` + `review_requested_at`) that are due to go to the
/// user: older than `REVIEW_TIMEOUT_MINUTES` at `now`, or all of them when `immediate`.
pub fn reviews_to_expire(todos: &[Todo], now: DateTime<Utc>, immediate: bool) -> Vec<String> {
    todos
        .iter()
        .filter(|t| t.status == "in_progress")
        .filter_map(|t| {
            let asked = t.review_requested_at.as_deref()?;
            let late = parse_ts(asked).is_none_or(|at| {
                now - at >= chrono::Duration::minutes(crate::commander::REVIEW_TIMEOUT_MINUTES)
            });
            (immediate || late).then(|| t.id.clone())
        })
        .collect()
}
/// Loud staleness path: a review nobody did is raised to the user in the conversation, never into limbo.
pub fn expire_reviews(
    store: &Store,
    now: DateTime<Utc>,
    immediate: bool,
    why: &str,
) -> Result<usize, String> {
    expire_reviews_ids(store, now, immediate, why).map(|ids| ids.len())
}
/// [`expire_reviews`] returning the to-do ids it moved to `needs_review` (a report owed on one of them is then
/// posted by the host).
pub(crate) fn expire_reviews_ids(
    store: &Store,
    now: DateTime<Utc>,
    immediate: bool,
    why: &str,
) -> Result<Vec<String>, String> {
    expire_reviews_ids_with(store, now, immediate, why, &|_| None)
}
/// [`expire_reviews_ids`] where `facts` supplies the linked thread's state: a to-do whose thread finished with a DONE or
/// RESEARCH ONLY card is accepted (done) instead of going to the user. Accepted ids are not returned.
pub(crate) fn expire_reviews_ids_with(
    store: &Store,
    now: DateTime<Utc>,
    immediate: bool,
    why: &str,
    facts: &dyn Fn(&Todo) -> Option<crate::commander::ThreadFacts>,
) -> Result<Vec<String>, String> {
    let todos = store.todos()?;
    let mut ids = reviews_to_expire(&todos, now, immediate);
    ids.retain(|id| {
        let accept = todos
            .iter()
            .find(|t| &t.id == id)
            .and_then(|t| facts(t))
            .is_some_and(|f| crate::commander::timeout_accepts(&f));
        if !accept {
            return true;
        }
        let note = "Accepted automatically: the thread finished and its final card said it was done";
        let saved = store.todo_save(&json!({"id":id,"status":"done","review_requested_at":null,"review_sendback_pending":false,"user_question":null,"completion_basis":"verified","auto_accepted":true,"completion_note":note,"note":note}), "commander");
        eprintln!(
            "{}",
            json!({"event":"review_auto_accepted","todo":id,"reason":why,"saved":saved.is_ok()})
        );
        // If the save failed the to-do must still reach the user, never sit in review limbo.
        match saved {
            Ok(_) => {
                store.log_action("review_result", &json!({"todo":id,"reason":why}), "review_auto_accepted", true, None);
                false
            }
            Err(_) => true,
        }
    });
    for id in &ids {
        store.todo_save(&json!({"id":id,"status":"needs_review","review_requested_at":null,"note":"Master Chief did not review this in time","completion_note":"Master Chief did not review this in time"}), "commander")?;
        eprintln!(
            "{}",
            json!({"event":"commander.review_timeout","todo":id,"reason":why})
        );
        store.log_action(
            "review_result",
            &json!({"todo":id,"reason":why}),
            "review_timeout",
            false,
            Some("Master Chief did not review this in time"),
        );
    }
    Ok(ids)
}
/// Log a skipped/deferred wake once per distinct reason (not every tick).
fn log_deferred_once(key: &str, event: Value) {
    let mut last = LAST_DEFERRED.lock().unwrap();
    if last.as_deref() != Some(key) {
        eprintln!("{event}");
        *last = Some(key.to_string());
    }
}
#[derive(Debug, PartialEq)]
pub enum Gate {
    Allow(String),
    Hold(String),
}
/// Decide whether a Commander `freddai_start_task` may skip user approval.
pub fn gate_decision(
    a: &Autonomy,
    project: Option<&str>,
    running: usize,
    starts_today: usize,
) -> Gate {
    if a.mode != "budgeted" {
        return Gate::Hold("autonomy mode is propose".into());
    }
    let Some(project) = project else {
        return Gate::Hold("no target project".into());
    };
    if !a.allowed_project_ids.iter().any(|p| p == project) {
        return Gate::Hold(format!("project {project} is not in allowedProjectIds"));
    }
    if running >= a.max_concurrent as usize {
        return Gate::Hold(format!(
            "concurrency limit reached ({running}/{} running)",
            a.max_concurrent
        ));
    }
    if starts_today >= a.daily_start_cap as usize {
        return Gate::Hold(format!(
            "daily start cap reached ({starts_today}/{})",
            a.daily_start_cap
        ));
    }
    Gate::Allow(format!(
        "within budget ({running}/{} running, {starts_today}/{} started today)",
        a.max_concurrent, a.daily_start_cap
    ))
}
/// Why an automated wake must not be queued right now (`None` = free to queue). At most one
/// automated wake (`commander-*` request id) may ever sit in the Commander queue.
pub fn wake_blocker(busy: bool, paused: bool, queued_ids: &[String]) -> Option<&'static str> {
    if paused {
        Some("paused")
    } else if queued_ids.iter().any(|id| id.starts_with(WAKE_ID_PREFIX)) {
        Some("pending_wake")
    } else if busy {
        Some("busy")
    } else {
        None
    }
}
/// Heartbeat only when something changed since the last one: an open to-do added/changed, a failed
/// thread or needs-review to-do not yet shown, or a completion not yet reported.
pub fn heartbeat_has_work(
    prev_todos: &[String],
    cur_todos: &[String],
    prev_attention: &[String],
    cur_attention: &[String],
    unreported_completions: usize,
) -> bool {
    unreported_completions > 0
        || cur_todos.iter().any(|t| !prev_todos.contains(t))
        || cur_attention.iter().any(|a| !prev_attention.contains(a))
}
fn heartbeat_snapshot(
    rt: &Runtime,
    chief: &crate::runtime::Project,
    todos: &[Todo],
) -> (Vec<String>, Vec<String>) {
    let open: Vec<String> = todos
        .iter()
        .filter(|t| matches!(t.status.as_str(), "open" | "in_progress"))
        .map(|t| {
            format!(
                "{}|{}|{}|{}|{}",
                t.id,
                t.status,
                t.title,
                t.due.as_deref().unwrap_or(""),
                t.check_back_at.as_deref().unwrap_or("")
            )
        })
        .collect();
    let mut attention: Vec<String> = todos
        .iter()
        .filter(|t| t.status == "needs_review")
        .map(|t| format!("todo:{}", t.id))
        .collect();
    let briefs = rt.session_briefs(None);
    let commander_id = rt.commander_project().map(|c| c.id);
    let owner = crate::commander::thread_projects(&briefs);
    let mine = |b: &crate::runtime::SessionBrief| {
        crate::commander::relevant(chief, commander_id.as_deref(), b, &owner)
    };
    attention.extend(
        briefs
            .iter()
            .filter(|b| b.live && b.status == "failed" && mine(b))
            .map(|b| format!("thread:{}", b.id)),
    );
    // Threads waiting for the user's approval or answer.
    attention.extend(
        briefs
            .iter()
            .filter(|b| b.live && b.status == "waiting" && mine(b))
            .map(|b| format!("waiting:{}", b.id)),
    );
    (open, attention)
}

pub fn heartbeat_message(a: &Autonomy, running: usize, starts_today: usize) -> String {
    let budget = if a.mode == "budgeted" {
        format!(
            "Autonomy mode: budgeted. Remaining budget: {} concurrent slot(s) free, {} start(s) left today; you may start tasks without approval only in these allowed projects: [{}]. Anything else is held for approval.",
            (a.max_concurrent as usize).saturating_sub(running),
            (a.daily_start_cap as usize).saturating_sub(starts_today),
            a.allowed_project_ids.join(", ")
        )
    } else {
        "Autonomy mode: propose. Every start is held and asked once, inline, as a Yes / No question, so propose concrete tasks with freddai_propose / freddai_start_task and let the user decide. Never re-propose something already asked (it lapses after 24 hours), and never bulk-propose.".into()
    };
    format!(
        "Heartbeat (scheduled check-in, not a user message). Review open to-dos, failed or needs-review threads, and threads waiting for the user's approval or answer, among those you started or sent a message to (you cannot approve for the user: relay what is asked, with the thread link). A to-do link alone never grants monitoring. Do not report unrelated thread completions. In propose mode propose concrete next tasks; in budgeted mode start them within budget. Post NOTHING in the chat during a heartbeat unless the user must decide something or a thread is truly blocked (then ONE short message with the thread link and the question on one `**DECIDE:**` line): never a progress line, a status line, a \"nothing to do\" line or a summary of what you checked. You may still act (propose, start, send) as allowed below; acting needs no chat message. {budget}"
    )
}

// ---------------------------------------------------------------- budget accounting

/// Commander-origin starts allowed without approval today (local date), from the actions log.
pub fn auto_starts_today(store: &Store, now: DateTime<Local>) -> usize {
    let Ok(text) = fs::read_to_string(store.dir().join("actions.log")) else {
        return 0;
    };
    let today = now.date_naive();
    text.lines()
        .filter_map(|l| serde_json::from_str::<Value>(l).ok())
        .filter(|v| {
            matches!(
                v["tool"].as_str(),
                Some("freddai_start_task" | "freddai_send_message")
            ) && v["decision"] == "auto_allowed"
                && v["ok"] == true
                && v["at"]
                    .as_str()
                    .and_then(parse_ts)
                    .is_some_and(|t| t.with_timezone(&Local).date_naive() == today)
        })
        .count()
}
pub fn running_commander_threads(rt: &Runtime) -> usize {
    let briefs = rt.session_briefs(None);
    let Some(commander) = rt.commander_project() else {
        return 0;
    };
    let owner = crate::commander::thread_projects(&briefs);
    briefs
        .iter()
        .filter(|b| {
            b.origin.as_ref().is_some_and(|o| o.kind == KIND)
                && crate::commander::relevant(&commander, Some(commander.id.as_str()), b, &owner)
                && matches!(b.status.as_str(), "running" | "starting" | "waiting")
        })
        .count()
}
/// Gate for a Commander `freddai_start_task`. Logs budget-denied holds; the caller logs the allowed start once it succeeds.
pub fn start_gate(rt: &Runtime, store: &Store, tool: &str, args: &Value) -> Gate {
    let settings = match load_settings(store) {
        Ok(s) => s,
        Err(error) => {
            eprintln!(
                "{}",
                json!({"event":"commander.autonomy_settings_failed","error":error})
            );
            return Gate::Hold(format!("autonomy settings unreadable: {error}"));
        }
    };
    let gate = gate_decision(
        &settings.autonomy,
        args["project"].as_str(),
        running_commander_threads(rt),
        auto_starts_today(store, Local::now()),
    );
    if let Gate::Hold(reason) = &gate {
        if settings.autonomy.mode == "budgeted" {
            eprintln!(
                "{}",
                json!({"event":"commander.start_budget_hold","reason":reason})
            );
            store.log_action(tool, args, "budget_denied", true, Some(reason));
        }
    }
    gate
}

// ---------------------------------------------------------------- wakes

fn target_thread(
    rt: &Runtime,
    store: &Store,
    commander_id: &str,
) -> Result<Option<crate::runtime::SessionBrief>, String> {
    Ok(crate::commander::main_thread_pub(rt, store, commander_id)?
        .and_then(|id| rt.session_brief(&id)))
}
fn is_busy(b: &crate::runtime::SessionBrief) -> bool {
    matches!(b.status.as_str(), "running" | "starting")
}
/// Blocker for the Commander thread right now; logs a `commander.wake_deferred` event when it changes.
pub(crate) fn blocker(
    rt: &Runtime,
    target: &crate::runtime::SessionBrief,
    kind: &str,
) -> Option<&'static str> {
    let (paused, ids) = rt.queue_state(&target.id);
    let reason = wake_blocker(is_busy(target), paused, &ids);
    let mut last = LAST_DEFERRED.lock().unwrap();
    match reason {
        Some(r) => {
            let key = format!("{}:{kind}:{r}", target.id);
            if last.as_deref() != Some(key.as_str()) {
                eprintln!(
                    "{}",
                    json!({"event":"commander.wake_deferred","kind":kind,"reason":r,"commander_thread":target.id})
                );
                *last = Some(key);
            }
        }
        None => *last = None,
    }
    reason
}
pub(crate) fn send(
    rt: &Runtime,
    store: &Store,
    target: &str,
    event: &str,
    detail: Value,
    message: String,
    request_id: String,
    reply_quotes: Vec<crate::runtime::Quote>,
    targets: Vec<crate::runtime::CompletionTarget>,
) -> Result<(), String> {
    let post_id = request_id.clone();
    let options = crate::runtime::LaunchOptions {
        callback: (!targets.is_empty()).then(|| crate::runtime::CompletionCallback {
            id: request_id.clone(),
            targets,
        }),
        request_id: Some(request_id),
        host_composed: true,
        reply_quotes,
        ..Default::default()
    };
    match rt.queue_message(target, message, options) {
        Ok(()) => {
            let kind = match event {
                "completions" if detail["attention_only"] == true => "attention",
                "completions" => "wake_batch",
                other => other,
            };
            let first = |one: &str, many: &str| match (&detail[one], detail[many].as_array()) {
                (Value::Null, Some(list)) if list.len() == 1 => list[0].clone(),
                (Value::Null, Some(list)) => json!(list),
                (v, _) => v.clone(),
            };
            crate::report_back::chief_post(&post_id, kind, first("thread", "threads"), first("todo", "todos"), event);
            eprintln!(
                "{}",
                json!({"event":format!("commander.wake.{event}"),"queued":true,"commander_thread":target,"detail":detail})
            );
            store.log_action(
                "wake",
                &json!({"kind":event,"detail":detail,"commander_thread":target}),
                "executed",
                true,
                None,
            );
            Ok(())
        }
        Err(error) => {
            eprintln!(
                "{}",
                json!({"event":format!("commander.wake.{event}"),"queued":false,"error":error,"detail":detail})
            );
            store.log_action(
                "wake",
                &json!({"kind":event,"detail":detail}),
                "executed",
                false,
                Some(&error),
            );
            Err(error)
        }
    }
}

/// Request id of the notice for one failed approval: one per proposal, whoever sends it.
pub(crate) fn failed_approval_id(proposal: &str) -> String {
    format!("{WAKE_ID_PREFIX}approval-failed-{proposal}")
}
/// What the AI that asked reads when the owner said yes and the call then failed. `fix`: what checking the same
/// arguments again says now, when that names a correction.
pub(crate) fn failed_approval_message(p: &crate::commander::Proposal, fix: Option<&str>) -> String {
    let mut args = p.arguments.clone();
    if let Some(prompt) = args["prompt"].as_str().map(|t| clip(t, 200)) {
        args["prompt"] = json!(prompt);
    }
    let fix = fix
        .map(|e| format!("\nCheck of the same arguments now: {e}"))
        .unwrap_or_default();
    let state = match p.tool.as_str() {
        "freddai_save_schedule" | "freddai_schedule_action" => "freddai_list_schedules",
        "freddai_start_task" | "freddai_send_message" => "freddai_list_threads",
        _ => "the matching list or read tool",
    };
    format!(
        "Approval notice (not a user message): the user approved this request, but it failed when Freddai ran it. Do not tell the user it worked. That approval is used up.\n- {} (proposal {}): {}\nTool: {}. Arguments (prompt shortened): {}{fix}\nFirst read the current state with {state} and your own later requests in this conversation: if it already exists, or a newer request for the same thing is waiting for the user, do not ask again. If the arguments were wrong, call the tool once more with only the wrong ones corrected and the full original prompt, keeping what the user wanted, including the exact stop time; that asks the user again. If you cannot fix it, tell the user in one short sentence what failed.",
        clip(&p.summary, 200),
        p.id,
        p.error.as_deref().unwrap_or("unknown error"),
        p.tool,
        clip(&args.to_string(), 1500),
    )
}
/// Tells each conversation whose approved request failed, once: right after the failure, and from the tick for one
/// that could not be queued then. The queue drops a repeat of the same request id.
pub(crate) fn notify_failed_approvals(
    rt: &Runtime,
    store: &Store,
    chief: &crate::runtime::Project,
) {
    let due = match store.proposals() {
        Ok(all) => all.into_iter().filter(|p| p.failure_notice_due),
        Err(error) => return fail(store, "approval_failed", &error),
    };
    for p in due {
        let Some(thread) = p.caller_thread.clone() else { continue };
        // Only a conversation of this chief that still exists can act on it; the card keeps showing the failure.
        let reachable = rt.session_brief(&thread).is_some_and(|b| b.project == chief.id && b.live);
        // The checks an agent's own call gets, run again now: they name the correction and count the runs still left.
        let fix = (p.tool == "freddai_save_schedule")
            .then(|| {
                let context = crate::mcp::Context {
                    project: p.caller_project.clone(),
                    thread: p.caller_thread.clone(),
                };
                crate::mcp::preflight_schedule(rt, &p.arguments, &context).err()
            })
            .flatten();
        let sent = if reachable {
            send(
                rt,
                store,
                &thread,
                "approval_failed",
                json!({"proposal":p.id,"tool":p.tool,"error":p.error}),
                failed_approval_message(&p, fix.as_deref()),
                failed_approval_id(&p.id),
                vec![],
                vec![],
            )
        } else {
            fail(store, "approval_failed", "The conversation that asked is gone or archived");
            Ok(())
        };
        // A send that failed is already logged; it stays due for the next tick.
        if sent.is_ok() {
            if let Err(error) = store.proposal_update(&p.id, |p| {
                p.failure_notice_due = false;
                Ok(())
            }) {
                fail(store, "approval_failed", &error);
            }
        }
    }
}
fn fail(store: &Store, kind: &str, error: &str) {
    eprintln!(
        "{}",
        json!({"event":"commander.wake_failed","kind":kind,"error":error})
    );
    store.log_action(
        "wake",
        &json!({"kind":kind}),
        "executed",
        false,
        Some(error),
    );
}

/// Host-tick entry: for Master Chief and every manager, heartbeat (Master Chief only), due to-dos and flushing
/// coalesced completion notices into that chief's own thread. The throttle and the state file are per chief.
pub fn tick(rt: &Runtime) {
    let now_s = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0);
    let chiefs = rt.chief_projects();
    let commander_id = chiefs
        .iter()
        .find(|c| c.is_commander())
        .map(|c| c.id.clone());
    for chief in &chiefs {
        {
            let mut last = LAST_TICK.lock().unwrap();
            if now_s.saturating_sub(last.get(&chief.path).copied().unwrap_or(0)) < TICK_EVERY_SECS {
                continue;
            }
            last.insert(chief.path.clone(), now_s);
        }
        let store = Store::new(&chief.path);
        notify_failed_approvals(rt, &store, chief);
        if let Err(error) = tick_inner(rt, &store, chief, commander_id.as_deref()) {
            fail(&store, "tick", &error);
        }
    }
}
/// Wake request id of a chief: Master Chief keeps `commander-<kind>-...`; a manager's carries its project id so
/// no two chiefs can ever share one.
pub(crate) fn wake_id(chief: &crate::runtime::Project, kind: &str, tail: &str) -> String {
    if chief.is_manager() {
        format!("{WAKE_ID_PREFIX}{kind}-m{}-{tail}", chief.id)
    } else {
        format!("{WAKE_ID_PREFIX}{kind}-{tail}")
    }
}
/// `to-do id -> review_requested_at` of the reviews pending right now (the completion keys a timeout post is filed under).
fn review_keys_of(store: &Store) -> std::collections::HashMap<String, String> {
    store
        .todos()
        .unwrap_or_default()
        .into_iter()
        .filter_map(|t| Some((t.id.clone(), t.review_requested_at.clone()?)))
        .collect()
}
fn tick_inner(
    rt: &Runtime,
    store: &Store,
    chief: &crate::runtime::Project,
    commander_id: Option<&str>,
) -> Result<(), String> {
    tick_inner_at(rt, store, chief, commander_id, Local::now())
}
/// One chief's tick at an explicit time (the throttle lives in [`tick`]).
pub(crate) fn tick_inner_at(
    rt: &Runtime,
    store: &Store,
    chief: &crate::runtime::Project,
    commander_id: Option<&str>,
    now_local: DateTime<Local>,
) -> Result<(), String> {
    use std::collections::{BTreeMap, HashMap, HashSet};
    // A manager has no heartbeat and no autonomy budget: it never reads Master Chief's settings.
    let settings = if chief.is_manager() {
        Settings::default()
    } else {
        load_settings(store)?
    };
    let now = now_local.with_timezone(&Utc);

    let _g = WAKE_LOCK.lock().unwrap();
    // Reviews nobody did in time go to the user (older than the timeout). A report owed on one of them is posted by
    // the host, so the user is never left waiting on a review that did not happen.
    let review_keys = review_keys_of(store);
    let expired = expire_reviews_ids_with(store, now, false, "timeout", &|t| {
        crate::commander::thread_facts(rt, t.thread.as_deref()?).ok()
    })?;
    let Some(target) = target_thread(rt, store, &chief.id)? else {
        // No Master Chief thread can ever receive the review notice: do not leave the to-dos waiting for it.
        let expired = expire_reviews_ids(store, now, true, "no_main_thread")?;
        crate::report_back::on_reviews_expired(rt, store, chief, &expired, &review_keys, "chief_busy", None);
        return Ok(());
    };
    crate::report_back::on_reviews_expired(rt, store, chief, &expired, &review_keys, "review_timeout", Some(&target.id));
    // Revalidate persisted notices too: older builds also tracked unrelated linked threads.
    let briefs = rt.session_briefs(None);
    let owner = crate::commander::thread_projects(&briefs);
    let delegated: HashSet<String> = briefs
        .iter()
        .filter(|b| crate::commander::relevant(chief, commander_id, b, &owner))
        .map(|b| b.id.clone())
        .collect();
    // An approval/question notice is stale once the user answered it (the thread is no longer waiting).
    let waiting: HashSet<String> = briefs
        .iter()
        .filter(|b| b.status == "waiting")
        .map(|b| b.id.clone())
        .collect();
    // A report owed makes its thread this chief's business, whatever the origin or watch says.
    let owed_by_thread: HashMap<String, crate::commander::Todo> = store
        .todos()?
        .into_iter()
        .filter(|t| crate::report_back::owed_of(t).is_some())
        .filter_map(|t| Some((t.thread.clone()?, t)))
        .collect();
    // Host-side report-back upkeep: busy fallbacks and the bounded overdue checks (may record a missed completion).
    if let Err(error) = crate::report_back::tick_maintenance(
        rt,
        store,
        chief,
        &target,
        now,
        &pending_completions(store),
    ) {
        eprintln!(
            "{}",
            json!({"event":"commander.report_back.maintenance_failed","chief":chief.id,"error":error})
        );
    }
    let (state, pruned) = with_state(store, |s| {
        let mut pruned: Vec<(String, &'static str, &'static str)> = Vec::new();
        s.pending_completions.retain(|c| {
            let reason = if !delegated.contains(&c.id) && !owed_by_thread.contains_key(&c.id) {
                Some("not_delegated")
            } else if c.is_attention() && !waiting.contains(&c.id) {
                Some("attention_answered")
            } else {
                None
            };
            if let Some(reason) = reason {
                pruned.push((
                    c.id.clone(),
                    if c.is_attention() { "attention" } else { "finished" },
                    reason,
                ));
            }
            reason.is_none()
        });
        (s.clone(), pruned)
    })?;
    for (thread, kind, reason) in pruned {
        eprintln!(
            "{}",
            json!({"event":"commander.pending_completion_pruned","thread":thread,"kind":kind,"reason":reason,"chief":chief.id})
        );
    }
    // Keep standalone user reminders, but do not wake for to-dos linked to others' work.
    let todos: Vec<Todo> = store
        .todos()?
        .into_iter()
        .filter(|t| t.thread.as_ref().is_none_or(|id| delegated.contains(id)))
        .collect();
    let gap_ok = wake_gap_ok(&state, now);

    // Completed work is delivered on the next free tick, independently of heartbeat cooldown.
    if !state.pending_completions.is_empty() {
        if !completions_coalesced(&state, now) {
            log_deferred_once(
                "completions:coalescing",
                json!({"event":"commander.wake_deferred","kind":"completions","reason":"coalescing","pending":state.pending_completions.len()}),
            );
        } else {
            // One batch per target chat: a finished thread with an owed report goes to the chat that asked for it
            // (when it still exists, is this chief's and is not paused), everything else to the main conversation.
            let mut groups: BTreeMap<String, Vec<Completion>> = BTreeMap::new();
            for c in &state.pending_completions {
                let chat = owed_by_thread
                    .get(&c.id)
                    .filter(|_| !c.is_attention())
                    .and_then(|t| {
                        crate::report_back::resolve_chat(
                            rt,
                            chief,
                            t.report_back.as_ref()?,
                            Some(&target.id),
                            true,
                            &t.id,
                        )
                    })
                    .unwrap_or_else(|| target.id.clone());
                groups.entry(chat).or_default().push(c.clone());
            }
            for (chat_id, comps) in groups {
                let Some(chat) = (if chat_id == target.id {
                    Some(target.clone())
                } else {
                    rt.session_brief(&chat_id)
                }) else {
                    continue;
                };
                if let Some(reason) = blocker(rt, &chat, "completions") {
                    // A paused chat will not take the notice until the user resumes it: do not wait out the timeout.
                    if reason == "paused" {
                        let review_keys = review_keys_of(store);
                        let ids = expire_reviews_ids(store, now, true, "paused")?;
                        crate::report_back::on_reviews_expired(rt, store, chief, &ids, &review_keys, "chief_busy", Some(&target.id));
                    }
                    continue;
                }
                // A quote can only point at a message of the chat that receives the notice. The trigger was taken from the chat
                // that delegated, which is not always this one (watchers vs starter): omit it here, loudly.
                let batch: Vec<Completion> = comps.into_iter().map(|mut c| {
                    // The trigger can land on the to-do just after a very fast thread was recorded: look it up again now.
                    let from_todo = || store.todo_for_thread(&c.id).ok().flatten().and_then(|t| t.trigger);
                    if let Some(q) = c.quote.take().or_else(from_todo) {
                        if rt.thread_has_message(&chat.id, &q.id) { c.quote = Some(q); } else {
                            crate::runtime::preferences_log(&rt.root_dir(), &format!("ev=reply_quote_omitted level=warn thread={} wake_target={} reason=quote_not_in_target_chat quote={}", c.id, chat.id, q.id));
                        }
                    }
                    if !c.is_attention() {
                        // The chief may have renamed the to-do since the thread finished: prefer its current title.
                        if let Some(subject) = store.todo_for_thread(&c.id).ok().flatten().and_then(|t| crate::commander::todo_subject(&t)) {
                            c.subject = Some(subject);
                        }
                        if c.card.is_none() {
                            c.card = crate::commander::thread_digest(rt, &c.id);
                        }
                    }
                    c
                }).collect();
                let reply_quotes = reply_quotes_of(&batch);
                let owed: Vec<(String, String)> = batch
                    .iter()
                    .filter(|c| !c.is_attention())
                    .filter_map(|c| {
                        let t = owed_by_thread.get(&c.id)?;
                        Some((c.id.clone(), t.report_back.as_ref()?.mode.clone()))
                    })
                    .collect();
                let rid = wake_id(
                    chief,
                    "wake-batch",
                    &batch
                        .iter()
                        .map(|c| format!("{}:{}", c.id, c.at))
                        .collect::<Vec<_>>()
                        .join(","),
                );
                send(
                    rt,
                    store,
                    &chat.id,
                    "completions",
                    json!({"threads":batch.iter().map(|c| &c.id).collect::<Vec<_>>(),"reports_owed":owed.iter().map(|(t, _)| t).collect::<Vec<_>>(),"attention_only":batch.iter().all(|c| c.is_attention()),"todos":batch.iter().filter_map(|c| store.todo_for_thread(&c.id).ok().flatten().map(|t| t.id)).collect::<Vec<_>>()}),
                    completion_message_with_reports(&batch, &settings.autonomy.review_policy, &owed),
                    rid,
                    reply_quotes,
                    batch.iter().filter(|c| chief.is_commander() && !c.is_attention()).map(|c| {
                        crate::runtime::CompletionTarget {
                            thread: c.id.clone(),
                            title: c.title.clone(),
                            state: c.status.clone(),
                            trigger: c.quote.clone(),
                            subject: c.subject.clone(),
                            card: c.card.clone(),
                        }
                    }).collect(),
                )?;
                // The watch of these threads is NOT released here: the wake can still be dropped or wait in the queue,
                // and a released watch would then make the next queue pass delete it. It is released when the wake is
                // dispatched (or removed) in `Runtime::queue_tick`.
                with_state(store, |s| {
                    s.pending_completions
                        .retain(|p| !batch.iter().any(|b| b.id == p.id && b.at == p.at));
                    s.last_completion_wake = Some(stamp(now));
                    s.last_auto_wake_at = Some(stamp(now));
                })?;
            }
            return Ok(());
        }
    }

    // Due / check-back wakes: once per to-do per timestamp; not marked fired until actually queued.
    let due = due_wakes(&todos, &state.due_fired, now);
    if !due.is_empty() {
        if blocker(rt, &target, "due").is_some() {
            return Ok(());
        }
        let list = due
            .iter()
            .map(|d| {
                format!(
                    "- {} (todo {}): {} passed at {}",
                    clip(&d.title, 80),
                    d.todo_id,
                    d.kind,
                    d.at
                )
            })
            .collect::<Vec<_>>()
            .join("\n");
        let message = format!("Due notice (not a user message): these to-dos reached their due or check-back time. Review each and act, or tell the user briefly.\n{list}");
        let rid = wake_id(
            chief,
            "due",
            &due.iter()
                .map(|d| d.key.as_str())
                .collect::<Vec<_>>()
                .join(","),
        );
        send(
            rt,
            store,
            &target.id,
            "due",
            json!({"todos":due.iter().map(|d| &d.todo_id).collect::<Vec<_>>()}),
            message,
            rid,
            vec![],
            vec![],
        )?;
        with_state(store, |s| {
            s.due_fired.extend(due.iter().map(|d| d.key.clone()));
            s.last_auto_wake_at = Some(stamp(now));
        })?;
        return Ok(());
    }

    // Heartbeat: only when interval elapsed, the queue can take it, and something changed.
    let last_hb = state.last_heartbeat.as_deref().and_then(parse_ts);
    if heartbeat_due(&settings.heartbeat, last_hb, now_local) {
        let (open, attention) = heartbeat_snapshot(rt, chief, &todos);
        if !heartbeat_has_work(
            &state.hb_todos,
            &open,
            &state.hb_attention,
            &attention,
            state.pending_completions.len(),
        ) {
            let mut last = LAST_DEFERRED.lock().unwrap();
            if last.as_deref() != Some("heartbeat:no_changes") {
                eprintln!(
                    "{}",
                    json!({"event":"commander.heartbeat_skipped","reason":"no_changes"})
                );
                *last = Some("heartbeat:no_changes".into());
            }
            return Ok(());
        }
        if !gap_ok {
            log_deferred_once(
                "heartbeat:min_wake_gap",
                json!({"event":"commander.wake_deferred","kind":"heartbeat","reason":"min_wake_gap","minutes":MIN_WAKE_GAP_MINUTES}),
            );
            return Ok(());
        }
        if blocker(rt, &target, "heartbeat").is_some() {
            return Ok(());
        }
        with_state(store, |s| {
            s.last_heartbeat = Some(stamp(now));
            s.last_auto_wake_at = Some(stamp(now));
            s.hb_todos = open;
            s.hb_attention = attention;
        })?;
        let message = heartbeat_message(
            &settings.autonomy,
            running_commander_threads(rt),
            auto_starts_today(store, now_local),
        );
        send(
            rt,
            store,
            &target.id,
            "heartbeat",
            json!({"intervalMinutes":settings.heartbeat.interval_minutes}),
            message,
            format!("commander-heartbeat-{}", now.timestamp()),
            vec![],
            vec![],
        )?;
    }
    Ok(())
}

/// Run every chief's tick body once at `now`, without the 30 second throttle. Errors panic (a test must see them).
#[cfg(test)]
pub(crate) fn tick_for_test(rt: &Runtime, now: DateTime<Local>) {
    let chiefs = rt.chief_projects();
    let commander_id = chiefs
        .iter()
        .find(|c| c.is_commander())
        .map(|c| c.id.clone());
    for chief in &chiefs {
        let store = Store::new(&chief.path);
        tick_inner_at(rt, &store, chief, commander_id.as_deref(), now).unwrap();
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    fn budget(projects: &[&str]) -> Autonomy {
        Autonomy {
            mode: "budgeted".into(),
            max_concurrent: 2,
            daily_start_cap: 5,
            allowed_project_ids: projects.iter().map(|s| s.to_string()).collect(),
            review_policy: "auto".into(),
        }
    }
    fn local(h: u32, m: u32) -> DateTime<Local> {
        Local
            .with_ymd_and_hms(2026, 6, 15, h, m, 0)
            .earliest()
            .unwrap()
    }
    #[test]
    fn gate_allows_within_budget() {
        assert!(matches!(
            gate_decision(&budget(&["p"]), Some("p"), 1, 4),
            Gate::Allow(_)
        ));
    }
    #[test]
    fn gate_holds_for_each_limit() {
        let a = budget(&["p"]);
        assert!(
            matches!(gate_decision(&a, Some("other"), 0, 0), Gate::Hold(r) if r.contains("allowedProjectIds"))
        );
        assert!(
            matches!(gate_decision(&a, Some("p"), 2, 0), Gate::Hold(r) if r.contains("concurrency"))
        );
        assert!(matches!(gate_decision(&a, Some("p"), 0, 5), Gate::Hold(r) if r.contains("daily")));
        assert!(matches!(gate_decision(&a, None, 0, 0), Gate::Hold(_)));
    }
    #[test]
    fn propose_mode_always_holds() {
        let a = Autonomy {
            allowed_project_ids: vec!["p".into()],
            ..Default::default()
        };
        assert!(matches!(gate_decision(&a, Some("p"), 0, 0), Gate::Hold(_)));
    }
    #[test]
    fn heartbeat_window_and_interval() {
        let h = Heartbeat {
            enabled: true,
            ..Heartbeat::default()
        };
        assert!(!heartbeat_due(&h, None, local(7, 59)));
        assert!(!heartbeat_due(&h, None, local(20, 0)));
        assert!(heartbeat_due(&h, None, local(8, 0)));
        let now = local(12, 0);
        let recent = now.with_timezone(&Utc) - chrono::Duration::minutes(59);
        let old = now.with_timezone(&Utc) - chrono::Duration::minutes(60);
        assert!(!heartbeat_due(&h, Some(recent), now));
        assert!(heartbeat_due(&h, Some(old), now));
        assert!(!heartbeat_due(
            &Heartbeat {
                enabled: false,
                ..h.clone()
            },
            None,
            now
        ));
        let night = Heartbeat {
            active_start: "22:00".into(),
            active_end: "06:00".into(),
            ..h
        };
        assert!(
            in_active_window(&night, local(23, 30))
                && in_active_window(&night, local(5, 0))
                && !in_active_window(&night, local(12, 0))
        );
    }
    fn todo(id: &str, status: &str, due: Option<&str>, back: Option<&str>) -> Todo {
        serde_json::from_value(
            json!({"id":id,"title":id,"status":status,"due":due,"check_back_at":back}),
        )
        .unwrap()
    }
    #[test]
    fn due_wakes_fire_once_per_timestamp() {
        let now = Utc::now();
        let past = (now - chrono::Duration::minutes(5)).to_rfc3339();
        let future = (now + chrono::Duration::hours(1)).to_rfc3339();
        let todos = vec![
            todo("a", "open", Some(&past), Some(&future)),
            todo("b", "done", Some(&past), None),
        ];
        let first = due_wakes(&todos, &[], now);
        assert_eq!(first.len(), 1);
        assert_eq!(first[0].kind, "due");
        let fired: Vec<String> = first.iter().map(|d| d.key.clone()).collect();
        assert!(due_wakes(&todos, &fired, now).is_empty());
        // A rescheduled due time is a new timestamp and wakes again.
        let moved = vec![todo(
            "a",
            "open",
            Some(&(now - chrono::Duration::minutes(1)).to_rfc3339()),
            None,
        )];
        assert_eq!(due_wakes(&moved, &fired, now).len(), 1);
    }
    #[test]
    fn heartbeat_is_off_by_default() {
        let h = Heartbeat::default();
        assert!(!h.enabled);
        assert!(!heartbeat_due(&h, None, local(12, 0)));
        assert!(!heartbeat_due(
            &h,
            Some(Utc::now() - chrono::Duration::days(2)),
            local(12, 0)
        ));
    }
    fn comp(id: &str, at: DateTime<Utc>) -> Completion {
        Completion {
            id: id.into(),
            title: id.into(),
            status: "done".into(),
            at: stamp(at),
            ..Default::default()
        }
    }
    #[test]
    fn three_completions_make_one_notice_after_window() {
        let t0 = Utc::now();
        let mut s = State::default();
        for (i, id) in ["a", "b", "c"].iter().enumerate() {
            completion_push(
                &mut s,
                comp(id, t0 + chrono::Duration::seconds(i as i64 * 20)),
            );
        }
        completion_push(&mut s, comp("a", t0)); // dedupe
        assert_eq!(s.pending_completions.len(), 3);
        assert!(completions_coalesced(&s, t0));
        let ready = t0 + chrono::Duration::minutes(10);
        assert!(completions_coalesced(&s, ready) && wake_gap_ok(&s, ready));
        let msg = completion_message(&s.pending_completions);
        assert_eq!(msg.matches("\n- ").count(), 3, "one notice lists all three");
    }
    #[test]
    fn heartbeat_gap_does_not_change_completion_readiness() {
        let t0 = Utc::now();
        let mut s = State {
            last_auto_wake_at: Some(stamp(t0)),
            ..State::default()
        };
        completion_push(&mut s, comp("d", t0 + chrono::Duration::minutes(1)));
        let t = t0 + chrono::Duration::minutes(12);
        assert!(completions_coalesced(&s, t));
        assert!(
            !wake_gap_ok(&s, t),
            "coalesced but still inside the 30 minute gap"
        );
        assert!(wake_gap_ok(
            &s,
            t0 + chrono::Duration::minutes(MIN_WAKE_GAP_MINUTES)
        ));
    }
    #[test]
    fn settings_validate_and_round_trip() {
        let dir = std::env::temp_dir().join(format!("freddai-autonomy-{}", uuid::Uuid::new_v4()));
        let store = Store::new(&dir);
        assert_eq!(load_settings(&store).unwrap(), Settings::default());
        let saved = save_settings(
            &store,
            &json!({"autonomy":{"mode":"budgeted","maxConcurrent":3,"allowedProjectIds":["x"]}}),
        )
        .unwrap();
        assert_eq!(saved.autonomy.daily_start_cap, 5);
        assert_eq!(load_settings(&store).unwrap(), saved);
        for (bad, field) in [
            (
                json!({"heartbeat":{"intervalMinutes":5}}),
                "heartbeat.intervalMinutes",
            ),
            (
                json!({"autonomy":{"maxConcurrent":0}}),
                "autonomy.maxConcurrent",
            ),
            (
                json!({"autonomy":{"dailyStartCap":51}}),
                "autonomy.dailyStartCap",
            ),
            (
                json!({"heartbeat":{"activeStart":"8am"}}),
                "heartbeat.activeStart",
            ),
            (
                json!({"heartbeat":{"activeEnd":"25:00"}}),
                "heartbeat.activeEnd",
            ),
            (json!({"autonomy":{"mode":"yolo"}}), "autonomy.mode"),
        ] {
            let err = save_settings(&store, &bad).unwrap_err();
            assert!(err.contains(field), "{err} should name {field}");
        }
    }
    #[test]
    fn wake_blocker_prevents_pile_up() {
        let none: Vec<String> = vec![];
        assert_eq!(wake_blocker(false, false, &none), None);
        assert_eq!(wake_blocker(true, false, &none), Some("busy"));
        assert_eq!(wake_blocker(false, true, &none), Some("paused"));
        assert_eq!(wake_blocker(true, true, &none), Some("paused"));
        let ids = vec!["user-1".to_string(), "commander-heartbeat-5".to_string()];
        assert_eq!(wake_blocker(false, false, &ids), Some("pending_wake"));
        assert_eq!(wake_blocker(false, false, &["user-1".to_string()]), None);
    }
    #[test]
    fn heartbeat_needs_changes_since_last() {
        let s = |v: &[&str]| v.iter().map(|x| x.to_string()).collect::<Vec<_>>();
        assert!(!heartbeat_has_work(
            &s(&["a|open"]),
            &s(&["a|open"]),
            &s(&["thread:x"]),
            &s(&["thread:x"]),
            0
        ));
        assert!(
            !heartbeat_has_work(&s(&["a|open"]), &s(&[]), &s(&[]), &s(&[]), 0),
            "removal alone is not work"
        );
        assert!(
            heartbeat_has_work(&s(&["a|open"]), &s(&["a|open", "b|open"]), &[], &[], 0),
            "new to-do"
        );
        assert!(
            heartbeat_has_work(&s(&["a|open"]), &s(&["a|in_progress"]), &[], &[], 0),
            "changed to-do"
        );
        assert!(
            heartbeat_has_work(
                &[],
                &[],
                &s(&["thread:x"]),
                &s(&["thread:x", "thread:y"]),
                0
            ),
            "new failed thread"
        );
        assert!(
            heartbeat_has_work(&[], &[], &[], &[], 1),
            "unreported completion"
        );
    }
    fn quoted(id: &str, quote_id: &str, excerpt: &str) -> Completion {
        Completion {
            id: id.into(),
            title: id.into(),
            status: "done".into(),
            quote: Some(crate::runtime::Quote {
                id: quote_id.into(),
                author: "user".into(),
                excerpt: excerpt.into(),
            }),
            ..Default::default()
        }
    }
    #[test]
    fn completion_quotes_dedupe_cap_and_annotate_the_notice() {
        let batch = vec![
            quoted("a", "u1", "Build the pricing page"),
            quoted("b", "u2", "Fix the footer"),
            quoted("c", "u1", "Build the pricing page"),
            comp("d", Utc::now()),
        ];
        let ids: Vec<String> = reply_quotes_of(&batch).into_iter().map(|q| q.id).collect();
        assert_eq!(ids, ["u1", "u2"], "order kept, same trigger once");
        let many: Vec<Completion> = (0..6)
            .map(|n| quoted(&format!("t{n}"), &format!("u{n}"), "x"))
            .collect();
        assert_eq!(
            reply_quotes_of(&many).len(),
            crate::runtime::MAX_REPLY_QUOTES
        );
        let msg = completion_message(&batch);
        assert!(
            msg.contains(
                "(thread a): done \u{2014} answers the user's request: \"Build the pricing page\""
            ),
            "{msg}"
        );
        assert!(
            msg.contains("- d (thread d): done\n") || msg.ends_with("- d (thread d): done"),
            "an unquoted thread has no suffix: {msg}"
        );
        let long = completion_message(&[quoted("a", "u1", &"w".repeat(300))]);
        assert!(
            long.contains(&format!("\"{}\u{2026}\"", "w".repeat(120))),
            "{long}"
        );
    }
    #[test]
    fn old_state_files_load_without_completion_quotes() {
        let s: State = serde_json::from_str(
            r#"{"pendingCompletions":[{"id":"t","title":"T","status":"done"}]}"#,
        )
        .unwrap();
        assert!(s.pending_completions[0].quote.is_none());
        let wire = serde_json::to_value(&s.pending_completions[0]).unwrap();
        assert!(wire.get("quote").is_none());
        let q: Completion = serde_json::from_value(json!({"id":"t","title":"T","status":"done","quote":{"id":"u1","author":"user","excerpt":"e"}})).unwrap();
        assert_eq!(serde_json::to_value(&q).unwrap()["quote"]["id"], "u1");
    }
    #[test]
    fn old_state_files_load() {
        let s: State =
            serde_json::from_str(r#"{"lastHeartbeat":"2026-01-01T00:00:00Z","dueFired":[]}"#)
                .unwrap();
        assert!(s.hb_todos.is_empty() && s.hb_attention.is_empty());
    }

    #[test]
    fn autonomy_without_review_policy_loads_as_auto() {
        let a: Autonomy = serde_json::from_str(
            r#"{"mode":"budgeted","maxConcurrent":2,"dailyStartCap":5,"allowedProjectIds":[]}"#,
        )
        .unwrap();
        assert_eq!(a.review_policy, "auto");
        let s: Settings = serde_json::from_str("{}").unwrap();
        assert_eq!(s.autonomy.review_policy, "auto");
        assert_eq!(serde_json::to_value(&a).unwrap()["reviewPolicy"], "auto");
        let manual: Settings =
            serde_json::from_str(r#"{"autonomy":{"reviewPolicy":"manual"}}"#).unwrap();
        validate(&manual).unwrap();
        let bad: Settings =
            serde_json::from_str(r#"{"autonomy":{"reviewPolicy":"sometimes"}}"#).unwrap();
        assert!(validate(&bad).unwrap_err().contains("reviewPolicy"));
    }
    const NO_TEXT_AFTER_ACCEPT: &str = "After accepted, end your turn at once with NO text at all: no confirmation, no summary, no note that you are staying silent (the host posts the finished-result card to the user; any text you write is shown on top of it).";
    #[test]
    fn heartbeat_posts_nothing_unless_the_owner_must_decide_or_a_thread_is_blocked() {
        for a in [budget(&["p"]), Autonomy::default()] {
            let m = heartbeat_message(&a, 0, 0);
            assert!(
                m.contains("Post NOTHING in the chat during a heartbeat unless the user must decide something or a thread is truly blocked")
                    && m.contains("never a progress line, a status line")
                    && m.contains("You may still act (propose, start, send)")
                    && !m.contains("reply with one short line"),
                "{m}"
            );
        }
    }
    #[test]
    fn completion_message_follows_the_review_policy() {
        let batch = vec![quoted("a", "u1", "Fix the footer")];
        let auto = completion_message_for(&batch, "auto");
        assert!(
            auto.contains("freddai_review_result")
                && auto.contains(NO_TEXT_AFTER_ACCEPT)
                && auto.contains("end your turn at once with NO text at all")
                && auto.contains("no note that you are staying silent")
                && auto.contains("any text you write is shown on top of it")
                && auto.contains("Use not_met when something is missing, then send that thread a corrective message with freddai_send_message saying exactly what is missing, and post NO text.")
                && auto.contains("post ONE short chat message with the thread link in the report format below")
                && !auto.contains("do NOT post a chat message")
                && !auto.contains("light review"),
            "{auto}"
        );
        assert!(
            auto.contains("- a (thread a): done"),
            "the list format is kept"
        );
        let manual = completion_message_for(&batch, "manual");
        assert!(
            manual.contains("light review")
                && manual.contains("freddai_todo_update")
                && !manual.contains("freddai_review_result"),
            "{manual}"
        );
    }
    #[test]
    fn notice_carries_the_report_format_in_both_policies() {
        let batch = vec![quoted("a", "u1", "Fix the footer")];
        for policy in ["auto", "manual"] {
            let m = completion_message_for(&batch, policy);
            assert!(
                m.contains("**REQUEST:**")
                    && m.contains("**PROOF:**")
                    && m.contains("**DECIDE:**")
                    && m.contains("**YOU CHECK:**")
                    && m.contains("never the user's dictated message verbatim"),
                "{m}"
            );
        }
        let auto = completion_message_for(&batch, "auto");
        assert!(auto.contains(NO_TEXT_AFTER_ACCEPT), "silent-after-accepted rule kept");
    }
    #[test]
    fn completion_snapshot_fields_round_trip_and_load_from_legacy_json() {
        let legacy: Completion =
            serde_json::from_value(json!({"id":"t","title":"T","status":"done"})).unwrap();
        assert!(legacy.subject.is_none() && legacy.card.is_none());
        let wire = serde_json::to_value(&legacy).unwrap();
        assert!(wire.get("subject").is_none() && wire.get("card").is_none());
        let c = Completion {
            subject: Some("Fix the footer".into()),
            card: Some(crate::workspace_store::AssistantDigest {
                status: Some("DONE".into()),
                tldr: Some("Fixed.".into()),
                proof: Some("Checked on phone".into()),
                ..Default::default()
            }),
            ..legacy
        };
        let back: Completion = serde_json::from_value(serde_json::to_value(&c).unwrap()).unwrap();
        assert_eq!(back, c);
        let target: crate::runtime::CompletionTarget = serde_json::from_value(
            json!({"thread":"t","title":"T","state":"done"}),
        )
        .unwrap();
        assert!(target.subject.is_none() && target.card.is_none());
    }
    #[test]
    fn report_back_owed_reports_no_longer_override_the_silent_rule() {
        let batch = vec![quoted("a", "u1", "Draft the reply"), quoted("b", "u2", "Fix the footer")];
        let owed = vec![("a".to_string(), "result".to_string()), ("b".to_string(), "status".to_string())];
        let msg = completion_message_with_reports(&batch, "auto", &owed);
        // An owed report (either mode) changes nothing in the notice: the host posts the final card after accepted.
        assert_eq!(msg, completion_message_for(&batch, "auto"));
        assert!(msg.contains(NO_TEXT_AFTER_ACCEPT), "{msg}");
        for gone in ["report is owed", "Reports owed", "even if you accept", "delivered:true"] {
            assert!(!msg.contains(gone), "{gone}: {msg}");
        }
        assert!(owed_entries(&msg).is_empty() && wake_entries(&msg).len() == 2);
        assert_eq!(finished_threads_of(&msg), vec!["a".to_string(), "b".to_string()]);
    }
    fn stale_session(id: &str, origin: Value, watch: bool) -> crate::runtime::Session {
        serde_json::from_value(json!({"id":id,"project":"work","account":"a","title":id,"status":"done","updated":1,"messages":[],"pending":null,"error":null,"origin":origin,"commander_watch":watch})).unwrap()
    }
    fn queued(id: &str, prompt: &str) -> crate::runtime::QueuedMessage {
        crate::runtime::QueuedMessage {
            id: id.into(),
            prompt: prompt.into(),
            options: Default::default(),
            dispatch: None,
        }
    }
    #[test]
    fn report_back_revalidation_reports_every_drop_and_leaves_clean_batches_alone() {
        let sessions = vec![
            stale_session("watched", json!({"kind":"user"}), true),
            stale_session("delegated", json!({"kind":"commander"}), false),
            stale_session("stranger", json!({"kind":"user"}), false),
        ];
        // Nothing to drop: the notice (including a manual policy's wording and owed lines) is not rebuilt.
        let owed = vec![("watched".to_string(), "result".to_string())];
        let batch = vec![comp("watched", Utc::now()), comp("delegated", Utc::now())];
        // An older build's notice still carries owed lines: they are kept and parsed.
        let text = format!(
            "{}\n* watched [thread watched]: a report is owed: after reviewing, post ONE chat message in this conversation with the answer/draft itself, even if you accept the result",
            completion_message_with_reports(&batch, "manual", &owed)
        );
        let mut clean = queued("commander-wake-batch-x", &text);
        let report = revalidate_review_report(&mut clean, &sessions);
        assert_eq!((report.keep, report.dropped.is_empty()), (true, true));
        assert_eq!(clean.prompt, text);
        // A watched user-origin thread is relevant (the incident): kept.
        let mut watched = queued("commander-wake-batch-w", "Delegated notice (not a user message): these threads finished.\n- watched (thread watched): done");
        assert!(revalidate_review_report(&mut watched, &sessions).keep);
        // A mixed batch: the stranger line and a vanished thread are dropped with reasons, owed lines of the rest stay.
        let mixed_text = format!("{text}\n- stranger (thread stranger): done\n- gone (thread gone): done");
        let mut mixed = queued("commander-wake-batch-m", &mixed_text);
        let report = revalidate_review_report(&mut mixed, &sessions);
        assert!(report.keep);
        assert_eq!(
            report.dropped,
            vec![("stranger".to_string(), "not_watched_or_delegated"), ("gone".to_string(), "thread_missing")]
        );
        assert!(mixed.prompt.contains("(thread watched)") && !mixed.prompt.contains("(thread stranger)") && !mixed.prompt.contains("report is owed"), "{}", mixed.prompt);
        // A whole stale batch is removed, and the answer says why.
        let mut stale = queued("commander-wake-batch-s", "Delegated notice (not a user message): these threads finished.\n- stranger (thread stranger): done");
        let report = revalidate_review_report(&mut stale, &sessions);
        assert_eq!((report.keep, report.dropped), (false, vec![("stranger".to_string(), "not_watched_or_delegated")]));
        assert!(!revalidate_review(&mut stale, &sessions));
        // Not a review batch: untouched.
        let mut user = queued("user-1", "hello");
        assert!(revalidate_review(&mut user, &sessions));
    }
    #[test]
    fn stale_reviews_go_to_the_user_loudly() {
        let dir = std::env::temp_dir().join(format!(
            "freddai-review-{}",
            Utc::now().timestamp_nanos_opt().unwrap()
        ));
        std::fs::create_dir_all(&dir).unwrap();
        let store = Store::new(&dir);
        let now = Utc::now();
        let ask = |mins: i64| (now - chrono::Duration::minutes(mins)).to_rfc3339();
        let mk = |title: &str, at: Option<String>| {
            store.todo_save(&json!({"title":title,"owner":"thread","status":"in_progress","review_requested_at":at}), "commander").unwrap()
        };
        let fresh = mk("fresh", Some(ask(9)));
        let stale = mk("stale", Some(ask(11)));
        let plain = mk("not awaiting review", None);
        assert_eq!(
            reviews_to_expire(&store.todos().unwrap(), now, false),
            vec![stale.id.clone()]
        );
        assert_eq!(
            reviews_to_expire(&store.todos().unwrap(), now, true).len(),
            2,
            "immediate takes every pending review"
        );
        assert_eq!(expire_reviews(&store, now, false, "timeout").unwrap(), 1);
        let todos = store.todos().unwrap();
        let get = |id: &str| todos.iter().find(|t| t.id == id).unwrap();
        assert_eq!(get(&stale.id).status, "needs_review");
        assert!(get(&stale.id).review_requested_at.is_none());
        assert_eq!(
            get(&stale.id).completion_note.as_deref(),
            Some("Master Chief did not review this in time")
        );
        assert!(get(&stale.id)
            .history
            .iter()
            .any(|h| h.detail.as_deref() == Some("Master Chief did not review this in time")));
        assert_eq!(
            (
                get(&fresh.id).status.as_str(),
                get(&plain.id).status.as_str()
            ),
            ("in_progress", "in_progress")
        );
        let log = std::fs::read_to_string(dir.join("actions.log")).unwrap();
        assert!(
            log.contains("\"tool\":\"review_result\"") && log.contains("review_timeout"),
            "{log}"
        );
        // The immediate path (no main thread / paused chat) does not wait.
        assert_eq!(
            expire_reviews(&store, now, true, "no_main_thread").unwrap(),
            1
        );
        assert_eq!(
            store
                .todos()
                .unwrap()
                .iter()
                .find(|t| t.id == fresh.id)
                .unwrap()
                .status,
            "needs_review"
        );
        std::fs::remove_dir_all(dir).unwrap();
    }
    #[test]
    fn timed_out_review_is_auto_accepted_when_the_card_says_done() {
        use crate::commander::ThreadFacts;
        let dir = std::env::temp_dir().join(format!(
            "freddai-review-accept-{}",
            Utc::now().timestamp_nanos_opt().unwrap()
        ));
        std::fs::create_dir_all(&dir).unwrap();
        let store = Store::new(&dir);
        let now = Utc::now();
        let old = (now - chrono::Duration::minutes(11)).to_rfc3339();
        let mk = |thread: &str| {
            store.todo_save(&json!({"title":thread,"owner":"thread","status":"in_progress","thread":thread,"review_requested_at":old}), "commander").unwrap()
        };
        let done = mk("t-done");
        let blocked = mk("t-blocked");
        let nocard = mk("t-nocard");
        let failed = mk("t-failed");
        let facts = |t: &Todo| {
            let (status, card) = match t.thread.as_deref()? {
                "t-done" => ("done", Some("DONE")),
                "t-blocked" => ("done", Some("DECISION NEEDED")),
                "t-nocard" => ("done", None),
                _ => ("failed", Some("DONE")),
            };
            Some(ThreadFacts { status: status.into(), digest_status: card.map(str::to_owned) })
        };
        let moved = expire_reviews_ids_with(&store, now, false, "timeout", &facts).unwrap();
        assert_eq!(moved.len(), 3);
        assert!(!moved.contains(&done.id));
        let todos = store.todos().unwrap();
        let get = |id: &str| todos.iter().find(|t| t.id == id).unwrap();
        assert_eq!(get(&done.id).status, "done");
        assert!(get(&done.id).review_requested_at.is_none());
        for id in [&blocked.id, &nocard.id, &failed.id] {
            assert_eq!(get(id).status, "needs_review");
        }
        let log = std::fs::read_to_string(dir.join("actions.log")).unwrap();
        assert!(log.contains("review_auto_accepted"), "{log}");
        std::fs::remove_dir_all(dir).unwrap();
    }
}
