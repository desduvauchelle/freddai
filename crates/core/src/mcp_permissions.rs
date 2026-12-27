//! Master Chief's permission tools: read a thread's permission level (`freddai_get_permissions`) and, at the owner's
//! direction, change it (`freddai_set_permission_mode`). Module-owned: specs, authorization and the change itself live here.
//! The rules that refuse a change are the runtime's own (`runtime::check_permission_mode`), never copied.
use crate::mcp::Context;
use crate::runtime::{
    check_permission_mode, effective_permission_mode, Database, PermissionConstraint,
    PermissionMode, Runtime, Session,
};
use serde_json::{json, Value};

pub const GET: &str = "freddai_get_permissions";
pub const SET: &str = "freddai_set_permission_mode";
pub const TOOL_NAMES: [&str; 2] = [GET, SET];

pub fn tool_specs() -> Vec<Value> {
    use crate::mcp::tool;
    let text = json!({"type":"string","minLength":1});
    vec![
        tool(GET, "Read the permission level of a thread: stored and effective mode (Ask or Full Access), whether Full Access is supported for that thread and, when it is not, the rule that stops it, whether a prompt is waiting, and how a change would apply (live for a running Claude thread, next turn otherwise). Omit thread to read your own Master Chief thread. Read only: it never changes anything and never answers a waiting prompt.", json!({"thread":text}), &[], true),
        tool(SET, "Change one thread's permission level between Ask and Full Access (bypass). Only when the user asked for exactly this change in the current conversation: pass user_requested:true then. Without it the call is held as an approval card the user answers. Omit thread to change your own Master Chief thread. The change applies to that thread only. It never answers a prompt that is already waiting (the user still answers it); prompts raised after the change follow the new level. It is refused, with the reason, for a restricted thread, a Scout skill or chat, an agent without Full Access, and Master Chief on a provider that never runs with full access. Read the result: applied says whether it took effect live or from the next turn.", json!({"thread":text,"mode":{"type":"string","enum":["ask","bypass"],"description":"ask: the agent asks before it acts. bypass: Full Access."},"user_requested":{"type":"boolean","description":"True only when the user explicitly asked for this permission change in the current conversation; never for your own suggestions."}}), &["mode"], false),
    ]
}

pub fn mode_str(mode: PermissionMode) -> &'static str {
    match mode {
        PermissionMode::Ask => "ask",
        PermissionMode::Bypass => "bypass",
    }
}
/// The wording cards and notices use for a mode.
pub fn mode_label(mode: PermissionMode) -> &'static str {
    match mode {
        PermissionMode::Ask => "Ask",
        PermissionMode::Bypass => "Full Access",
    }
}
pub fn parse_mode(value: &Value) -> Result<PermissionMode, String> {
    match value.as_str() {
        Some("ask") => Ok(PermissionMode::Ask),
        Some("bypass") => Ok(PermissionMode::Bypass),
        _ => Err("`mode` must be \"ask\" or \"bypass\"".into()),
    }
}

/// The owner's own message authorizes an agent action: the call says `user_requested` AND the latest user message of the
/// calling thread (in the calling project) came from the owner, not from a wake, a schedule or another agent.
/// A message that arrived over WhatsApp never authorizes (a held card in Freddai does): the host stores it with the
/// request id as its message id, always prefixed `whatsapp-` (`LaunchOptions::whatsapp_message` is not settable from
/// outside the host), while every other owner message gets a generated id.
/// The caller still has to be a chief. One check shared by `freddai_start_task` and `freddai_set_permission_mode`.
pub(crate) fn owner_message_authorizes(
    rt: &Runtime,
    db: &Database,
    context: &Context,
    args: &Value,
) -> bool {
    if args["user_requested"].as_bool() != Some(true) {
        return false;
    }
    let Some(latest) = context
        .thread
        .as_ref()
        .and_then(|id| db.sessions.iter().find(|s| &s.id == id))
        .filter(|s| Some(s.project.as_str()) == context.project.as_deref())
        .and_then(|s| s.messages.iter().rev().find(|m| m.role == "user"))
    else {
        return false;
    };
    if latest.origin.as_deref() != Some(crate::runtime::ORIGIN_USER) {
        return false;
    }
    if latest.id.starts_with(WHATSAPP_MESSAGE_PREFIX) {
        crate::runtime::preferences_log(
            &rt.root_dir(),
            &format!(
                "ev=permission.owner_check_refused reason=whatsapp_origin_needs_card thread={}",
                context.thread.as_deref().unwrap_or("-")
            ),
        );
        return false;
    }
    true
}
/// Id prefix of a user message that arrived over WhatsApp (see `whatsapp::turn`).
const WHATSAPP_MESSAGE_PREFIX: &str = "whatsapp-";

