//! Durable report-back obligation: when the user asked Master Chief (or a manager) for something that a worker thread
//! delivers, the chief owes the user a report in the chat that asked. The obligation lives on the to-do
//! (`Todo::report_back`, persisted in todos.json) so it survives restarts, missed events and a silent chief.
//!
//! Master Chief's chat shows a card only for (a) the final completion of a delegated task, (b) a genuine decision the
//! owner must make, (c) a real blocker. So: an accepted review is announced by the HOST (`post_final`, one
//! deterministic message per completion); the chief speaks only after `needs_user`; a silent chief, a busy chief or a
//! review timeout produce a host message only when the outcome is card-worthy (`card_worthy`); delays, check-ins and
//! the expiry of the overdue checks are logged, never posted. Bounded overdue checks (`REPORT_MAX_CHECKS`)
//! re-derive missed completions and surface real blockers (stopped / missing) once per state.
//! Every drop, reroute and fallback is a named structured log event; log lines carry ids, modes and states only, never
//! message bodies or quotes.
use crate::commander::{clip, Store, Todo};
use crate::commander_autonomy::Completion;
use crate::runtime::{Project, Runtime, SessionBrief};
use chrono::{DateTime, Duration, Utc};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

pub const MODE_RESULT: &str = "result";
pub const MODE_STATUS: &str = "status";
pub const STATE_OWED: &str = "owed";
pub const STATE_DELIVERED: &str = "delivered";
pub const STATE_CANCELLED: &str = "cancelled";
/// Overdue checks per obligation. After the last one the to-do goes to `needs_review` and the checks stop.
pub const REPORT_MAX_CHECKS: u32 = 3;
/// Minutes before check 1 (from `armed_at`), check 2 and check 3 (each from the previous check).
pub const REPORT_CHECK_DELAYS_MIN: [i64; 3] = [10, 20, 40];
/// A corrective send after a `not_met` review pushes the next check out to now plus this.
pub const REPORT_CORRECTION_PUSH_MIN: i64 = 10;
/// A completion with an owed report that sat undelivered this long (chief busy, paused, pending wake) is posted by the host.
pub const REPORT_BUSY_FALLBACK_MIN: i64 = 5;
/// Longest worker text in a host fallback message.
pub const FALLBACK_TEXT_CHARS: usize = 1200;
/// Request-id prefix of a host notice asking the chief to tell the user about a delay or blocker.
pub const CHECK_ID_PREFIX: &str = "commander-report-check-";
const WAKE_BATCH_PREFIX: &str = "commander-wake-batch-";

/// `Todo::report_back`. Every field is optional on disk so older todos.json files keep loading.
#[derive(Clone, Serialize, Deserialize, Debug, PartialEq, Default)]
#[serde(default)]
pub struct ReportBack {
    /// `result` (post the answer/draft itself) or `status` (only say that it is ready and where).
    pub mode: String,
    /// Session id of the chief conversation that made the request.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub chat: Option<String>,
    pub armed_at: String,
    /// Request key of the send/start that armed this cycle.
    pub armed_by: String,
    /// `owed`, `delivered` or `cancelled`.
    pub state: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub delivered_at: Option<String>,
    /// `chief`, `host_fallback`, `host_final` or `marked`.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub delivered_via: Option<String>,
    /// Completion key (`thread:at`) the delivery was for.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub delivered_for: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub next_check_at: Option<String>,
    pub checks_done: u32,
    /// Dedupe key of the last blocker notice (the blocked state, once per state).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub last_notice: Option<String>,
    /// How many times this to-do was armed again after an earlier cycle (0 for the first). Only used to keep the
    /// host's final message id deterministic per cycle (`report-back-<todo>-final`, `-final-<cycle>` after that).
    #[serde(skip_serializing_if = "is_zero")]
    pub cycle: u32,
}
fn is_zero(n: &u32) -> bool {
    *n == 0
}

/// Structured fields of a host-authored report message (`Message::report_back`). `kind` is always `report_back`.
#[derive(Clone, Serialize, Deserialize, Debug, PartialEq, Eq)]
pub struct ReportBackMeta {
    pub kind: String,
    pub thread: String,
    pub todo: String,
    pub mode: String,
    /// What the message reports: `done`, `failed`, `interrupted`, `stopped`, `blocked`, `waiting`, `missing`.
    pub state: String,
    /// The review verdict this message announces (set on the host's final message after `accepted`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub review: Option<ReviewMeta>,
}
/// `ReportBackMeta::review`: the chief's `freddai_review_result` verdict.
#[derive(Clone, Serialize, Deserialize, Debug, PartialEq, Eq)]
pub struct ReviewMeta {
    pub outcome: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub outcome_line: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub user_question: Option<String>,
}

/// Schema of the `report_back` argument of `freddai_send_message` and (chief callers only) `freddai_start_task`.
pub fn arg_schema() -> Value {
    json!({"type":"string","enum":["result","status","none"],"description":"Chief only: what you owe the user when this work finishes. \"result\": the user asked for an answer, draft or update and wants it in this conversation (you post it; the host posts it if you stay silent). \"status\": the user asked to keep the content out of this chat, so only tell them it is ready and where. \"none\": only when the user said they do not want to hear back. Omit it in a turn the user started (defaults to result); omit it in wakes, heartbeats and autonomous work (nothing is promised, and a promise already made stays)."})
}

/// The turn a call comes from was started by a real owner message. This IS `mcp_permissions::owner_message_authorizes`
/// (the check `user_requested` relies on), called as if the caller had said `user_requested`, so the two can never
/// disagree: the latest user-role message of the calling thread (in the calling project) has origin `user`, and a
/// WhatsApp message does not count (the host cannot tell which allow-listed number sent it; the chief can still arm
/// explicitly with `report_back`). A refused WhatsApp check is logged by that function as `permission.owner_check_refused`.
pub(crate) fn owner_turn(
    rt: &Runtime,
    db: &crate::runtime::Database,
    context: &crate::mcp::Context,
) -> bool {
    crate::mcp_permissions::owner_message_authorizes(rt, db, context, &json!({"user_requested": true}))
}

// ---------------------------------------------------------------- pure transitions

