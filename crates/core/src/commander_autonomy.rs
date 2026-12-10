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
    /// finished delegation becomes a "Needs you" card.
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

fn parse_ts(s: &str) -> Option<DateTime<Utc>> {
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
/// Combined notice for all pending completions.
/// Revalidate notices already in the FIFO before the monitoring policy changed.
/// User messages and other wake types are left intact; old review batches are
/// rebuilt from recorded origins, never from a to-do link or a title match.
pub(crate) fn revalidate_review(
    message: &mut crate::runtime::QueuedMessage,
    sessions: &[crate::runtime::Session],
) -> bool {
    if !message.id.starts_with("commander-wake-batch-") {
        return true;
    }
    let batch: Vec<Completion> = message
        .prompt
        .lines()
        .filter_map(|line| {
            let (_, tail) = line.strip_prefix("- ")?.rsplit_once(" (thread ")?;
            let (id, rest) = tail.split_once("): ")?;
            let thread = sessions.iter().find(|s| s.id == id)?;
            if !crate::commander::completion_is_relevant(
                thread.origin.as_ref(),
                thread.commander_watch,
            ) {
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
        return false;
    }
    message.prompt = completion_message(&batch);
    true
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
pub fn completion_message(batch: &[Completion]) -> String {
    completion_message_for(batch, "auto")
}
/// Notice for a batch, worded for the chief's review policy.
pub fn completion_message_for(batch: &[Completion], review_policy: &str) -> String {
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
            "Review policy: manual. Do a light review of each: read it with freddai_read_thread, fill verification[] on its to-do via freddai_todo_update, then post one short message to the user in your voice with links."
        } else {
            "Review policy: auto (the user wants set and forget). For each finished thread, read it with freddai_read_thread, compare the result and its proof against the user's original request (the quoted trigger) and the to-do, then call freddai_review_result exactly once per to-do. Use accepted when the work is done and proven (verification[] with a met row per thing asked and its evidence); do NOT post a chat message for an accepted result. Use not_met when something is missing, then send that thread a corrective message with freddai_send_message saying exactly what is missing. Use needs_user only when a human decision is truly required, the thread says NEEDS YOUR CHECK, DECISION NEEDED or BLOCKED, or the result cannot be verified: write ONE short question in user_question and post one short chat message with the thread link. A failed thread is never accepted: use not_met to retry it, or needs_user. Always give outcome_line, one plain sentence."
        };
        parts.push(format!(
            "Delegated notice (not a user message): these threads finished. {instruction}\n{list}"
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
/// Loud staleness path: a review nobody did goes to the user as a "Needs you" card, never into limbo.
pub fn expire_reviews(
    store: &Store,
    now: DateTime<Utc>,
    immediate: bool,
    why: &str,
) -> Result<usize, String> {
    let ids = reviews_to_expire(&store.todos()?, now, immediate);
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
    Ok(ids.len())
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
        "Autonomy mode: propose. Every start is held for the user's approval, so propose concrete tasks with freddai_propose / freddai_start_task and let the user decide.".into()
    };
    format!(
        "Heartbeat (scheduled check-in, not a user message). Review open to-dos, failed or needs-review threads, and threads waiting for the user's approval or answer, among those you started or sent a message to (you cannot approve for the user: relay what is asked, with the thread link). A to-do link alone never grants monitoring. Do not report unrelated thread completions. In propose mode propose concrete next tasks; in budgeted mode start them within budget. If nothing is worth doing, reply with one short line and stop. {budget}"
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
fn blocker(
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
fn send(
    rt: &Runtime,
    store: &Store,
    target: &str,
    event: &str,
    detail: Value,
    message: String,
    request_id: String,
    reply_quotes: Vec<crate::runtime::Quote>,
) -> Result<(), String> {
    let options = crate::runtime::LaunchOptions {
        request_id: Some(request_id),
        host_composed: true,
        reply_quotes,
        ..Default::default()
    };
    match rt.queue_message(target, message, options) {
        Ok(()) => {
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
        if let Err(error) = tick_inner(rt, &store, chief, commander_id.as_deref()) {
            fail(&store, "tick", &error);
        }
    }
}
/// Wake request id of a chief: Master Chief keeps `commander-<kind>-...`; a manager's carries its project id so
/// no two chiefs can ever share one.
fn wake_id(chief: &crate::runtime::Project, kind: &str, tail: &str) -> String {
    if chief.is_manager() {
        format!("{WAKE_ID_PREFIX}{kind}-m{}-{tail}", chief.id)
    } else {
        format!("{WAKE_ID_PREFIX}{kind}-{tail}")
    }
}
fn tick_inner(
    rt: &Runtime,
    store: &Store,
    chief: &crate::runtime::Project,
    commander_id: Option<&str>,
) -> Result<(), String> {
    // A manager has no heartbeat and no autonomy budget: it never reads Master Chief's settings.
    let settings = if chief.is_manager() {
        Settings::default()
    } else {
        load_settings(store)?
    };
    let now_local = Local::now();
    let now = now_local.with_timezone(&Utc);

    let _g = WAKE_LOCK.lock().unwrap();
    // Reviews nobody did in time go to the user (older than the timeout).
    expire_reviews(store, now, false, "timeout")?;
    let Some(target) = target_thread(rt, store, &chief.id)? else {
        // No Master Chief thread can ever receive the review notice: do not leave the to-dos waiting for it.
        expire_reviews(store, now, true, "no_main_thread")?;
        return Ok(());
    };
    // Revalidate persisted notices too: older builds also tracked unrelated linked threads.
    let briefs = rt.session_briefs(None);
    let owner = crate::commander::thread_projects(&briefs);
    let delegated: std::collections::HashSet<String> = briefs
        .iter()
        .filter(|b| crate::commander::relevant(chief, commander_id, b, &owner))
        .map(|b| b.id.clone())
        .collect();
    // An approval/question notice is stale once the user answered it (the thread is no longer waiting).
    let waiting: std::collections::HashSet<String> = briefs
        .iter()
        .filter(|b| b.status == "waiting")
        .map(|b| b.id.clone())
        .collect();
    let state = with_state(store, |s| {
        s.pending_completions.retain(|c| {
            delegated.contains(&c.id) && (!c.is_attention() || waiting.contains(&c.id))
        });
        s.clone()
    })?;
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
            if let Some(reason) = blocker(rt, &target, "completions") {
                // A paused chat will not take the notice until the user resumes it: do not wait out the timeout.
                if reason == "paused" {
                    expire_reviews(store, now, true, "paused")?;
                }
                return Ok(());
            }
            // A quote can only point at a message of the chat that receives the notice. The trigger was taken from the chat
            // that delegated, which is not always this one (watchers vs starter): omit it here, loudly.
            let batch: Vec<Completion> = state.pending_completions.iter().cloned().map(|mut c| {
                // The trigger can land on the to-do just after a very fast thread was recorded: look it up again now.
                let from_todo = || store.todo_for_thread(&c.id).ok().flatten().and_then(|t| t.trigger);
                if let Some(q) = c.quote.take().or_else(from_todo) {
                    if rt.thread_has_message(&target.id, &q.id) { c.quote = Some(q); } else {
                        crate::runtime::preferences_log(&rt.root_dir(), &format!("ev=reply_quote_omitted level=warn thread={} wake_target={} reason=quote_not_in_target_chat quote={}", c.id, target.id, q.id));
                    }
                }
                c
            }).collect();
            let reply_quotes = reply_quotes_of(&batch);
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
                &target.id,
                "completions",
                json!({"threads":batch.iter().map(|c| &c.id).collect::<Vec<_>>()}),
                completion_message_for(&batch, &settings.autonomy.review_policy),
                rid,
                reply_quotes,
            )?;
            with_state(store, |s| {
                s.pending_completions
                    .retain(|p| !batch.iter().any(|b| b.id == p.id && b.at == p.at));
                s.last_completion_wake = Some(stamp(now));
                s.last_auto_wake_at = Some(stamp(now));
            })?;
            // Delivered: stop watching threads whose Commander message has finished (attention notices keep the watch).
            let finished: Vec<String> = batch
                .iter()
                .filter(|c| !c.is_attention())
                .map(|c| c.id.clone())
                .collect();
            rt.commander_watch_release_for(&finished, Some(&chief.id));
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
        )?;
    }
    Ok(())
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
    #[test]
    fn completion_message_follows_the_review_policy() {
        let batch = vec![quoted("a", "u1", "Fix the footer")];
        let auto = completion_message_for(&batch, "auto");
        assert!(
            auto.contains("freddai_review_result")
                && auto.contains("do NOT post a chat message")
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
}