/// `{mode, full_access_supported, constraint, full_access_held}` for list and read output. `mode` is what the thread actually runs in;
/// `full_access_held` (only when true) says the owner chose Full access and it returns when the thread's agent allows it.
pub(crate) fn permission_info(db: &Database, s: &Session) -> Value {
    let bypass = check_permission_mode(db, s, PermissionMode::Bypass);
    let mut info = json!({
        "mode": mode_str(effective_permission_mode(s)),
        "full_access_supported": bypass.is_ok(),
        "constraint": bypass.err().and_then(|(c, _)| c).map(PermissionConstraint::as_str),
    });
    if s.full_access_held {
        info["full_access_held"] = json!(true);
    }
    info
}

/// How a mode change reaches the thread: `live` (running Claude), `live_auto_approval_then_next_turn` (running
/// Codex/ACP: the host approves for the rest of the turn, the agent's own sandbox follows at its next turn), else `next_turn`.
fn change_applies(provider: &str, running: bool) -> &'static str {
    match (running, crate::runtime::is_claude_provider(provider)) {
        (true, true) => "live",
        (true, false) => "live_auto_approval_then_next_turn",
        (false, _) => "next_turn",
    }
}
fn applies_note(applies: &str) -> Option<&'static str> {
    match applies {
        "live_auto_approval_then_next_turn" => Some("This agent applies its own access setting at its next turn. Until then Freddai answers approvals itself for the current turn when the level is Full Access."),
        "next_turn" => Some("No turn is running on this thread, so the new level starts with its next turn."),
        _ => None,
    }
}
/// A running Codex or ACP turn launched in Full Access keeps its sandbox and approval policy until it ends, so a switch to
/// Ask changes the next turn only.
fn running_turn_keeps_full_access(
    rt: &Runtime,
    thread: &str,
    provider: &str,
    stored: PermissionMode,
) -> bool {
    stored == PermissionMode::Ask
        && !crate::runtime::is_claude_provider(provider)
        && rt.running_turn_mode(thread) == Some(PermissionMode::Bypass)
}
const KEEPS_FULL_ACCESS_NOTE: &str =
    "The turn that is running keeps Full Access until it ends; Ask applies from the next turn.";
fn pending_kind(frame: &Value) -> &'static str {
    let tool = frame["request"]["tool_name"].as_str();
    if tool == Some("AskUserQuestion") || frame["method"] == "item/tool/requestUserInput" {
        "question"
    } else if tool == Some("ExitPlanMode") {
        "plan_review"
    } else {
        "approval"
    }
}
fn target_session<'a>(db: &'a Database, thread: &str) -> Result<&'a Session, String> {
    let s = db
        .sessions
        .iter()
        .find(|s| s.id == thread && !s.private)
        .ok_or("Thread not found; use freddai_list_threads to find its ID")?;
    if s.deleted_at.is_some() {
        return Err("Thread not found; it was deleted".into());
    }
    Ok(s)
}
fn thread_arg(args: &Value, context: &Context) -> Result<String, String> {
    args["thread"]
        .as_str()
        .or(context.thread.as_deref())
        .map(str::to_owned)
        .ok_or_else(|| "Supply thread; use freddai_list_threads to find its ID".into())
}
fn require_master_chief(rt: &Runtime, context: &Context) -> Result<(), String> {
    match crate::commander::chief_of_context(rt, context) {
        Some(chief) if !chief.is_manager() => Ok(()),
        _ => Err("Unknown Freddai tool".into()),
    }
}

/// `freddai_get_permissions`.
pub(crate) fn get(rt: &Runtime, args: &Value, context: &Context) -> Result<Value, String> {
    require_master_chief(rt, context)?;
    let thread = thread_arg(args, context)?;
    let db = rt.snapshot();
    let s = target_session(&db, &thread)?;
    let stored = s.options.permission_mode.unwrap_or_default();
    let effective = effective_permission_mode(s);
    let provider = db
        .accounts
        .iter()
        .find(|a| a.id == s.account)
        .map(|a| a.provider.clone())
        .unwrap_or_default();
    let bypass = check_permission_mode(&db, s, PermissionMode::Bypass);
    let restricted = check_permission_mode(&db, s, PermissionMode::Ask).err();
    // A restricted thread cannot change in either direction; otherwise the Full Access rule is the constraint.
    let constraint = restricted
        .clone()
        .or_else(|| bypass.clone().err())
        .map(|(c, reason)| (c.map(PermissionConstraint::as_str), reason));
    let running = rt.is_mid_turn(&thread);
    let keeps = running_turn_keeps_full_access(rt, &thread, &provider, effective);
    let applies = if keeps {
        "next_turn"
    } else {
        change_applies(&provider, running)
    };
    let effective = if keeps {
        PermissionMode::Bypass
    } else {
        effective
    };
    let mut out = json!({
        "ok": true,
        "thread": thread,
        "is_self": context.thread.as_deref() == Some(thread.as_str()),
        "provider": provider,
        "status": s.status,
        "stored_mode": mode_str(stored),
        "effective_mode": mode_str(effective),
        "full_access_supported": bypass.is_ok(),
        "constraint": constraint.as_ref().and_then(|(c, _)| *c),
        "constraint_reason": constraint.as_ref().map(|(_, r)| r.clone()),
        "full_access_held": s.full_access_held,
        "pending_prompt": s.pending.is_some(),
        "pending_kind": s.pending.as_ref().map(pending_kind),
        "change_applies": applies,
        "restart_required": false,
        "scope": "thread",
    });
    if keeps {
        out["note"] = json!(KEEPS_FULL_ACCESS_NOTE);
    } else if let Some(note) = applies_note(applies) {
        out["note"] = json!(note);
    }
    Ok(out)
}