pub fn stamp(t: DateTime<Utc>) -> String {
    t.to_rfc3339_opts(chrono::SecondsFormat::Millis, true)
}
fn parse_ts(s: &str) -> Option<DateTime<Utc>> {
    crate::commander_autonomy::parse_ts(s)
}
pub fn is_owed(rb: &ReportBack) -> bool {
    rb.state == STATE_OWED
}
pub fn owed_of(todo: &Todo) -> Option<&ReportBack> {
    todo.report_back.as_ref().filter(|rb| is_owed(rb))
}
/// What the caller asked for with the `report_back` argument.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Requested {
    Result,
    Status,
    Off,
}
impl Requested {
    fn mode(self) -> Option<&'static str> {
        match self {
            Requested::Result => Some(MODE_RESULT),
            Requested::Status => Some(MODE_STATUS),
            Requested::Off => None,
        }
    }
}
pub fn parse_requested(value: Option<&str>) -> Result<Option<Requested>, String> {
    match value {
        None => Ok(None),
        Some("result") => Ok(Some(Requested::Result)),
        Some("status") => Ok(Some(Requested::Status)),
        Some("none") => Ok(Some(Requested::Off)),
        Some(other) => Err(format!(
            "report_back must be \"result\", \"status\" or \"none\", got \"{other}\""
        )),
    }
}
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ArmDecision {
    /// Nothing to arm and nothing to keep.
    Skip,
    /// A corrective send after a review: the owed obligation stays exactly as it is, only the next check moves.
    Preserve,
    /// A fresh cycle (state owed, no checks done, new `armed_by`).
    Arm(&'static str),
    /// Same cycle, new mode (a chief changing its mind, or an explicit value in a non-owner turn).
    ChangeMode(&'static str),
    Cancel,
}
/// Decide what a send/start (or `freddai_report_back`) does to the obligation.
/// `explicit` is the `report_back` argument; `owner_turn` says the calling turn was triggered by a real user message.
pub fn arm_decision(
    existing: Option<&ReportBack>,
    explicit: Option<Requested>,
    owner_turn: bool,
) -> ArmDecision {
    let owed = existing.is_some_and(is_owed);
    match explicit {
        None if owner_turn => ArmDecision::Arm(MODE_RESULT),
        None if owed => ArmDecision::Preserve,
        None => ArmDecision::Skip,
        Some(Requested::Off) if existing.is_some() => ArmDecision::Cancel,
        Some(Requested::Off) => ArmDecision::Skip,
        Some(r) => {
            let mode = r.mode().expect("not Off");
            if owner_turn || !owed {
                ArmDecision::Arm(mode)
            } else {
                ArmDecision::ChangeMode(mode)
            }
        }
    }
}
/// Apply a decision to the stored value. Returns the log event suffix (`armed`, `cancelled`, `changed`, `preserved`).
pub fn apply_decision(
    slot: &mut Option<ReportBack>,
    decision: ArmDecision,
    chat: Option<&str>,
    armed_by: &str,
    now: DateTime<Utc>,
) -> Option<&'static str> {
    match decision {
        ArmDecision::Skip => None,
        ArmDecision::Preserve => {
            let rb = slot.as_mut()?;
            rb.next_check_at = Some(stamp(
                now + Duration::minutes(REPORT_CORRECTION_PUSH_MIN),
            ));
            Some("preserved")
        }
        ArmDecision::Arm(mode) => {
            let cycle = slot.as_ref().map_or(0, |old| old.cycle + 1);
            *slot = Some(ReportBack {
                cycle,
                mode: mode.into(),
                chat: chat.map(str::to_owned),
                armed_at: stamp(now),
                armed_by: armed_by.into(),
                state: STATE_OWED.into(),
                next_check_at: Some(stamp(
                    now + Duration::minutes(REPORT_CHECK_DELAYS_MIN[0]),
                )),
                ..Default::default()
            });
            Some("armed")
        }
        ArmDecision::ChangeMode(mode) => {
            let rb = slot.as_mut()?;
            rb.mode = mode.into();
            if let Some(chat) = chat {
                rb.chat = Some(chat.to_owned());
            }
            Some("changed")
        }
        ArmDecision::Cancel => {
            let rb = slot.as_mut()?;
            rb.state = STATE_CANCELLED.into();
            rb.next_check_at = None;
            Some("cancelled")
        }
    }
}
/// Mark an owed report delivered for completion `key`. False (nothing changes) when it is not owed or this key was
/// already delivered, so a duplicate completion event or a re-run never posts twice.
pub fn mark_delivered(
    rb: &mut ReportBack,
    key: &str,
    via: &'static str,
    now: DateTime<Utc>,
) -> bool {
    if !is_owed(rb) || rb.delivered_for.as_deref() == Some(key) {
        return false;
    }
    rb.state = STATE_DELIVERED.into();
    rb.delivered_at = Some(stamp(now));
    rb.delivered_via = Some(via.into());
    rb.delivered_for = Some(key.into());
    rb.next_check_at = None;
    true
}
/// An overdue check is due when the obligation is owed, has checks left and `next_check_at` has passed.
pub fn check_due(rb: &ReportBack, now: DateTime<Utc>) -> bool {
    is_owed(rb)
        && rb.checks_done < REPORT_MAX_CHECKS
        && rb
            .next_check_at
            .as_deref()
            .and_then(parse_ts)
            .is_some_and(|at| at <= now)
}
/// One check was made: count it and schedule the next. True when it was the last one.
pub fn advance_check(rb: &mut ReportBack, now: DateTime<Utc>) -> bool {
    rb.checks_done += 1;
    match REPORT_CHECK_DELAYS_MIN.get(rb.checks_done as usize) {
        Some(minutes) if rb.checks_done < REPORT_MAX_CHECKS => {
            rb.next_check_at = Some(stamp(now + Duration::minutes(*minutes)));
            false
        }
        _ => {
            rb.next_check_at = None;
            true
        }
    }
}
/// A `superseded` review: the stopped thread's to-do `from` no longer owes a report (its work is not finished, so no
/// completion is ever posted for it). When the successor's to-do `to` is still open and owes none, the promise moves
/// there (same chat and mode, a fresh check schedule), so the user still hears the result once. Returns whether it moved.
pub(crate) fn hand_over(store: &Store, from: &str, to: &str) -> Result<bool, String> {
    let now = Utc::now();
    let (old, owed) = store.todo_update_with(from, |t| {
        let owed = t.report_back.clone().filter(is_owed);
        if let Some(rb) = t.report_back.as_mut().filter(|rb| is_owed(rb)) {
            rb.state = STATE_CANCELLED.into();
            rb.next_check_at = None;
        }
        let event = owed.as_ref().map(|_| "report-back cancelled (handed over)".to_owned());
        (owed, event)
    })?;
    let Some(owed) = owed else {
        return Ok(false);
    };
    let (next, carried) = store.todo_update_with(to, |t| {
        let open = !matches!(t.status.as_str(), "done" | "dropped");
        if !open || t.report_back.as_ref().is_some_and(is_owed) {
            return (false, None);
        }
        t.report_back = Some(ReportBack {
            mode: owed.mode.clone(),
            chat: owed.chat.clone(),
            armed_at: stamp(now),
            armed_by: format!("handed-over-{from}"),
            state: STATE_OWED.into(),
            next_check_at: Some(stamp(now + Duration::minutes(REPORT_CHECK_DELAYS_MIN[0]))),
            cycle: t.report_back.as_ref().map_or(0, |rb| rb.cycle + 1),
            ..Default::default()
        });
        (true, Some("report-back armed (handed over)".to_owned()))
    })?;
    log(json!({"event":"commander.report_back.handed_over","todo":old.id,"thread":old.thread,"to_todo":next.id,"to_thread":next.thread,"carried":carried}));
    Ok(carried)
}
/// The user closing a to-do (done or dropped) ends the promise. Called by `Store::todo_apply_patch` for the UI's saves.
pub(crate) fn cancel_for_closed_todo(before: &Todo, after: &mut Todo, now: &str) {
    let closed = |t: &Todo| matches!(t.status.as_str(), "done" | "dropped");
    if closed(after) && !closed(before) {
        if let Some(rb) = after.report_back.as_mut().filter(|rb| is_owed(rb)) {
            rb.state = STATE_CANCELLED.into();
            rb.next_check_at = None;
            after.history.push(crate::commander::HistoryEntry {
                at: now.into(),
                event: "report-back cancelled".into(),
                detail: Some("to-do closed by the user".into()),
            });
            log(json!({"event":"commander.report_back.cancelled","todo":after.id,"thread":after.thread,"reason":"todo_closed_by_user"}));
        }
    }
}

// ---------------------------------------------------------------- wording

/// Line of an old queued wake notice that told the chief a report was owed (see `commander_autonomy::without_owed`).
pub const OWED_DELIVERED_HINT: &str = "If you already gave the user this exact result in this conversation, call freddai_report_back with delivered:true instead of repeating it.";

fn link(thread: &str) -> String {
    crate::mcp::thread_link(thread)
}
/// What a host fallback message reports.
#[derive(Clone, Debug, PartialEq)]
pub enum Fallback {
    Finished { failed: bool, body: String },
    Blocked { state: String },
}
pub fn fallback_text(mode: &str, title: &str, thread: &str, what: &Fallback) -> String {
    let title = clip(title, 80);
    let link = link(thread);
    match what {
        Fallback::Finished { failed: false, body } if mode == MODE_RESULT => {
            if body.trim().is_empty() {
                format!("{title} finished.\n\n{link}")
            } else {
                format!("{title} finished.\n\n{}\n\n{link}", clip(body, FALLBACK_TEXT_CHARS))
            }
        }
        Fallback::Finished { failed: false, .. } => format!("{title} is ready in its thread.\n\n{link}"),
        Fallback::Finished { failed: true, body } if mode == MODE_RESULT && !body.trim().is_empty() => {
            format!("{title} failed.\n\n{}\n\n{link}", clip(body, FALLBACK_TEXT_CHARS))
        }
        Fallback::Finished { failed: true, .. } => format!("{title} failed.\n\n{link}"),
        Fallback::Blocked { state } => format!("{title} is {state}; no result yet.\n\n{link}"),
    }
}
fn blocker_notice(title: &str, thread: &str, state: &str, cause: Option<&str>) -> String {
    let cause = cause
        .map(|c| format!(" (stop cause: {c})"))
        .unwrap_or_default();
    let what = match state {
        "missing" => "gone (deleted or archived)".to_owned(),
        other => other.to_owned(),
    };
    format!("Report check (host notice, not a user message): \"{}\" (thread {thread}) is {what}{cause} and has no result for the user yet. This is a real blocker: tell the user in ONE short line what is blocking, with what you need on a `**DECIDE:**` or `**YOU CHECK:**` line, or resolve it yourself (freddai_read_thread, then freddai_send_message if the thread can continue). You cannot approve or answer for the user.", clip(title, 80))
}

// ---------------------------------------------------------------- logging

fn log(event: Value) {
    eprintln!("{event}");
}
/// One structured `chief.post` event every time the host appends a message to a Master Chief chat or queues a
/// wake/notice for it (`kind`: wake_batch | attention | heartbeat | due | report_check | fallback | final), so a burst
/// of chat lines can be counted from host.log (`~/Library/Logs/Freddai/host.log`).
pub(crate) fn chief_post(id: &str, kind: &str, thread: Value, todo: Value, reason: &str) {
    let event = json!({"event":"chief.post","id":id,"kind":kind,"thread":thread,"todo":todo,"reason":reason});
    #[cfg(test)]
    POSTS.lock().unwrap().push(event.clone());
    log(event);
}
/// Test-only record of every `chief.post` event (tests share one process: filter by your own ids).
#[cfg(test)]
pub(crate) static POSTS: std::sync::Mutex<Vec<Value>> = std::sync::Mutex::new(Vec::new());
/// A suppressed fallback is logged once per (reason, to-do, key): the tick would otherwise repeat it every 30 seconds.
fn log_suppressed_once(dedupe: String, event: Value) {
    static SEEN: std::sync::LazyLock<std::sync::Mutex<std::collections::HashSet<String>>> =
        std::sync::LazyLock::new(Default::default);
    if SEEN.lock().unwrap().insert(dedupe) {
        log(event);
    }
}

// ---------------------------------------------------------------- worker facts

/// What the host needs to know about a worker thread right now.
pub(crate) struct Worker {
    pub title: String,
    pub status: String,
    pub updated: u64,
    pub live: bool,
    pub stop_cause: Option<String>,
    pub error: Option<String>,
    pub digest: Option<crate::workspace_store::AssistantDigest>,
    pub last_text: String,
}
pub(crate) fn worker(rt: &Runtime, thread: &str) -> Option<Worker> {
    let s = rt.thread_transcript(thread, 0..0).ok().flatten()?;
    Some(Worker {
        title: s.title.clone(),
        status: s.status.to_string(),
        updated: s.updated,
        live: !s.archived && s.deleted_at.is_none() && s.status != "archived",
        stop_cause: s.executions.last().and_then(|a| a.stop_cause.clone()),
        error: s.error.clone(),
        digest: s
            .summary
            .as_ref()
            .and_then(|x| x.last_assistant_digest.clone()),
        last_text: s
            .messages
            .iter()
            .rev()
            .find(|m| m.role == "assistant" && !m.text.trim().is_empty())
            .map(|m| m.text.to_string())
            .unwrap_or_default(),
    })
}
/// Lines of the worker text that are only a markdown image (`![alt](path)`).
fn image_lines(text: &str) -> Vec<&str> {
    text.lines()
        .map(str::trim)
        .filter(|l| l.starts_with("![") && l.ends_with(')') && l.contains("]("))
        .collect()
}
/// The finished-result fallback in the chief's report shape: the RESULT line as the debrief, then PROOF (and the
/// worker's own images), then DECIDE or YOU CHECK, then the thread link. None without a digest RESULT.
pub(crate) fn card_fallback_text(
    thread: &str,
    digest: Option<&crate::workspace_store::AssistantDigest>,
    last_text: &str,
) -> Option<String> {
    let d = digest?;
    let tldr = d.tldr.as_deref().filter(|t| !t.trim().is_empty())?;
    let mut parts: Vec<String> = vec![tldr.trim().to_owned()];
    let mut proof: Vec<String> = Vec::new();
    if let Some(p) = d.proof.as_deref().filter(|p| !p.trim().is_empty()) {
        proof.push(format!("**PROOF:** {}", p.trim()));
    }
    proof.extend(image_lines(last_text).into_iter().map(str::to_owned));
    if !proof.is_empty() {
        parts.push(proof.join("\n"));
    }
    if let Some(x) = d.decide.as_deref().filter(|x| !x.trim().is_empty()) {
        parts.push(format!("**DECIDE:** {}", x.trim()));
    } else if let Some(x) = d.you_check.as_deref().filter(|x| !x.trim().is_empty()) {
        parts.push(format!("**YOU CHECK:** {}", x.trim()));
    }
    parts.push(link(thread));
    Some(parts.join("\n\n"))
}
/// The same digest/status-card text `freddai_review_result` reads, as plain lines (clipped by the caller).
fn digest_text(w: &Worker) -> String {
    let mut lines: Vec<String> = Vec::new();
    if let Some(d) = &w.digest {
        if let Some(s) = &d.status {
            lines.push(format!("Status: {s}"));
        }
        if let Some(t) = &d.tldr {
            lines.push(t.clone());
        }
        if let Some(x) = &d.decide {
            lines.push(format!("Decide: {x}"));
        }
        if let Some(x) = &d.you_check {
            lines.push(format!("You check: {x}"));
        }
    }
    if lines.is_empty() {
        lines.push(w.last_text.clone());
    }
    lines.join("\n")
}
/// A host fallback (the chief stayed silent, was busy, or its review timed out) may post only a card-worthy outcome:
/// the worker's final status is DECISION NEEDED, NEEDS YOUR CHECK or BLOCKED, the thread failed with no send-back
/// pending, or the review handed the user a question (`needs_user`). Anything else (DONE, RESEARCH ONLY, no card) is
/// not worth a line in the chat; the to-do and its thread still show it.
pub(crate) fn card_worthy(w: Option<&Worker>, todo: &Todo) -> bool {
    if todo.user_question.is_some() {
        return true;
    }
    let Some(w) = w else {
        return false;
    };
    if w.status == "failed" && !todo.review_sendback_pending {
        return true;
    }
    w.digest
        .as_ref()
        .and_then(|d| d.status.as_deref())
        .map(|s| s.trim().to_uppercase())
        .is_some_and(|s| crate::commander::BLOCKING_DIGEST_STATUSES.iter().any(|b| s.starts_with(b)))
}
/// Observed state of a worker for the overdue checks.
#[derive(Debug, PartialEq, Clone)]
enum Observed {
    Missing,
    Running,
    Finished,
    Blocker(String),
}
fn observe(w: Option<&Worker>) -> Observed {
    let Some(w) = w.filter(|w| w.live) else {
        return Observed::Missing;
    };
    match w.status.as_str() {
        "done" | "failed" => Observed::Finished,
        "waiting" | "interrupted" | "stopped" | "blocked" => Observed::Blocker(w.status.clone()),
        _ => Observed::Running,
    }
}

/// The worker is running again: a completion recorded before that belongs to an earlier send, so it must not count as
/// the delivery of the cycle the user is waiting on now (the newer completion will be reported when it comes).
fn superseded(rt: &Runtime, thread: &str) -> bool {
    worker(rt, thread).is_some_and(|w| w.live && matches!(w.status.as_str(), "starting" | "running"))
}

// ---------------------------------------------------------------- arming

/// Arm, change or cancel the obligation of `todo_id` after a send/start (or from `freddai_report_back`).
pub(crate) fn arm_for_todo(
    store: &Store,
    todo_id: &str,
    requested: Option<&str>,
    owner_turn: bool,
    chat: Option<&str>,
    armed_by: &str,
) -> Result<(), String> {
    let explicit = parse_requested(requested)?;
    let now = Utc::now();
    let ((event, mode), todo) = {
        let (todo, out) = store.todo_update_with(todo_id, |t| {
            let decision = arm_decision(t.report_back.as_ref(), explicit, owner_turn);
            let event = apply_decision(&mut t.report_back, decision, chat, armed_by, now);
            let mode = t.report_back.as_ref().map(|rb| rb.mode.clone());
            let history = event
                .filter(|e| *e != "preserved")
                .map(|e| format!("report-back {e}"));
            ((event, mode), history)
        })?;
        (out, todo)
    };
    if let Some(event) = event {
        log(json!({"event":format!("commander.report_back.{event}"),"todo":todo.id,"thread":todo.thread,"mode":mode,"chat":chat,"armed_by":armed_by,"owner_turn":owner_turn}));
    }
    Ok(())
}

// ---------------------------------------------------------------- routing and fallback

/// The chat a report for `rb` goes to: its own chat when that session still exists, belongs to this chief and (for a
/// turn that must run there) is not paused; otherwise the chief's main conversation, loudly.
pub(crate) fn resolve_chat(
    rt: &Runtime,
    chief: &Project,
    rb: &ReportBack,
    main: Option<&str>,
    for_turn: bool,
    todo: &str,
) -> Option<String> {
    if let Some(chat) = rb.chat.as_deref() {
        let reason = match rt.session_brief(chat) {
            None => Some("chat_missing"),
            Some(b) if b.project != chief.id => Some("chat_not_this_chief"),
            Some(b) if !b.live => Some("chat_archived_or_deleted"),
            Some(_) if for_turn && rt.queue_state(chat).0 => Some("chat_paused"),
            Some(_) => None,
        };
        match reason {
            None => return Some(chat.to_owned()),
            Some(reason) => {
                log(json!({"event":"commander.report_back.rerouted","todo":todo,"chat":chat,"to":main,"reason":reason}));
            }
        }
    }
    main.map(str::to_owned)
}
fn safe_key(key: &str) -> String {
    key.chars()
        .map(|c| if c.is_whitespace() || c == '/' { '_' } else { c })
        .collect()
}
/// The host appends ONE visible message to the report chat, then marks the obligation delivered (when it delivers a
/// completion). Exactly once per `key`: the message id is deterministic and an existing id is never appended again, so
/// a re-run, a duplicate event or a restart between the append and the state write cannot post twice.
/// A finished-result fallback (chief silent / busy / review timeout) posts only when the outcome is card-worthy; a
/// suppressed one posts nothing and is logged as `commander.report_back.fallback_suppressed`. A blocker (the worker
/// stopped or is missing) is always card-worthy.
#[allow(clippy::too_many_arguments)]
pub(crate) fn host_fallback(
    rt: &Runtime,
    store: &Store,
    chief: &Project,
    todo_id: &str,
    key: &str,
    what: Fallback,
    reason: &str,
    main: Option<&str>,
) -> Result<bool, String> {
    host_post(rt, store, chief, todo_id, key, what, reason, main, None)
}

/// The final completion message of a to-do whose review was just `accepted`: posted by the host, once, in the chat
/// that asked (else the chief's main conversation). Only a to-do that owes a report gets one. The message id is
/// `report-back-<todo>-final`; a later cycle of the same to-do (armed again after an owner send, then accepted again)
/// gets `-<cycle>` as a suffix, so every cycle posts exactly one and a replay of one cycle posts nothing.
pub(crate) fn post_final(
    rt: &Runtime,
    store: &Store,
    chief: &Project,
    todo_id: &str,
    review: ReviewMeta,
    main: Option<&str>,
) -> Result<bool, String> {
    let todo = store
        .todos()?
        .into_iter()
        .find(|t| t.id == todo_id)
        .ok_or("To-do not found")?;
    let Some(rb) = owed_of(&todo).cloned() else {
        return Ok(false);
    };
    todo.thread.as_ref().ok_or("The to-do has no thread")?;
    let main_id = match main {
        Some(m) => Some(m.to_owned()),
        None => crate::commander::main_thread_pub(rt, store, &chief.id)?,
    };
    let key = match rb.cycle {
        0 => "final".to_owned(),
        n => format!("final-{n}"),
    };
    host_post(
        rt,
        store,
        chief,
        todo_id,
        &key,
        Fallback::Finished { failed: false, body: String::new() },
        "final",
        main_id.as_deref(),
        Some(review),
    )
}

#[allow(clippy::too_many_arguments)]
fn host_post(
    rt: &Runtime,
    store: &Store,
    chief: &Project,
    todo_id: &str,
    key: &str,
    what: Fallback,
    reason: &str,
    main: Option<&str>,
    review: Option<ReviewMeta>,
) -> Result<bool, String> {
    let todo = store
        .todos()?
        .into_iter()
        .find(|t| t.id == todo_id)
        .ok_or("To-do not found")?;
    let Some(rb) = todo.report_back.clone() else {
        return Ok(false);
    };
    let delivering = matches!(what, Fallback::Finished { .. });
    if delivering && (!is_owed(&rb) || rb.delivered_for.as_deref() == Some(key)) {
        return Ok(false);
    }
    let thread = todo.thread.clone().ok_or("The to-do has no thread")?;
    if delivering && superseded(rt, &thread) {
        log(json!({"event":"commander.report_back.stale_completion_skipped","todo":todo.id,"thread":thread,"key":key,"reason":reason}));
        return Ok(false);
    }
    let w = worker(rt, &thread);
    if delivering && review.is_none() && !card_worthy(w.as_ref(), &todo) {
        let digest_status = w
            .as_ref()
            .and_then(|w| w.digest.as_ref())
            .and_then(|d| d.status.clone());
        let state = w.as_ref().map(|w| w.status.clone());
        log_suppressed_once(
            format!("{reason}|{}|{key}", todo.id),
            json!({"event":"commander.report_back.fallback_suppressed","reason":reason,"todo":todo.id,"thread":thread,"state":state,"digest_status":digest_status,"key":key}),
        );
        return Ok(false);
    }
    let title = w
        .as_ref()
        .map(|w| w.title.clone())
        .unwrap_or_else(|| todo.title.clone());
    // The same digest the review reads; the error summary only in result mode (the caller picks the Fallback).
    let what = match what {
        Fallback::Finished { failed, .. } => {
            let body = w
                .as_ref()
                .map(|w| {
                    if failed {
                        w.error.clone().unwrap_or_else(|| digest_text(w))
                    } else {
                        digest_text(w)
                    }
                })
                .unwrap_or_default();
            Fallback::Finished { failed, body }
        }
        other => other,
    };
    let state = match &what {
        Fallback::Finished { failed: true, .. } => "failed".to_owned(),
        Fallback::Finished { .. } => "done".to_owned(),
        Fallback::Blocked { state } => state.clone(),
    };
    let Some(chat) = resolve_chat(rt, chief, &rb, main, false, &todo.id) else {
        let error = "no chat to post the report to";
        log(json!({"event":"commander.report_back.host_fallback_failed","todo":todo.id,"thread":thread,"reason":reason,"error":error}));
        return Err(error.into());
    };
    let card_text = match &what {
        Fallback::Finished { failed: false, .. } if rb.mode == MODE_RESULT => w
            .as_ref()
            .and_then(|w| card_fallback_text(&thread, w.digest.as_ref(), &w.last_text)),
        _ => None,
    };
    let text = card_text.unwrap_or_else(|| fallback_text(&rb.mode, &title, &thread, &what));
    let message_id = format!("report-back-{}-{}", todo.id, safe_key(key));
    let appended = rt
        .append_report_back_message(
            &chat,
            &message_id,
            text,
            ReportBackMeta {
                kind: "report_back".into(),
                thread: thread.clone(),
                todo: todo.id.clone(),
                mode: rb.mode.clone(),
                state: state.clone(),
                review: review.clone(),
            },
            crate::runtime::CompletionTarget {
                thread: thread.clone(),
                title: title.clone(),
                state,
                trigger: todo.trigger.clone(),
                subject: crate::commander::todo_subject(&todo),
                card: w.as_ref().and_then(|w| w.digest.clone()),
            },
        )
        .inspect_err(|error| {
            log(json!({"event":"commander.report_back.host_fallback_failed","todo":todo.id,"thread":thread,"chat":chat,"reason":reason,"error":error}));
        })?;
    if delivering {
        let now = Utc::now();
        store.todo_update_with(&todo.id, |t| {
            let changed = t
                .report_back
                .as_mut()
                .is_some_and(|rb| mark_delivered(rb, key, if review.is_some() { "host_final" } else { "host_fallback" }, now));
            (
                (),
                changed.then(|| {
                    if review.is_some() {
                        "report-back delivered (host final)".to_owned()
                    } else {
                        "report-back delivered (host fallback)".to_owned()
                    }
                }),
            )
        })?;
        rt.strip_owed_from_queued_wakes(&thread);
    }
    log(json!({"event":"commander.report_back.host_fallback","todo":todo.id,"thread":thread,"chat":chat,"mode":rb.mode,"reason":reason,"key":key,"appended":appended}));
    if appended {
        chief_post(
            &message_id,
            if review.is_some() { "final" } else { "fallback" },
            json!(thread),
            json!(todo.id),
            reason,
        );
    } else {
        log(json!({"event":"commander.report_back.host_fallback_duplicate_skipped","todo":todo.id,"key":key,"chat":chat}));
    }
    Ok(appended)
}

// ---------------------------------------------------------------- chief turn finished

/// `thread:at` pairs of a wake-batch request id (or its queued-id form).
pub(crate) fn batch_keys(request: &str, chief: &Project) -> Vec<(String, String)> {
    let Some(tail) = request.strip_prefix(WAKE_BATCH_PREFIX) else {
        return vec![];
    };
    let tail = tail
        .strip_prefix(&format!("m{}-", chief.id))
        .unwrap_or(tail);
    tail.split(',')
        .filter_map(|p| p.split_once(':'))
        .map(|(t, at)| (t.to_owned(), at.to_owned()))
        .collect()
}
/// Called when a turn of a chief thread ended. A wake-batch turn delivers (or fails to deliver) the owed reports of
/// its batch; a report-check turn that stayed silent gets the host's one-line fallback.
pub(crate) fn on_chief_turn_finished(rt: &Runtime, sid: &str) {
    let Some(turn) = rt.chief_turn_info(sid) else {
        return;
    };
    let Some(chief) = rt.chief_projects().into_iter().find(|c| c.id == turn.project) else {
        return;
    };
    let store = Store::new(&chief.path);
    if let Err(error) = chief_turn_inner(rt, &store, &chief, sid, &turn) {
        log(json!({"event":"commander.report_back.turn_finish_failed","chat":sid,"error":error}));
    }
}
fn chief_turn_inner(
    rt: &Runtime,
    store: &Store,
    chief: &Project,
    sid: &str,
    turn: &crate::runtime::ChiefTurn,
) -> Result<(), String> {
    if turn.request.starts_with(WAKE_BATCH_PREFIX) {
        let policy = crate::commander::review_policy_of(store, chief);
        for (thread, at) in batch_keys(&turn.request, chief) {
            let key = format!("{thread}:{at}");
            let Some(todo) = store.todo_for_thread(&thread)? else {
                continue;
            };
            let Some(rb) = owed_of(&todo).filter(|rb| rb.delivered_for.as_deref() != Some(&key))
            else {
                continue;
            };
            // Only a review that accepted the result or handed it to the user counts; not_met (and an unreviewed
            // to-do) leaves the report owed.
            let reviewed = match todo.status.as_str() {
                "done" => true,
                "needs_review" => todo.user_question.is_some() || policy == "manual",
                _ => false,
            };
            if !reviewed {
                continue;
            }
            if turn.spoke {
                if superseded(rt, &thread) {
                    log(json!({"event":"commander.report_back.stale_completion_skipped","todo":todo.id,"thread":thread,"key":key,"reason":"chief_spoke_worker_running_again"}));
                    continue;
                }
                let now = Utc::now();
                let (_, changed) = store.todo_update_with(&todo.id, |t| {
                    let changed = t
                        .report_back
                        .as_mut()
                        .is_some_and(|rb| mark_delivered(rb, &key, "chief", now));
                    (changed, changed.then(|| "report-back delivered (chief)".to_owned()))
                })?;
                if changed {
                    log(json!({"event":"commander.report_back.delivered","todo":todo.id,"thread":thread,"chat":sid,"via":"chief","key":key,"mode":rb.mode}));
                }
            } else {
                let failed = worker(rt, &thread).is_some_and(|w| w.status == "failed");
                host_fallback(
                    rt,
                    store,
                    chief,
                    &todo.id,
                    &key,
                    Fallback::Finished {
                        failed,
                        body: String::new(),
                    },
                    "chief_silent",
                    Some(sid),
                )?;
            }
        }
    } else if let Some(rest) = turn.request.strip_prefix(CHECK_ID_PREFIX) {
        let rest = rest
            .strip_prefix(&format!("m{}-", chief.id))
            .unwrap_or(rest);
        if turn.spoke {
            return Ok(());
        }
        for todo in store.todos()? {
            if owed_of(&todo).is_none() {
                continue;
            }
            let Some(tail) = rest.strip_prefix(&format!("{}-", todo.id)) else {
                continue;
            };
            let Some((state, at)) = tail.rsplit_once('-') else {
                continue;
            };
            if state == "running" {
                continue;
            }
            host_fallback(
                rt,
                store,
                chief,
                &todo.id,
                &format!("{state}-{at}"),
                Fallback::Blocked {
                    state: state.to_owned(),
                },
                "chief_silent",
                Some(sid),
            )?;
        }
    }
    Ok(())
}

// ---------------------------------------------------------------- worker ended without a result

/// A worker ended interrupted/stopped/blocked: nobody is told by a completion. If a report is owed, make the next
/// tick check it now (so the blocker is surfaced); either way the drop is a named event.
pub(crate) fn on_worker_stopped(_rt: &Runtime, chiefs: &[Project], brief: &SessionBrief) {
    let now = Utc::now();
    let mut owed_any = false;
    for chief in chiefs {
        let store = Store::new(&chief.path);
        let Ok(Some(todo)) = store.todo_for_thread(&brief.id) else {
            continue;
        };
        if owed_of(&todo).is_none() {
            continue;
        }
        owed_any = true;
        let result = store.todo_update_with(&todo.id, |t| {
            // An interrupted worker (app/host restart) is recovered by the resume mechanism: no early check.
            if let Some(rb) = t.report_back.as_mut().filter(|_| brief.status != "interrupted") {
                rb.next_check_at = Some(stamp(now));
            }
            ((), None)
        });
        log(json!({"event":"commander.report_back.worker_stopped","todo":todo.id,"thread":brief.id,"status":brief.status,"chief":chief.id,"check_now":result.is_ok()}));
        if let Err(error) = result {
            log(json!({"event":"commander.report_back.worker_stopped_failed","todo":todo.id,"thread":brief.id,"error":error}));
        }
    }
    if !owed_any {
        log(json!({"event":"commander.worker_stopped_unreported","thread":brief.id,"status":brief.status,"watched":brief.commander_watch}));
    }
}

/// Reviews the chief did not do in time (or could not, paused chat) were moved to `needs_review`: a report owed on
/// any of them is posted by the host now. `keys` maps to-do id -> its `review_requested_at`, the key the post is filed under.
pub(crate) fn on_reviews_expired(
    rt: &Runtime,
    store: &Store,
    chief: &Project,
    ids: &[String],
    keys: &std::collections::HashMap<String, String>,
    reason: &str,
    main: Option<&str>,
) {
    for id in ids {
        let Some(todo) = store.todos().ok().and_then(|all| all.into_iter().find(|t| &t.id == id))
        else {
            continue;
        };
        let (Some(thread), Some(_)) = (todo.thread.as_deref(), owed_of(&todo)) else {
            continue;
        };
        let key = format!(
            "{thread}:{}",
            keys.get(id).map(String::as_str).unwrap_or("review-timeout")
        );
        let failed = worker(rt, thread).is_some_and(|w| w.status == "failed");
        if let Err(error) = host_fallback(
            rt,
            store,
            chief,
            id,
            &key,
            Fallback::Finished {
                failed,
                body: String::new(),
            },
            reason,
            main,
        ) {
            log(json!({"event":"commander.report_back.host_fallback_failed","todo":id,"reason":reason,"error":error}));
        }
    }
}

// ---------------------------------------------------------------- tick maintenance

/// Queued wake keys (`thread`, `at`) in the chats the chief may hold wakes in.
fn queued_wake_keys(rt: &Runtime, chief: &Project, chats: &[String]) -> Vec<(String, String)> {
    let mut out = Vec::new();
    for chat in chats {
        for id in rt.queue_state(chat).1 {
            out.extend(batch_keys(&id, chief));
        }
    }
    out
}
/// Host-side report-back upkeep, called from the autonomy tick before completions are flushed:
/// posts reports that sat undelivered too long, and runs the bounded overdue checks.
pub(crate) fn tick_maintenance(
    rt: &Runtime,
    store: &Store,
    chief: &Project,
    main: &SessionBrief,
    now: DateTime<Utc>,
    pending: &[Completion],
) -> Result<(), String> {
    let todos = store.todos()?;
    let owed: Vec<&Todo> = todos.iter().filter(|t| owed_of(t).is_some()).collect();
    if owed.is_empty() {
        return Ok(());
    }
    let mut chats: Vec<String> = vec![main.id.clone()];
    chats.extend(owed.iter().filter_map(|t| t.report_back.as_ref()?.chat.clone()));
    chats.sort();
    chats.dedup();
    let queued = queued_wake_keys(rt, chief, &chats);
    let age_limit = Duration::minutes(REPORT_BUSY_FALLBACK_MIN);
    for todo in &owed {
        let (Some(thread), Some(rb)) = (todo.thread.as_deref(), todo.report_back.as_ref()) else {
            continue;
        };
        // 0. A to-do accepted without a `freddai_review_result` call (the review timed out and the thread's card said
        // DONE) is announced by the host like any accepted result, once the chief's chat is free.
        if todo.status == "done" && todo.auto_accepted {
            let busy = resolve_chat(rt, chief, rb, Some(&main.id), true, &todo.id)
                .and_then(|c| rt.session_brief(&c))
                .and_then(|c| crate::commander_autonomy::blocker(rt, &c, "report_check"));
            if busy.is_none() {
                post_final(
                    rt,
                    store,
                    chief,
                    &todo.id,
                    ReviewMeta {
                        outcome: "accepted".into(),
                        outcome_line: todo.completion_note.clone(),
                        user_question: None,
                    },
                    Some(&main.id),
                )?;
            }
            continue;
        }
        // 1. A completion that has waited too long for a busy, paused or backed-up chief is posted by the host.
        let waiting = pending
            .iter()
            .filter(|c| c.id == thread && !c.is_attention())
            .map(|c| c.at.clone())
            .chain(
                queued
                    .iter()
                    .filter(|(t, _)| t == thread)
                    .map(|(_, at)| at.clone()),
            );
        for at in waiting {
            let key = format!("{thread}:{at}");
            if rb.delivered_for.as_deref() == Some(&key) {
                continue;
            }
            if parse_ts(&at).is_some_and(|t| now - t > age_limit) {
                let failed = worker(rt, thread).is_some_and(|w| w.status == "failed");
                host_fallback(
                    rt,
                    store,
                    chief,
                    &todo.id,
                    &key,
                    Fallback::Finished {
                        failed,
                        body: String::new(),
                    },
                    "chief_busy",
                    Some(&main.id),
                )?;
            }
        }
    }
    // 2. Overdue checks (re-read: the fallbacks above changed state).
    for todo in store.todos()? {
        let Some(rb) = owed_of(&todo)
            .filter(|rb| check_due(rb, now) || stopped_unannounced(rt, &todo, rb))
            .cloned()
        else {
            continue;
        };
        if let Err(error) = overdue_check(rt, store, chief, main, &todo, &rb, now, pending, &queued) {
            log(json!({"event":"commander.report_back.overdue_check_failed","todo":todo.id,"error":error}));
        }
    }
    Ok(())
}
/// The worker of an owed report is stopped (interrupted / stopped / blocked / missing) and that exact state has not been
/// announced yet: due now, whatever `next_check_at` says. This covers a restart, where the worker comes back interrupted
/// without `on_worker_stopped` running. Still bounded by `REPORT_MAX_CHECKS`; closed to-dos and waiting workers never match.
fn stopped_unannounced(rt: &Runtime, todo: &Todo, rb: &ReportBack) -> bool {
    if !is_owed(rb) || rb.checks_done >= REPORT_MAX_CHECKS || matches!(todo.status.as_str(), "done" | "dropped") {
        return false;
    }
    let Some(thread) = todo.thread.as_deref() else {
        return false;
    };
    let w = worker(rt, thread);
    let state = match observe(w.as_ref()) {
        Observed::Missing => "missing".to_owned(),
        Observed::Blocker(s) if s != "waiting" && s != "interrupted" => s,
        _ => return false,
    };
    rb.last_notice.as_deref() != Some(state.as_str())
}
#[allow(clippy::too_many_arguments)]
fn overdue_check(
    rt: &Runtime,
    store: &Store,
    chief: &Project,
    main: &SessionBrief,
    todo: &Todo,
    rb: &ReportBack,
    now: DateTime<Utc>,
    pending: &[Completion],
    queued: &[(String, String)],
) -> Result<(), String> {
    let Some(thread) = todo.thread.as_deref() else {
        return Ok(());
    };
    // A closed to-do is never "overdue": dropped ends the promise; done is announced by the host when it was accepted
    // (`post_final`, from the review or from `tick_maintenance`) and otherwise by the chief, never reopened or expired.
    if matches!(todo.status.as_str(), "done" | "dropped") {
        if todo.status == "dropped" {
            store.todo_update_with(&todo.id, |t| {
                if let Some(rb) = t.report_back.as_mut().filter(|rb| is_owed(rb)) {
                    rb.state = STATE_CANCELLED.into();
                    rb.next_check_at = None;
                }
                ((), Some("report-back cancelled (to-do dropped)".to_owned()))
            })?;
            log(json!({"event":"commander.report_back.cancelled","todo":todo.id,"thread":thread,"reason":"todo_dropped"}));
        }
        return Ok(());
    }
    let w = worker(rt, thread);
    let observed = observe(w.as_ref());
    let armed = parse_ts(&rb.armed_at).unwrap_or(now);
    let minutes = (now - armed).num_minutes().max(0);
    let title = w
        .as_ref()
        .map(|w| w.title.clone())
        .unwrap_or_else(|| todo.title.clone());
    let mut action = "none";
    let mut recovered = false;
    // The notice target: the chat that asked, else the main conversation.
    let target = resolve_chat(rt, chief, rb, Some(&main.id), true, &todo.id);
    let notice = |rid_state: &str, at: u64, text: String| -> Result<bool, String> {
        let Some(chat) = target.as_deref().and_then(|c| rt.session_brief(c)) else {
            return Err("no chat to send the check notice to".into());
        };
        if crate::commander_autonomy::blocker(rt, &chat, "report_check").is_some() {
            return Ok(false);
        }
        let rid = crate::commander_autonomy::wake_id(
            chief,
            "report-check",
            &format!("{}-{rid_state}-{at}", todo.id),
        );
        crate::commander_autonomy::send(
            rt,
            store,
            &chat.id,
            "report_check",
            json!({"todo":todo.id,"thread":thread,"state":rid_state}),
            text,
            rid,
            vec![],
            vec![],
        )?;
        Ok(true)
    };
    let mut deferred = false;
    match &observed {
        Observed::Finished => {
            let w = w.as_ref().expect("finished worker exists");
            let in_flight = pending.iter().any(|c| c.id == thread && !c.is_attention())
                || queued.iter().any(|(t, _)| t == thread);
            let reviewing = todo.review_requested_at.is_some()
                || !matches!(todo.status.as_str(), "open" | "in_progress")
                || todo.review_sendback_pending
                || rt
                    .queue_state(thread)
                    .1
                    .iter()
                    .any(|k| k.starts_with(crate::commander::SEND_KEY_PREFIX));
            let ended_after_arming = w.updated as i64 >= armed.timestamp_millis();
            if ended_after_arming && !in_flight && !reviewing && rb.delivered_for.is_none() {
                let brief = rt.session_brief(thread).ok_or("thread vanished")?;
                crate::commander::wake(rt, store, chief, &brief)?;
                log(json!({"event":"commander.report_back.recovered_missed_completion","todo":todo.id,"thread":thread,"status":brief.status,"chief":chief.id}));
                action = "recovered_missed_completion";
                recovered = true;
            } else {
                action = "completion_in_flight";
            }
        }
        Observed::Running if rb.checks_done == 0 && minutes < REPORT_CHECK_DELAYS_MIN[0] => {
            // Checked early (a stop that was resumed): still running is normal, so put the first check back.
            store.todo_update_with(&todo.id, |t| {
                if let Some(rb) = t.report_back.as_mut() {
                    rb.next_check_at = Some(stamp(armed + Duration::minutes(REPORT_CHECK_DELAYS_MIN[0])));
                }
                ((), None)
            })?;
            log(json!({"event":"commander.report_back.overdue_check","todo":todo.id,"thread":thread,"state":"Running","checks_done":rb.checks_done,"action":"early_check_still_running"}));
            return Ok(());
        }
        Observed::Running => {
            // Still running is not news: no wake, no chat line. Only the log shows the check happened.
            action = "running_silent";
            log(json!({"event":"commander.report_back.running_silent","todo":todo.id,"thread":thread,"minutes":minutes}));
            if rb.last_notice.is_some() {
                // It is running again: a later stop is a new blocker.
                store.todo_update_with(&todo.id, |t| {
                    if let Some(rb) = t.report_back.as_mut() {
                        rb.last_notice = None;
                    }
                    ((), None)
                })?;
            }
        }
        Observed::Blocker(s) if s == "waiting" => {
            // The thread waits for the user's approval or answer: the attention notice owns that, not a report check.
            action = "waiting_attention_path";
        }
        Observed::Blocker(s) if s == "interrupted" => {
            // App/host restarts interrupt threads and the resume mechanism recovers them: routine, not a blocker.
            action = "interrupted_silent";
        }
        Observed::Blocker(_) | Observed::Missing => {
            let state = match &observed {
                Observed::Blocker(s) => s.clone(),
                _ => "missing".to_owned(),
            };
            let at = w.as_ref().map_or(0, |w| w.updated);
            // Once per to-do per state.
            if rb.last_notice.as_deref() == Some(state.as_str()) {
                action = "blocker_already_noticed";
            } else if notice(
                &state,
                at,
                blocker_notice(&title, thread, &state, w.as_ref().and_then(|w| w.stop_cause.as_deref())),
            )? {
                action = "blocker_notice";
                store.todo_update_with(&todo.id, |t| {
                    if let Some(rb) = t.report_back.as_mut() {
                        rb.last_notice = Some(state.clone());
                    }
                    ((), None)
                })?;
                // The blocker is reported: do not keep watching a thread that will not finish by itself.
                rt.commander_watch_release_for(&[thread.to_owned()], Some(&chief.id));
            } else {
                deferred = true;
            }
        }
    }
    if deferred {
        // The chat is busy or paused: try again on the next tick, without using up a check.
        log(json!({"event":"commander.report_back.overdue_check","todo":todo.id,"thread":thread,"state":format!("{observed:?}"),"checks_done":rb.checks_done,"action":"deferred_chat_busy"}));
        return Ok(());
    }
    let mut last = false;
    store.todo_update_with(&todo.id, |t| {
        if let Some(rb) = t.report_back.as_mut() {
            last = advance_check(rb, now);
        }
        ((), None)
    })?;
    log(json!({"event":"commander.report_back.overdue_check","todo":todo.id,"thread":thread,"state":format!("{observed:?}"),"checks_done":rb.checks_done + 1,"action":action,"minutes":minutes}));
    if last && !recovered {
        // The checks ran out: the to-do is marked so the waiting/to-do UI shows it overdue. Nothing is posted to the chat.
        store.todo_save(
            &json!({"id":todo.id,"status":"needs_review","review_requested_at":null,"note":format!("report-back overdue: no result after {minutes} minutes")}),
            "commander",
        )?;
        log(json!({"event":"commander.report_back.expired_silent","todo":todo.id,"thread":thread,"minutes":minutes}));
    }
    Ok(())
}

// ---------------------------------------------------------------- freddai_report_back

/// `freddai_report_back { thread|todo, mode?, delivered? }`: set, change or cancel the obligation of a to-do, or mark
/// it delivered when the chief already gave the user the result in chat. Never gated; nothing leaves Freddai.
pub(crate) fn tool(
    rt: &Runtime,
    store: &Store,
    chief: &Project,
    args: &Value,
    context: &crate::mcp::Context,
) -> Result<Value, String> {
    let arg = |k: &str| {
        args[k]
            .as_str()
            .map(str::trim)
            .filter(|v| !v.is_empty())
    };
    let requested = parse_requested(arg("mode"))?;
    let delivered = args["delivered"].as_bool() == Some(true);
    if requested.is_none() && !delivered {
        return Err("Supply mode (result, status or none) or delivered:true".into());
    }
    let mut note: Option<String> = None;
    let todo = match (arg("todo"), arg("thread")) {
        (Some(id), _) => store
            .todos()?
            .into_iter()
            .find(|t| t.id == id)
            .ok_or("To-do not found")?,
        (None, Some(thread)) => match store.todo_for_thread(thread)? {
            Some(t) => t,
            None => {
                if delivered || requested == Some(Requested::Off) {
                    return Err("No to-do for that thread, so there is no report-back to change".into());
                }
                // "I'll let you know when X finishes": cover threads the chief did not message itself.
                let target = crate::commander::send_target(rt, thread)?;
                let working = rt.session_brief(thread).is_some_and(|b| {
                    matches!(b.status.as_str(), "starting" | "running" | "waiting")
                });
                let trigger = crate::commander::trigger_for(rt, context.thread.as_deref());
                let created = store.todo_ensure_for_thread(
                    thread,
                    &json!({"title":clip(&target.title, 100),"project":target.project,"owner":"thread","status":if working {"in_progress"} else {"needs_review"}}),
                    trigger.as_ref(),
                    false,
                    "commander",
                )?;
                if working {
                    let key = format!("report-back-{}", created.id);
                    rt.commander_watch_mark(thread, &key, &chief.id)?;
                } else {
                    note = Some("That thread is not running; read it with freddai_read_thread and tell the user directly.".into());
                }
                created
            }
        },
        (None, None) => return Err("Supply thread or todo".into()),
    };
    let now = Utc::now();
    if delivered {
        let key = todo
            .thread
            .as_deref()
            .and_then(|t| {
                crate::commander_autonomy::pending_completions(store)
                    .into_iter()
                    .find(|c| c.id == t && !c.is_attention())
                    .map(|c| format!("{}:{}", c.id, c.at))
            })
            .unwrap_or_else(|| format!("marked:{}", stamp(now)));
        let (saved, changed) = store.todo_update_with(&todo.id, |t| {
            let changed = t
                .report_back
                .as_mut()
                .is_some_and(|rb| mark_delivered(rb, &key, "marked", now));
            (changed, changed.then(|| "report-back delivered (marked)".to_owned()))
        })?;
        if saved.report_back.is_none() {
            return Err("That to-do has no report-back obligation to mark".into());
        }
        if changed {
            if let Some(thread) = saved.thread.as_deref() {
                rt.strip_owed_from_queued_wakes(thread);
            }
            log(json!({"event":"commander.report_back.delivered","todo":saved.id,"thread":saved.thread,"chat":context.thread,"via":"marked","key":key,"mode":saved.report_back.as_ref().map(|r| r.mode.clone())}));
        }
        return Ok(
            json!({"ok":true,"todo":saved.id,"thread":saved.thread,"report_back":saved.report_back,"changed":changed}),
        );
    }
    arm_for_todo(
        store,
        &todo.id,
        requested.map(|r| match r {
            Requested::Result => MODE_RESULT,
            Requested::Status => MODE_STATUS,
            Requested::Off => "none",
        }),
        false,
        context.thread.as_deref(),
        "freddai_report_back",
    )?;
    let saved = store
        .todos()?
        .into_iter()
        .find(|t| t.id == todo.id)
        .ok_or("To-do not found")?;
    let mut out = json!({"ok":true,"todo":saved.id,"thread":saved.thread,"report_back":saved.report_back});
    if let Some(note) = note {
        out["note"] = json!(note);
    }
    Ok(out)
}

// ---------------------------------------------------------------- tests (pure transitions)

#[cfg(test)]
mod tests {
    use super::*;
    fn t0() -> DateTime<Utc> {
        DateTime::parse_from_rfc3339("2026-06-15T10:00:00Z")
            .unwrap()
            .with_timezone(&Utc)
    }
    fn armed(mode: &str) -> ReportBack {
        let mut slot = None;
        apply_decision(&mut slot, ArmDecision::Arm(mode_static(mode)), Some("chat"), "k1", t0());
        slot.unwrap()
    }
    fn mode_static(m: &str) -> &'static str {
        if m == MODE_STATUS {
            MODE_STATUS
        } else {
            MODE_RESULT
        }
    }
    #[test]
    fn report_back_requested_values_parse_and_reject_garbage() {
        assert_eq!(parse_requested(None).unwrap(), None);
        assert_eq!(parse_requested(Some("result")).unwrap(), Some(Requested::Result));
        assert_eq!(parse_requested(Some("status")).unwrap(), Some(Requested::Status));
        assert_eq!(parse_requested(Some("none")).unwrap(), Some(Requested::Off));
        assert!(parse_requested(Some("loud")).unwrap_err().contains("report_back"));
    }
    #[test]
    fn report_back_decisions_default_by_who_triggered_the_turn() {
        // Owner turn, nothing said: result. Wake turn, nothing said: nothing (or preserve an owed cycle).
        assert_eq!(arm_decision(None, None, true), ArmDecision::Arm(MODE_RESULT));
        assert_eq!(arm_decision(None, None, false), ArmDecision::Skip);
        let owed = armed(MODE_RESULT);
        assert_eq!(arm_decision(Some(&owed), None, false), ArmDecision::Preserve);
        // A new user-triggered send re-arms a fresh cycle, latest value wins.
        assert_eq!(
            arm_decision(Some(&owed), Some(Requested::Status), true),
            ArmDecision::Arm(MODE_STATUS)
        );
        // Explicit values: none cancels what exists; status/result outside an owner turn only changes an owed mode.
        assert_eq!(arm_decision(Some(&owed), Some(Requested::Off), true), ArmDecision::Cancel);
        assert_eq!(arm_decision(None, Some(Requested::Off), true), ArmDecision::Skip);
        assert_eq!(
            arm_decision(Some(&owed), Some(Requested::Status), false),
            ArmDecision::ChangeMode(MODE_STATUS)
        );
        assert_eq!(
            arm_decision(None, Some(Requested::Status), false),
            ArmDecision::Arm(MODE_STATUS)
        );
    }
    #[test]
    fn report_back_preserve_only_moves_the_next_check() {
        let mut slot = Some(armed(MODE_RESULT));
        let before = slot.clone().unwrap();
        let later = t0() + Duration::minutes(7);
        assert_eq!(apply_decision(&mut slot, ArmDecision::Preserve, Some("other"), "k2", later), Some("preserved"));
        let after = slot.unwrap();
        assert_eq!(
            ReportBack { next_check_at: None, ..after.clone() },
            ReportBack { next_check_at: None, ..before }
        );
        assert_eq!(after.next_check_at.as_deref(), Some(stamp(later + Duration::minutes(10)).as_str()));
    }
    #[test]
    fn report_back_delivery_is_once_per_completion_key() {
        let mut rb = armed(MODE_RESULT);
        assert!(mark_delivered(&mut rb, "t:1", "chief", t0()));
        assert_eq!(
            (rb.state.as_str(), rb.delivered_via.as_deref(), rb.delivered_for.as_deref()),
            (STATE_DELIVERED, Some("chief"), Some("t:1"))
        );
        assert!(!mark_delivered(&mut rb, "t:1", "host_fallback", t0()), "same key twice");
        assert!(!mark_delivered(&mut rb, "t:2", "host_fallback", t0()), "no longer owed");
        assert_eq!(rb.delivered_via.as_deref(), Some("chief"));
        let mut cancelled = armed(MODE_RESULT);
        apply_decision(&mut Some(cancelled.clone()), ArmDecision::Cancel, None, "", t0());
        cancelled.state = STATE_CANCELLED.into();
        assert!(!mark_delivered(&mut cancelled, "t:3", "marked", t0()));
    }
    #[test]
    fn report_back_checks_are_bounded_at_ten_twenty_forty_minutes() {
        let mut rb = armed(MODE_RESULT);
        assert!(!check_due(&rb, t0() + Duration::minutes(9)));
        assert!(check_due(&rb, t0() + Duration::minutes(10)));
        let mut now = t0() + Duration::minutes(10);
        assert!(!advance_check(&mut rb, now));
        assert_eq!(rb.next_check_at.as_deref(), Some(stamp(now + Duration::minutes(20)).as_str()));
        now += Duration::minutes(20);
        assert!(!advance_check(&mut rb, now));
        assert_eq!(rb.next_check_at.as_deref(), Some(stamp(now + Duration::minutes(40)).as_str()));
        now += Duration::minutes(40);
        assert!(advance_check(&mut rb, now), "third check is the last");
        assert_eq!((rb.checks_done, rb.next_check_at.clone()), (REPORT_MAX_CHECKS, None));
        assert!(!check_due(&rb, now + Duration::days(1)), "never loops forever");
    }
    #[test]
    fn report_back_loads_from_old_json_and_omits_empty_fields() {
        let rb: ReportBack = serde_json::from_value(json!({"mode":"status","state":"owed"})).unwrap();
        assert_eq!((rb.mode.as_str(), rb.checks_done, rb.chat.clone()), ("status", 0, None));
        let wire = serde_json::to_value(&rb).unwrap();
        assert!(wire.get("delivered_at").is_none() && wire.get("chat").is_none());
        let todo: Todo = serde_json::from_value(json!({"id":"t","title":"x"})).unwrap();
        assert!(todo.report_back.is_none() && serde_json::to_value(&todo).unwrap().get("report_back").is_none());
    }
    #[test]
    fn card_fallback_uses_result_proof_images_and_decide() {
        let d = crate::workspace_store::AssistantDigest {
            status: Some("DECISION NEEDED".into()),
            tldr: Some("Both layouts are built.".into()),
            decide: Some("Ship compact or two-row?".into()),
            you_check: Some("ignored when decide is set".into()),
            proof: Some("Checked on phone".into()),
        };
        let last = "Long body\n![shot](/tmp/a.png)\ntext with ![inline](x) in it\n  ![two](/tmp/b.png)  \n";
        let t = card_fallback_text("th1", Some(&d), last).unwrap();
        assert_eq!(
            t,
            "Both layouts are built.\n\n**PROOF:** Checked on phone\n![shot](/tmp/a.png)\n![two](/tmp/b.png)\n\n**DECIDE:** Ship compact or two-row?\n\nfreddai://thread/th1"
        );
        let c = crate::workspace_store::AssistantDigest {
            tldr: Some("Done.".into()),
            you_check: Some("Open the app.".into()),
            ..Default::default()
        };
        assert_eq!(
            card_fallback_text("th1", Some(&c), "").unwrap(),
            "Done.\n\n**YOU CHECK:** Open the app.\n\nfreddai://thread/th1"
        );
        let no_result = crate::workspace_store::AssistantDigest { status: Some("DONE".into()), ..Default::default() };
        assert_eq!(card_fallback_text("th1", Some(&no_result), "x"), None);
        assert_eq!(card_fallback_text("th1", None, "x"), None);
    }
    #[test]
    fn report_back_status_text_never_carries_worker_content() {
        let finished = Fallback::Finished { failed: false, body: "SECRET-CONTENT".into() };
        let status = fallback_text(MODE_STATUS, "Draft", "th1", &finished);
        assert!(!status.contains("SECRET-CONTENT") && status.contains("is ready in its thread") && status.contains("freddai://thread/th1"), "{status}");
        let failed = Fallback::Finished { failed: true, body: "SECRET-ERROR".into() };
        assert!(!fallback_text(MODE_STATUS, "Draft", "th1", &failed).contains("SECRET-ERROR"));
        let result = fallback_text(MODE_RESULT, "Draft", "th1", &finished);
        assert!(result.starts_with("Draft finished.") && result.contains("SECRET-CONTENT"), "{result}");
        assert!(fallback_text(MODE_RESULT, "Draft", "th1", &failed).starts_with("Draft failed."));
        let long = Fallback::Finished { failed: false, body: "w".repeat(5000) };
        assert!(fallback_text(MODE_RESULT, "Draft", "th1", &long).chars().count() < FALLBACK_TEXT_CHARS + 200);
        let blocked = fallback_text(MODE_RESULT, "Draft", "th1", &Fallback::Blocked { state: "interrupted".into() });
        assert!(blocked.starts_with("Draft is interrupted; no result yet."), "{blocked}");
    }
    #[test]
    fn report_back_user_closing_the_todo_cancels_the_promise() {
        let mut before: Todo = serde_json::from_value(json!({"id":"t","title":"x","status":"in_progress"})).unwrap();
        before.report_back = Some(armed(MODE_RESULT));
        let mut after = before.clone();
        after.status = "done".into();
        cancel_for_closed_todo(&before, &mut after, "now");
        assert_eq!(after.report_back.unwrap().state, STATE_CANCELLED);
    }
    fn todo_with(user_question: Option<&str>, pending: bool) -> Todo {
        let mut t: Todo = serde_json::from_value(json!({"id":"t","title":"x"})).unwrap();
        t.user_question = user_question.map(str::to_owned);
        t.review_sendback_pending = pending;
        t
    }
    fn worker_with(status: &str, digest: Option<&str>) -> Worker {
        Worker {
            title: "T".into(),
            status: status.into(),
            updated: 1,
            live: true,
            stop_cause: None,
            error: None,
            digest: digest.map(|d| crate::workspace_store::AssistantDigest { status: Some(d.into()), ..Default::default() }),
            last_text: String::new(),
        }
    }
    #[test]
    fn fallback_posts_only_card_worthy_outcomes() {
        let plain = todo_with(None, false);
        for status in ["DECISION NEEDED", "NEEDS YOUR CHECK", "blocked"] {
            assert!(card_worthy(Some(&worker_with("done", Some(status))), &plain), "{status}");
        }
        for status in ["DONE", "RESEARCH ONLY"] {
            assert!(!card_worthy(Some(&worker_with("done", Some(status))), &plain), "{status}");
        }
        assert!(!card_worthy(Some(&worker_with("done", None)), &plain), "no card");
        assert!(!card_worthy(None, &plain));
        // Failed counts unless a send-back is pending.
        assert!(card_worthy(Some(&worker_with("failed", Some("DONE"))), &plain));
        assert!(!card_worthy(Some(&worker_with("failed", None)), &todo_with(None, true)));
        // A review that handed the user a question is a genuine decision.
        assert!(card_worthy(Some(&worker_with("done", Some("DONE"))), &todo_with(Some("Ship it?"), false)));
    }
    #[test]
    fn review_meta_is_optional_on_the_wire() {
        let old: ReportBackMeta = serde_json::from_value(json!({"kind":"report_back","thread":"t","todo":"d","mode":"result","state":"done"})).unwrap();
        assert_eq!(old.review, None);
        assert!(serde_json::to_value(&old).unwrap().get("review").is_none());
        let meta = ReportBackMeta { review: Some(ReviewMeta { outcome: "accepted".into(), outcome_line: Some("Done.".into()), user_question: None }), ..old };
        assert_eq!(serde_json::to_value(&meta).unwrap()["review"], json!({"outcome":"accepted","outcome_line":"Done."}));
    }
    /// The transcript hides a user-role message whose first line is `<Label> (… not a user message)` with a label of
    /// letters and spaces (packages/app/src/conversation/systemNotice.ts HEADER); a hyphen in the label would show it.
    #[test]
    fn report_back_check_notices_have_a_first_line_the_transcript_hides() {
        for text in [
            blocker_notice("Draft (v2)", "t1", "stopped", Some("host_upgrade")),
            blocker_notice("Draft", "t1", "missing", None),
        ] {
            let first = text.lines().next().unwrap();
            let (label, rest) = first.split_once(" (").expect(first);
            assert!(label.len() <= 31 && label.chars().all(|c| c.is_ascii_alphabetic() || c == ' ') && label.starts_with(|c: char| c.is_ascii_uppercase()), "{first}");
            assert!(rest.starts_with("host notice, not a user message): "), "{first}");
        }
    }
}