/// `freddai_set_permission_mode`. `approved` is true when the owner approved the held call on its card.
pub(crate) fn set(
    rt: &Runtime,
    args: &Value,
    context: &Context,
    approved: bool,
) -> Result<Value, String> {
    require_master_chief(rt, context)?;
    let root = rt.root_dir();
    let caller = context.thread.as_deref().unwrap_or("-");
    let target_label = args["thread"].as_str().unwrap_or(caller).to_owned();
    let requested = args["mode"].as_str().unwrap_or("-").to_owned();
    let refuse = |reason: String| -> Result<Value, String> {
        crate::runtime::preferences_log(&root, &format!("ev=permission.mcp_change_refused caller={caller} target={target_label} requested={requested} reason={reason:?}"));
        Err(reason)
    };
    let mode = match parse_mode(&args["mode"]) {
        Ok(mode) => mode,
        Err(reason) => return refuse(reason),
    };
    let thread = match thread_arg(args, context) {
        Ok(thread) => thread,
        Err(reason) => return refuse(reason),
    };
    let db = rt.snapshot();
    // The host decides, in both directions: the owner's message or an approved card, never the agent's say-so alone.
    let authorized_by = if approved {
        "approved_proposal"
    } else if owner_message_authorizes(rt, &db, context, args) {
        "owner_message"
    } else {
        return refuse("Changing a thread's permission level needs the owner: ask again with user_requested:true when the user asked for it in this conversation, otherwise it is held for their approval.".into());
    };
    let s = match target_session(&db, &thread) {
        Ok(s) => s,
        Err(reason) => return refuse(reason),
    };
    if s.archived || s.status == "archived" {
        return refuse("Thread is archived; its permission level cannot be changed.".into());
    }
    let stored = s.options.permission_mode.unwrap_or_default();
    let provider = match check_permission_mode(&db, s, mode) {
        Ok(provider) => provider,
        Err((_, reason)) => return refuse(reason),
    };
    let is_self = context.thread.as_deref() == Some(thread.as_str());
    let had_pending = s.pending.is_some();
    let running = rt.is_mid_turn(&thread);
    let keeps = running_turn_keeps_full_access(rt, &thread, &provider, mode);
    let applies = change_applies(&provider, running);
    let mut out = json!({
        "ok": true,
        "thread": thread,
        "is_self": is_self,
        "previous_mode": mode_str(stored),
        "restart_required": false,
        "scope": "thread",
        "authorized_by": authorized_by,
    });
    if stored == mode {
        // The owner asked for Ask on a thread whose Full access was only held: the held choice ends here.
        let released = mode == PermissionMode::Ask
            && s.full_access_held
            && rt.release_full_access_hold(&thread).unwrap_or(false);
        out["released_held_full_access"] = json!(released);
        out["changed"] = json!(false);
        out["stored_mode"] = json!(mode_str(stored));
        out["effective_mode"] = json!(mode_str(effective_permission_mode(s)));
        out["applied"] = json!(applies);
        out["pending_prompt_left_for_owner"] = json!(had_pending);
        out["note"] = json!(format!(
            "The thread was already on {}; nothing changed.{}",
            mode_label(mode),
            if had_pending {
                " A prompt is waiting for the owner."
            } else {
                ""
            }
        ));
        crate::runtime::preferences_log(&root, &format!("ev=permission.mcp_change caller={caller} target={thread} from={:?} to={mode:?} authorized_by={authorized_by} applied=unchanged answer_pending=false", stored));
        return Ok(out);
    }
    let notice = match authorized_by {
        "approved_proposal" => format!(
            "Permission level changed to {} by Master Chief, approved by you.",
            mode_label(mode)
        ),
        _ => format!(
            "Permission level changed to {} by Master Chief at your request.",
            mode_label(mode)
        ),
    };
    let change = match rt.change_permission_mode(&thread, mode, false, Some(notice)) {
        Ok(change) => change,
        Err(reason) => return refuse(reason),
    };
    let applied = match change.running {
        Some(true) if !keeps => applies,
        _ => "next_turn",
    };
    let after = rt.snapshot();
    let effective = after
        .sessions
        .iter()
        .find(|s| s.id == thread)
        .map(effective_permission_mode)
        .unwrap_or(mode);
    // Never report a mode as set when the thread does not run in it.
    if effective != mode {
        return refuse(format!(
            "The thread stored {} but runs in {}.",
            mode_label(mode),
            mode_label(effective)
        ));
    }
    let mut notes: Vec<String> = Vec::new();
    if keeps {
        notes.push(KEEPS_FULL_ACCESS_NOTE.into());
    } else if let Some(note) = applies_note(applied) {
        notes.push(note.into());
    }
    if change.running == Some(false) {
        notes.push(
            "The running turn could not be told; the new level starts with the next turn.".into(),
        );
    }
    if change.had_pending {
        notes.push("A prompt that was already waiting was left for the owner to answer.".into());
    }
    out["changed"] = json!(true);
    out["stored_mode"] = json!(mode_str(mode));
    // What the running turn actually does: a Codex or ACP turn lowered mid-turn is still in Full Access until it ends.
    out["effective_mode"] = json!(mode_str(if keeps {
        PermissionMode::Bypass
    } else {
        effective
    }));
    out["applied"] = json!(applied);
    out["pending_prompt_left_for_owner"] = json!(change.had_pending);
    if !notes.is_empty() {
        out["note"] = json!(notes.join(" "));
    }
    crate::runtime::preferences_log(&root, &format!("ev=permission.mcp_change caller={caller} target={thread} from={:?} to={mode:?} authorized_by={authorized_by} applied={applied} answer_pending=false", change.from));
    Ok(out)
}

/// Checked before a held card is created, so no dead card is shown: the thread exists, the mode is valid and the thread can take it.
pub(crate) fn preflight(db: &Database, args: &Value) -> Result<(), String> {
    let mode = parse_mode(&args["mode"])?;
    let thread = args["thread"]
        .as_str()
        .ok_or("Supply thread; use freddai_list_threads to find its ID")?;
    let s = target_session(db, thread)?;
    if s.archived || s.status == "archived" {
        return Err("Thread is archived; its permission level cannot be changed.".into());
    }
    check_permission_mode(db, s, mode)
        .map(|_| ())
        .map_err(|(_, reason)| reason)
}

/// Card text for a held change: names the thread, from and to, and says when the target is Master Chief itself.
pub(crate) fn summarize(db: &Database, args: &Value, caller_thread: Option<&str>) -> String {
    let thread = args["thread"].as_str().unwrap_or("");
    let session = db.sessions.iter().find(|s| s.id == thread);
    let title = session
        .map(|s| crate::commander::clip(&s.title, 80))
        .unwrap_or_else(|| "a thread".into());
    let from = session
        .map(|s| mode_label(s.options.permission_mode.unwrap_or_default()))
        .unwrap_or("its current level");
    let to = parse_mode(&args["mode"]).map_or("the requested level", mode_label);
    let itself = if caller_thread == Some(thread) {
        " (Master Chief itself)"
    } else {
        ""
    };
    format!("change the permission level of the thread \"{title}\"{itself} from {from} to {to}")
}

/// A repeated `request_id` of `freddai_set_permission_mode`: the recorded result describes an earlier moment, so it is
/// rewritten with the thread's live level and `changed:false`. Nothing is applied again (that needs fresh authorization).
pub(crate) fn replay(rt: &Runtime, args: &Value, mut recorded: Value) -> Value {
    let thread = recorded["thread"]
        .as_str()
        .or(args["thread"].as_str())
        .map(str::to_owned);
    let db = rt.snapshot();
    let Some(s) = thread
        .as_deref()
        .and_then(|t| db.sessions.iter().find(|s| s.id == t))
    else {
        return recorded;
    };
    let stored = s.options.permission_mode.unwrap_or_default();
    let provider = db
        .accounts
        .iter()
        .find(|a| a.id == s.account)
        .map(|a| a.provider.clone())
        .unwrap_or_default();
    let keeps = running_turn_keeps_full_access(rt, &s.id, &provider, stored);
    if let Some(o) = recorded.as_object_mut() {
        o.insert("changed".into(), json!(false));
        o.insert("stored_mode".into(), json!(mode_str(stored)));
        o.insert(
            "effective_mode".into(),
            json!(mode_str(if keeps {
                PermissionMode::Bypass
            } else {
                effective_permission_mode(s)
            })),
        );
        o.insert(
            "pending_prompt_left_for_owner".into(),
            json!(s.pending.is_some()),
        );
        o.insert("note".into(), json!(format!("This request_id already ran, so nothing was applied again. The thread is on {} now.", mode_label(stored))));
    }
    recorded
}
