#[path = "companion_folders.rs"]
mod folders;
#[path = "companion_skill_catalog.rs"]
mod skill_catalog;
// Device-authorized companion. Never forwards arbitrary desktop RPC methods.
use freddai_core::{
    host,
    runtime::{resolve, Database, LaunchOptions},
};
use fs2::FileExt;
use serde_json::{json, Value};
use std::{
    fs,
    io::Read,
    path::{Path, PathBuf},
    sync::{Arc, Mutex},
    time::{Duration, Instant},
};
#[cfg(test)]
use subtle::ConstantTimeEq;
use tiny_http::{Header, Method, Response, Server, SslConfig, StatusCode};

use crate::thread_list_settings::ThreadListSettings;

// Quota reads run outside snapshot delivery and never start a model turn.
fn companion_product_usage(root: &Path, db: &Database) -> Value {
    companion_product_usage_for(root, &db.accounts)
}
fn companion_product_usage_for(root: &Path, accounts: &[freddai_core::runtime::Account]) -> Value {
    type Entry = (Instant, Option<Value>, bool, Option<String>);
    static CACHE: std::sync::OnceLock<Mutex<std::collections::HashMap<PathBuf, Entry>>> =
        std::sync::OnceLock::new();
    let cache = CACHE.get_or_init(|| Mutex::new(std::collections::HashMap::new()));
    let mut cache = cache.lock().unwrap();
    Value::Array(accounts.iter().map(|account| {
        let key = root.join("usage").join(&account.id);
        let entry = cache.entry(key.clone()).or_insert((Instant::now() - Duration::from_secs(121), None, false, None));
        if !entry.2 && entry.0.elapsed() >= Duration::from_secs(120) {
            entry.2 = true;
            let root = root.to_path_buf();
            let id = account.id.clone();
            std::thread::spawn(move || {
                let result = host::call(&root, "account_usage", json!({"account":id}));
                if let Some(entry) = CACHE.get().unwrap().lock().unwrap().get_mut(&key) {
                    match result {
                        // `read_error`: this read failed and the host answered with its last good reading.
                        Ok(value) => { entry.3 = value["read_error"].as_str().map(str::to_owned); entry.1 = Some(value); }
                        Err(error) => entry.3 = Some(error),
                    }
                    entry.0 = Instant::now();
                    entry.2 = false;
                }
            });
        }
        json!({"id":account.id,"name":account.name,"provider":account.provider,"color":account.color,"usage":entry.1,"error":entry.3})
    }).collect())
}

const PORT: u16 = 49744;
const LIMIT: u64 = 128 * 1024;
/// `/v1/composer` carries base64 upload chunks (256 KiB raw => ~350 KiB JSON); every other route stays small.
const COMPOSER_LIMIT: u64 = 512 * 1024;
fn body_limit(route: &str) -> u64 {
    if route == "/v1/composer" || route == "/v1/desktop" {
        COMPOSER_LIMIT
    } else {
        LIMIT
    }
}
/// Max `generated_file` chunk over the companion/relay path: 2 MiB raw => ~2.8 MiB base64 JSON => ~5.6 MiB hex ciphertext, well under the 16 MiB relay cap.
const COMPANION_FILE_CHUNK: u64 = 2 * 1024 * 1024;

// The first provider turn may not have published its session ID yet. Its follow-ups
// can already enter the host FIFO, which waits for the active turn to finish.
fn can_queue_reply(has_provider_session: bool, status: &str) -> bool {
    has_provider_session || matches!(status, "starting" | "running" | "waiting")
}

/// A retry re-sends the failed turn in place: only a failed thread qualifies, it needs no provider session, and it never queues.
fn retry_reply_allowed(status: &str) -> Result<(), &'static str> {
    if status == "failed" {
        Ok(())
    } else {
        Err("Only a failed turn can be retried in place.")
    }
}

fn reply_command(status: &str, steer: bool) -> &'static str {
    match status {
        "starting" | "running" | "waiting" if steer => "steer_message",
        "starting" | "running" | "waiting" => "queue_message",
        _ => "launch",
    }
}

/// A plain reply to a busy thread lets the host pick queue, steer or interrupt (`options.auto_dispatch`); it is on
/// unless the client explicitly sent `auto_dispatch: false`. Only `queue_message` carries it: an explicit steer stays a steer.
fn reply_auto_dispatch(command: &str, requested: Option<bool>) -> bool {
    command == "queue_message" && requested != Some(false)
}

#[cfg(test)]
mod reply_readiness_tests {
    use super::*;
    #[test]
    fn composer_route_allows_upload_chunks_but_others_stay_small() {
        assert_eq!(body_limit("/v1/composer"), 512 * 1024);
        for r in ["/v1/snapshot", "/v1/reply", "/v1/start", "/v1/read", "/v1/dismiss-callbacks"] {
            assert_eq!(body_limit(r), 128 * 1024);
        }
        assert!(body_limit("/v1/composer") > 256 * 1024 / 3 * 4 + 4096);
    }
    #[test]
    fn reply_routes_by_turn_and_modifier() {
        for status in ["done", "failed", "interrupted"] {
            assert_eq!(reply_command(status, false), "launch");
            assert_eq!(reply_command(status, true), "launch");
        }
        for status in ["starting", "running", "waiting"] {
            assert_eq!(reply_command(status, false), "queue_message");
            assert_eq!(reply_command(status, true), "steer_message");
        }
    }
    #[test]
    fn busy_reply_without_steer_asks_the_host_to_auto_dispatch() {
        for status in ["starting", "running", "waiting"] {
            let queue = reply_command(status, false);
            assert!(reply_auto_dispatch(queue, None));
            assert!(reply_auto_dispatch(queue, Some(true)));
            assert!(!reply_auto_dispatch(queue, Some(false)));
            // Steer stays a plain steer, whatever the flag says.
            let steer = reply_command(status, true);
            assert_eq!(steer, "steer_message");
            assert!(!reply_auto_dispatch(steer, None));
            assert!(!reply_auto_dispatch(steer, Some(true)));
        }
        // An idle thread launches; nothing to dispatch.
        assert!(!reply_auto_dispatch(reply_command("done", false), None));
    }
    #[test]
    fn active_first_turn_accepts_queued_followups_before_provider_session_exists() {
        for status in ["starting", "running", "waiting"] {
            assert!(can_queue_reply(false, status));
        }
        for status in ["done", "failed", "interrupted"] {
            assert!(!can_queue_reply(false, status));
        }
        assert!(can_queue_reply(true, "done"));
    }
}

#[cfg(test)]
pub fn project_snapshot(db: &Database) -> Value {
    project_snapshot_selection(db, None, false)
}
/// The assistant account, its provider and the chosen model options: small, and needed on every row so a linked thread's card can name its model.
fn thread_model_fields(
    db: &Database,
    s: &freddai_core::runtime::Session,
) -> (Value, Option<String>, Value) {
    (
        json!(s.account),
        db.accounts
            .iter()
            .find(|a| a.id == s.account)
            .map(|a| a.provider.clone()),
        // `full_access_held`: the owner chose Full access but this agent cannot give it now; the phone shows the choice as on hold.
        json!({"model":s.options.model,"effort":s.options.effort,"speed":s.options.speed,"permission_mode":s.options.permission_mode,"full_access_held":s.full_access_held}),
    )
}
/// The model the host actually dispatched on the latest turn (a level alias resolves to a concrete id); null before any turn.
fn latest_request_model(s: &freddai_core::runtime::Session) -> Option<String> {
    s.executions.last().and_then(|a| a.request_model.clone())
}
/// Scoped clients fetch summaries plus only the open transcript. Legacy clients retain their full snapshot.
#[cfg(test)]
fn project_snapshot_selection(db: &Database, thread: Option<&str>, scoped: bool) -> Value {
    project_snapshot_selection_for(db, thread, scoped, None)
}
fn project_snapshot_selection_for(
    db: &Database,
    thread: Option<&str>,
    scoped: bool,
    viewer: Option<&str>,
) -> Value {
    project_snapshot_open_for(db, &thread.into_iter().collect::<Vec<_>>(), scoped, viewer)
}
/// A private thread is shown only to the companion device that started it. A Mac-owned private thread
/// (`private_owner` None) is never shown to a phone, and a call without a device sees no private thread at all.
fn private_visible(s: &freddai_core::runtime::Session, viewer: Option<&str>) -> bool {
    !s.private || (s.private_owner.is_some() && s.private_owner.as_deref() == viewer)
}
/// Same check on the plain facts: `private`, its owner (`None` = the Mac) and the calling device.
fn private_access(private: bool, owner: Option<&str>, device: Option<&str>) -> Result<(), String> {
    if !private || (owner.is_some() && owner == device) {
        Ok(())
    } else {
        // Same words as a missing thread: a device that does not own it learns nothing about it.
        Err("Thread unavailable".into())
    }
}
/// Same projection with any number of open transcripts (the synced protocol's `openThreads`).
#[cfg(test)]
fn project_snapshot_open(db: &Database, open: &[&str], scoped: bool) -> Value {
    project_snapshot_open_for(db, open, scoped, None)
}
/// `viewer`: the calling device id; private threads of other devices (and of the Mac) are dropped.
fn project_snapshot_open_for(
    db: &Database,
    open: &[&str],
    scoped: bool,
    viewer: Option<&str>,
) -> Value {
    let projects: Vec<_> = db.projects.iter().filter(|p| !p.is_scout_workspace()).map(|p| json!({
        "id":p.id, "name":p.name, "color":p.color,
        "provider":resolve(db,p,None).ok().and_then(|id|db.accounts.iter().find(|a|a.id==id).map(|a|a.provider.clone())),
        "resolvedAssistant":resolve(db,p,None).ok(),
        "assistants":db.accounts.iter().filter(|a| !a.disabled).map(|a|json!({"id":a.id,"name":a.name,"provider":a.provider,"color":a.color})).collect::<Vec<_>>(),
        "canStart":db.accounts.iter().any(|a| !a.disabled) && Path::new(&p.path).is_dir(),
        "kind":p.kind, "manages":p.manages, "objective":p.objective, "manager_avatar":p.manager_avatar, "dashboard_hidden":p.dashboard_hidden, "dashboard_pinned":p.dashboard_pinned, "email_accounts":p.email_accounts
    })).collect();
    let mut threads: Vec<_> = db.sessions.iter().filter(|s| freddai_core::runtime::phone_visible(s) && private_visible(s, viewer)).map(|s| {
        let queue = db.queues.iter().find(|q| q.session == s.id);
        // A thread whose transcript the host did not load must say so, not show an empty conversation.
        let include_history = (!scoped && !transcript_missing(s)) || (scoped && open.contains(&s.id.as_str()));
        let (agent, provider, options) = thread_model_fields(db, s);
        if !include_history {
            // Keep the searchable title index and attention/read badges, not conversation payloads.
            // An empty pending object is a presence marker; messagesLoaded=false prevents acting on it.
            return json!({"id":s.id,"project":s.project,"origin":s.origin,"title":s.title,"status":s.status,"pinned":s.pinned,"scheduled":s.schedule_id.is_some() || s.options.scheduled,"schedule_id":s.schedule_id,"board":s.board,
                "updated":s.updated,"read_at":s.read_at,"dismissed_callbacks":s.dismissed_callbacks,"last_user_message_at":s.last_user_message_at,
                "messages":[],"messagesLoaded":false,"canReply":false,"error":null,
                "agentDisabled":db.accounts.iter().any(|a| a.id == s.account && a.disabled),
                // The host's row summary (short texts and the assistant digest) so the phone can explain a waiting thread without its transcript. Absent on old hosts.
                "summary":s.summary,"agent":agent,"provider":provider,"options":options,"requestModel":latest_request_model(s),
                // A request carried over a host restart keeps its marker so lists still show "needs you".
                "pending":s.pending.as_ref().map(|p| if freddai_core::carried_request::is_carried(Some(p)) { json!({"freddai":{"carried_over":p["freddai"]["carried_over"]}}) } else { json!({}) }),
                "queued":queue.map(|q|q.messages.iter().filter(|m| !m.id.starts_with(freddai_core::commander_autonomy::WAKE_ID_PREFIX)).count()).unwrap_or(0)});
        }
        json!({"id":s.id,"project":s.project,"origin":s.origin,"title":s.title,"status":s.status,"pinned":s.pinned,"scheduled":s.schedule_id.is_some() || s.options.scheduled,"schedule_id":s.schedule_id,"board":s.board,
            "updated":s.updated,"read_at":s.read_at,"dismissed_callbacks":s.dismissed_callbacks,"last_user_message_at":s.last_user_message_at,"messages":if include_history { json!(s.messages) } else { json!([]) },"summary":s.summary,
            "deliveredRequests":s.requests.iter().filter(|id|id.starts_with("phone:")).collect::<Vec<_>>(),
            "tasks":if include_history { json!(s.tasks) } else { json!([]) },"messagesLoaded":include_history,"error":s.error,
            // A carried-over request (process gone) does not block a new message; sending one drops it visibly.
            "agentDisabled":db.accounts.iter().any(|a| a.id == s.account && a.disabled),
            "canReply":(s.pending.is_none() || freddai_core::carried_request::is_carried(s.pending.as_ref())) && (s.provider_id.is_some() || !s.agent_history.is_empty()) && db.accounts.iter().any(|a| a.id==s.account && !a.disabled),
            // canReply without the account check: a thread whose connection was removed can still take a reply that names a replacement agent.
            "canSwitchAgent":(s.pending.is_none() || freddai_core::carried_request::is_carried(s.pending.as_ref())) && (s.provider_id.is_some() || !s.agent_history.is_empty()),
            "agent":agent,"usage":s.usage,"pending":s.pending,"provider":provider,
            "options":options,"requestModel":latest_request_model(s),
            "queue":queue.map(|q|q.messages.iter().map(|m|json!({"id":m.id,"prompt":m.prompt,"attachments":m.options.attachments.len(),"dispatch":m.dispatch})).collect::<Vec<_>>()).unwrap_or_default(),
            "queued":queue.map(|q|q.messages.iter().filter(|m| !m.id.starts_with(freddai_core::commander_autonomy::WAKE_ID_PREFIX)).count()).unwrap_or(0),
            "queuePaused":queue.is_some_and(|q|q.paused && q.messages.iter().any(|m| !m.id.starts_with(freddai_core::commander_autonomy::WAKE_ID_PREFIX))),
            "queuePauseReason":queue.and_then(|q|q.pause_reason.clone()),
            "queueNotice":queue.and_then(|q|q.notice.clone()),
            "queueError":queue.and_then(|q|q.error.clone())})
    }).collect();
    // The phone marks a private thread and its owner so it can show it as private and offer to close it.
    for s in db.sessions.iter().filter(|s| s.private) {
        if let Some(row) = threads.iter_mut().find(|row| row["id"].as_str() == Some(s.id.as_str())) {
            row["private"] = json!(true);
            row["privateOwner"] = json!(s.private_owner);
        }
    }
    json!({"projects":projects,"threads":threads,"schedules":db.schedules,"workspaces":db.preferences.workspaces,"modelConfiguration":db.preferences.model_configuration,"threadTodoCard":db.preferences.thread_todo_card,"taskRouting":db.preferences.task_routing,"accounts":db.accounts.iter().map(|a|json!({"id":a.id,"name":a.name,"provider":a.provider,"disabled":a.disabled})).collect::<Vec<_>>()})
}
/// Cumulative full tool text inlined into one scoped (relay) snapshot; the phone pages the rest on demand.
const OPEN_THREAD_TOOL_TEXT_BUDGET: usize = 4 * 1024 * 1024;
/// A scoped snapshot above this is rebuilt with all tool text elided (the relay rejects 16 MiB).
const SNAPSHOT_OVERSIZE_BYTES: usize = 12 * 1024 * 1024;
/// Tool messages left elided: (message id, byte length, hash). `Message` drops these fields, so they are restored after projection.
type Elided = Vec<(String, u64, Value)>;
/// Elided messages plus how many full-text bytes were inlined (zero means re-fetching with a smaller budget cannot help).
#[derive(Default)]
struct Inlining {
    elided: Elided,
    inlined: usize,
}
/// Restores the open thread's tool text through bounded, hash-checked reads while `budget` holds.
fn inline_open_tool_text(
    root: &Path,
    sessions: &mut [Value],
    thread: Option<&str>,
    budget: usize,
) -> Result<Inlining, String> {
    let mut elided = Vec::new();
    let mut inlined = 0usize;
    for session in sessions {
        if session["id"].as_str() != thread {
            session["messages"] = json!([]);
            continue;
        }
        let id = session["id"].as_str().unwrap_or("").to_owned();
        let Some(messages) = session["messages"].as_array_mut() else {
            continue;
        };
        for message in messages {
            let Some(bytes) = message["toolTextBytes"].as_u64() else {
                continue;
            };
            if inlined.saturating_add(bytes as usize) > budget {
                elided.push((
                    message["id"].as_str().unwrap_or("").to_owned(),
                    bytes,
                    message["toolTextHash"].clone(),
                ));
                continue;
            }
            let mut text = String::new();
            let mut expired = false;
            while (text.len() as u64) < bytes {
                let page = host::call(
                    root,
                    "tool_text",
                    json!({"thread":id,"message":message["id"],"offset":text.len(),"hash":message["toolTextHash"]}),
                )?;
                // Full output deleted by the host's retention purge: keep the preview, say so.
                if page["expired"] == true {
                    expired = true;
                    break;
                }
                let chunk = page["text"].as_str().ok_or("Invalid tool output page")?;
                if chunk.is_empty()
                    || page["offset"].as_u64() != Some(text.len() as u64)
                    || text.len() as u64 + chunk.len() as u64 > bytes
                {
                    return Err("Invalid tool output page".into());
                }
                text.push_str(chunk);
            }
            if expired {
                message["fullAvailable"] = json!(false);
                continue;
            }
            inlined += text.len();
            message["text"] = json!(text);
        }
    }
    Ok(Inlining { elided, inlined })
}
/// Re-attaches the paging fields to messages that stayed elided so the phone fetches them on demand.
fn restore_elided(result: &mut Value, thread: Option<&str>, elided: &Elided) {
    if elided.is_empty() {
        return;
    }
    let Some(row) = result["threads"]
        .as_array_mut()
        .and_then(|rows| rows.iter_mut().find(|r| r["id"].as_str() == thread))
    else {
        return;
    };
    let Some(messages) = row["messages"].as_array_mut() else {
        return;
    };
    for message in messages {
        if let Some((_, bytes, hash)) = elided
            .iter()
            .find(|(id, _, _)| message["id"].as_str() == Some(id.as_str()))
        {
            message["toolTextBytes"] = json!(bytes);
            message["toolTextHash"] = hash.clone();
        }
    }
}
fn snapshot(
    root: &Path,
    scoped: bool,
    thread: Option<&str>,
) -> Result<(Database, bool, bool, Inlining), String> {
    snapshot_with_budget(root, scoped, thread, OPEN_THREAD_TOOL_TEXT_BUDGET)
}
fn snapshot_with_budget(
    root: &Path,
    scoped: bool,
    thread: Option<&str>,
    budget: usize,
) -> Result<(Database, bool, bool, Inlining), String> {
    let mut inlining = Inlining::default();
    let mut value = if scoped {
        // Scope at the host boundary, before its reply can exceed the IPC limit.
        // Revision zero always gives a complete index; no client-side delta state is needed.
        host::call(
            root,
            "snapshot_since",
            json!({"revision":0,"openThreads":thread.into_iter().collect::<Vec<_>>()}),
        )?
    } else {
        host::call(root, "snapshot", json!({}))?
    };
    if scoped {
        if let Some(sessions) = value["sessions"].as_array_mut() {
            inlining = inline_open_tool_text(root, sessions, thread, budget)?;
        }
    }
    let workspaces = value["preferences"]["workspaces"].is_array();
    let pins = value["sessions"]
        .as_array()
        .is_some_and(|sessions| sessions.iter().all(|s| s["pinned"].is_boolean()));
    let mut db: Database = serde_json::from_value(value).map_err(|e| e.to_string())?;
    apply_account_order(root, &mut db);
    if !scoped {
        load_legacy_transcripts(root, &mut db, LEGACY_TRANSCRIPT_THREADS)?;
    }
    Ok((db, workspaces, pins, inlining))
}
/// Threads an unscoped (legacy) `snapshot` reply carries a transcript for; the rest report `messagesLoaded:false`.
const LEGACY_TRANSCRIPT_THREADS: usize = freddai_core::runtime::MAX_LOADED_TRANSCRIPTS;
/// The host's `snapshot` leaves `messages` empty for a thread whose transcript is not loaded; its `summary` still counts them.
fn transcript_missing(s: &freddai_core::runtime::Session) -> bool {
    s.summary
        .as_ref()
        .is_some_and(|x| x.message_count > s.messages.len())
}
/// Fill the newest `limit` visible threads whose transcript the host did not send, through the host's on-demand
/// `thread_history` pages. A failure is returned, never an empty conversation.
fn load_legacy_transcripts(root: &Path, db: &mut Database, limit: usize) -> Result<(), String> {
    let mut missing: Vec<usize> = (0..db.sessions.len())
        .filter(|&i| {
            let s = &db.sessions[i];
            !s.archived && s.deleted_at.is_none() && s.status != "archived" && transcript_missing(s)
        })
        .collect();
    missing.sort_by_key(|&i| std::cmp::Reverse(db.sessions[i].updated));
    for i in missing.into_iter().take(limit) {
        let id = db.sessions[i].id.clone();
        let mut pages: Vec<Vec<Value>> = Vec::new();
        let mut before: Option<String> = None;
        loop {
            let page = host::call(root, "thread_history", json!({"thread":id,"before":before}))
                .map_err(|e| format!("Could not load the transcript of thread {id}: {e}"))?;
            pages.push(page["messages"].as_array().cloned().unwrap_or_default());
            match page["before"].as_str() {
                Some(b) => before = Some(b.to_string()),
                None => break,
            }
        }
        let all: Vec<Value> = pages.into_iter().rev().flatten().collect();
        db.sessions[i].messages = serde_json::from_value(Value::Array(all))
            .map_err(|e| format!("Invalid transcript of thread {id}: {e}"))?;
    }
    Ok(())
}
/// Applies the desktop's saved assistant order once per request; a broken file is loud and leaves host order.
fn apply_account_order(root: &Path, db: &mut Database) {
    match crate::thread_list_settings::load_account_order(root) {
        Ok(Some(order)) => {
            db.accounts = crate::thread_list_settings::order_accounts(
                std::mem::take(&mut db.accounts),
                &order,
            )
        }
        Ok(None) => {}
        Err(e) => eprintln!("[account_order] unreadable account-order.json: {e}"),
    }
}
fn text<'a>(p: &'a Value, key: &str) -> Result<&'a str, String> {
    p[key]
        .as_str()
        .filter(|s| !s.trim().is_empty())
        .ok_or_else(|| format!("Missing {key}"))
}
fn new_thread_options(provider: &str, worktree: bool, options: LaunchOptions) -> LaunchOptions {
    LaunchOptions {
        worktree,
        permission_mode: options.permission_mode.or_else(|| {
            if matches!(provider, "codex" | "claude" | "antigravity") {
                Some(freddai_core::runtime::PermissionMode::Bypass)
            } else {
                None
            }
        }),
        ..options
    }
}
#[cfg(test)]
mod permission_tests {
    use super::*;
    #[test]
    fn phone_start_matches_desktop_full_access_for_supported_providers() {
        for provider in ["codex", "claude", "antigravity"] {
            assert_eq!(
                new_thread_options(provider, true, LaunchOptions::default()).permission_mode,
                Some(freddai_core::runtime::PermissionMode::Bypass)
            );
        }
        assert_eq!(
            new_thread_options("grok", false, LaunchOptions::default()).permission_mode,
            None
        );
    }
    #[test]
    fn phone_message_options_carry_a_bounded_call_focus() {
        let focus = |v: Value| {
            let mut base = json!({"state":"thread","reason":null,"thread_id":"t1","thread_title":"Login","surface":"iphone","captured_at_ms":5,
                "also_visible":[{"thread_id":"a"},{"thread_id":"b"},{"thread_id":"c"},{"thread_id":"d"}]});
            base.as_object_mut()
                .unwrap()
                .extend(v.as_object().unwrap().clone());
            json!({"model":"haiku","update_agent_controls":true,"call_model_override":true,"focus":base})
        };
        let o = message_options(&focus(json!({})), "r1").unwrap();
        let f = o.focus.expect("valid focus accepted");
        assert_eq!(
            (
                f.thread_id.as_deref(),
                f.surface.as_str(),
                f.also_visible.len()
            ),
            (Some("t1"), "iphone", 3)
        );
        assert!(
            o.call_model_override && o.model.as_deref() == Some("haiku"),
            "other options untouched"
        );
        let long = message_options(&focus(json!({"thread_title":"é".repeat(500)})), "r1").unwrap();
        assert_eq!(
            long.focus.unwrap().thread_title.unwrap().chars().count(),
            200
        );
        for bad in [
            json!({"state":"galaxy"}),
            json!({"reason":"bored"}),
            json!({"surface":"toaster"}),
            json!({"thread_id":"x".repeat(129)}),
            json!({"captured_at_ms":"now"}),
        ] {
            let o = message_options(&focus(bad.clone()), "r1")
                .expect("the message itself still goes through");
            assert!(o.focus.is_none(), "{bad}");
            assert_eq!(o.model.as_deref(), Some("haiku"), "{bad}");
        }
        assert!(message_options(&json!({"focus":null}), "r1")
            .unwrap()
            .focus
            .is_none());
        assert!(message_options(&json!({"focus":7}), "r1")
            .unwrap()
            .focus
            .is_none());
    }
    #[test]
    fn phone_message_options_pass_the_board_through() {
        let o = message_options(&json!({"board":"b1"}), "r1").unwrap();
        assert_eq!(o.board.as_deref(), Some("b1"));
        assert!(message_options(&Value::Null, "r1").unwrap().board.is_none());
        assert!(
            message_options(&json!({"retry_failed": true}), "r1")
                .unwrap()
                .retry_failed
        );
        assert!(!message_options(&json!({}), "r1").unwrap().retry_failed);
        assert!(!message_options(&Value::Null, "r1").unwrap().retry_failed);
        assert!(retry_reply_allowed("failed").is_ok());
        assert!(retry_reply_allowed("done")
            .unwrap_err()
            .contains("Only a failed turn"));
        assert!(retry_reply_allowed("running").is_err());
        // Non-retry behaviour is unchanged: a failed thread with no provider session still cannot be resumed.
        assert!(!can_queue_reply(false, "failed"));
        assert!(message_options(&json!({"board": "x".repeat(201)}), "r1").is_err());
    }
}
// Copy only next-message controls. Remote callers cannot set scheduling, worktrees or host paths.
fn message_options(value: &Value, request_id: &str) -> Result<LaunchOptions, String> {
    let mut options = LaunchOptions {
        request_id: Some(format!("phone:{request_id}")),
        ..Default::default()
    };
    if !value.is_null() {
        // `quote` is parsed leniently below (malformed is ignored) and `reply_quotes` is host-internal: neither reaches the strict parse.
        let mut stripped = value.clone();
        let quote = stripped.as_object_mut().and_then(|o| {
            o.remove("reply_quotes");
            o.remove("callback");
            o.remove("quote")
        });
        // The call focus is bounded and validated by core (`CallFocus::from_wire`); a bad one is dropped and logged
        // (`call_focus_rejected`), never failing the message.
        let focus = stripped.as_object_mut().and_then(|o| o.remove("focus"));
        let requested: LaunchOptions =
            serde_json::from_value(stripped).map_err(|_| "Invalid composer settings")?;
        options.quote = quote.as_ref().and_then(phone_quote);
        options.focus = focus
            .filter(|v| !v.is_null())
            .and_then(|v| match freddai_core::call_focus::CallFocus::from_wire(&v) {
                Ok(focus) => Some(focus),
                Err(reason) => {
                    eprintln!(
                        "{}",
                        json!({"event":"call_focus_rejected","level":"warn","reason":reason,"source":"companion"})
                    );
                    None
                }
            });
        if requested.model.as_ref().is_some_and(|s| s.len() > 200)
            || requested.effort.as_ref().is_some_and(|s| s.len() > 40)
            || requested.speed.as_ref().is_some_and(|s| s.len() > 16)
            || requested.attachments.len() > 20
            || requested.board.as_ref().is_some_and(|b| b.len() > 200)
        {
            return Err("Composer settings exceed limits".into());
        }
        options.agent = requested.agent;
        options.model = requested.model;
        options.effort = requested.effort;
        options.speed = requested.speed;
        options.permission_mode = requested.permission_mode;
        options.attachments = requested.attachments;
        options.update_agent_controls = requested.update_agent_controls;
        options.call_model_override = requested.call_model_override;
        options.retry_failed = requested.retry_failed;
        options.board = requested.board.filter(|b| !b.trim().is_empty());
        // Only the request to start a private thread is taken from the phone. The owner is stamped from the device
        // session in `/v1/start`; `private_owner` is deliberately not copied.
        options.private = requested.private;
    }
    Ok(options)
}
/// A phone's quote: string `id` (at most 200 bytes), string `author` (at most 32), string `excerpt` cut to 280 chars. Anything else is ignored.
fn phone_quote(value: &Value) -> Option<freddai_core::runtime::Quote> {
    let id = value["id"]
        .as_str()
        .filter(|s| !s.trim().is_empty() && s.len() <= 200)?;
    let author = value["author"].as_str().filter(|s| s.len() <= 32)?;
    let excerpt = value["excerpt"].as_str()?;
    Some(freddai_core::runtime::Quote {
        id: id.into(),
        author: author.into(),
        excerpt: excerpt
            .chars()
            .take(freddai_core::runtime::QUOTE_EXCERPT_CHARS)
            .collect(),
    })
}
fn composer(root: &Path, db: &Database, p: &Value) -> Result<Value, String> {
    let input = &p["input"];
    if matches!(
        p["operation"].as_str(),
        Some("browse_folders" | "create_folder" | "add_project")
    ) {
        let home = std::env::var("HOME").map_err(|_| "Mac home folder unavailable")?;
        return match p["operation"].as_str().unwrap() {
            "add_project" => host::call(
                root,
                "save_project",
                json!({"project":folders::project(Path::new(&home), input)?}),
            )
            .map(|p| json!({"id":p["id"]})),
            "create_folder" => {
                text(input, "name")?;
                folders::run(Path::new(&home), input)
            }
            _ => folders::run(Path::new(&home), &json!({"path":input["path"]})),
        };
    }
    let session = input["thread"]
        .as_str()
        .map(|id| {
            db.sessions
                .iter()
                .find(|s| {
                    s.id == id && !s.archived && s.deleted_at.is_none() && s.status != "archived"
                })
                .ok_or("Thread unavailable")
        })
        .transpose()?;
    match text(p, "operation")? {
        "vscode_available" => Ok(json!(crate::project_editor::available())),
        "open_project_vscode" => {
            crate::project_editor::open(db, text(input, "project")?).map(|_| json!(null))
        }
        "set_project_hidden" => {
            let id = text(input, "project")?;
            if !db.projects.iter().any(|p| p.id == id && !p.is_chief()) {
                return Err("Project unavailable".into());
            }
            let hidden = input["hidden"].as_bool().ok_or("Invalid visibility")?;
            host::call(
                root,
                "set_project_hidden",
                json!({"project":id,"hidden":hidden}),
            )
        }
        "set_project_pinned" => {
            let id = text(input, "project")?;
            if !db.projects.iter().any(|p| p.id == id && !p.is_chief()) {
                return Err("Project unavailable".into());
            }
            let pinned = input["pinned"].as_bool().ok_or("Invalid pin state")?;
            host::call(
                root,
                "set_project_pinned",
                json!({"project":id,"pinned":pinned}),
            )
        }
        "update_project_organization" => {
            let id = text(input, "project")?;
            if !db.projects.iter().any(|p| p.id == id) {
                return Err("Project unavailable".into());
            }
            let name = text(input, "name")?.trim();
            let color = text(input, "color")?;
            if name.is_empty()
                || name.len() > 200
                || color.len() != 7
                || !color.starts_with('#')
                || !color[1..].bytes().all(|b| b.is_ascii_hexdigit())
            {
                return Err("Invalid project name or color".into());
            }
            host::call(root, "update_project_organization", json!({"project":id,"name":name,"color":color})).map_err(|error| {
                if error.contains("Unknown host command") { "The background host needs an update before editing project names and colors. Let active work finish and reopen Freddai on your Mac.".into() } else { error }
            })
        }
        "update_project_email_accounts" => {
            let id = text(
                input,
                if input["id"].is_string() {
                    "id"
                } else {
                    "project"
                },
            )?;
            if !db.projects.iter().any(|p| p.id == id && !p.is_chief()) {
                return Err("Project unavailable".into());
            }
            let accounts: Vec<String> = serde_json::from_value(input["email_accounts"].clone())
                .map_err(|_| "email_accounts must be an array of addresses")?;
            if accounts.len() > 50 || accounts.iter().any(|a| a.len() > 320) {
                return Err("Invalid email accounts".into());
            }
            host::call(root, "update_project_email_accounts", json!({"project":id,"email_accounts":accounts})).map_err(|error| {
                if error.contains("Unknown host command") { "The background host needs an update before assigning email accounts. Let active work finish and reopen Freddai on your Mac.".into() } else { error }
            })
        }
        "move_project" => {
            let id = text(input, "project")?;
            let target = text(input, "target")?;
            if id == target
                || !db.projects.iter().any(|p| p.id == id && !p.is_chief())
                || !db.projects.iter().any(|p| p.id == target && !p.is_chief())
            {
                return Err("Project unavailable".into());
            }
            let mut order =
                crate::thread_list_settings::project_order(root)?.unwrap_or_else(|| {
                    fs::read(root.join("companion/thread-list.json"))
                        .ok()
                        .and_then(|bytes| serde_json::from_slice::<ThreadListSettings>(&bytes).ok())
                        .map(|s| s.project_order)
                        .unwrap_or_default()
                });
            order.retain(|p| p != id && db.projects.iter().any(|project| &project.id == p));
            // Unsaved groups follow user-send recency, just like both navigation UIs.
            let mut sessions: Vec<_> = db
                .sessions
                .iter()
                .filter(|s| !s.archived && s.deleted_at.is_none() && s.status != "archived")
                .collect();
            sessions.sort_by(|a, b| {
                b.last_user_message_at
                    .unwrap_or(b.updated)
                    .cmp(&a.last_user_message_at.unwrap_or(a.updated))
                    .then_with(|| a.id.cmp(&b.id))
            });
            for project in sessions
                .iter()
                .map(|s| &s.project)
                .chain(db.projects.iter().map(|p| &p.id))
            {
                if project != id
                    && !order.contains(project)
                    && db.projects.iter().any(|p| &p.id == project)
                {
                    order.push(project.clone());
                }
            }
            let index = order
                .iter()
                .position(|p| p == target)
                .ok_or("Project unavailable")?;
            order.insert(
                index + usize::from(input["after"].as_bool().unwrap_or(false)),
                id.to_string(),
            );
            crate::thread_list_settings::save_project_order(root, &order)?;
            Ok(json!(order))
        }
        "save_model_configuration" => {
            // Carries the model mapping and/or the whole task_routing object (it replaces the stored one); the host validates account ids.
            let mut patch = serde_json::Map::new();
            if !input["configuration"].is_null() || input["task_routing"].is_null() {
                let config: freddai_core::model_levels::Configuration =
                    serde_json::from_value(input["configuration"].clone())
                        .map_err(|_| "Invalid model configuration")?;
                freddai_core::model_levels::validate(&config)?;
                patch.insert("model_configuration".into(), json!(config));
            }
            if !input["task_routing"].is_null() {
                let routing: freddai_core::model_levels::TaskRouting =
                    serde_json::from_value(input["task_routing"].clone())
                        .map_err(|e| format!("Invalid task routing: {e}"))?;
                freddai_core::model_levels::validate_routing(&routing, &|id| {
                    db.accounts.iter().any(|a| a.id == id)
                })?;
                patch.insert("task_routing".into(), json!(routing));
            }
            let hello = host::call(root, "hello", json!({}))?;
            if hello["model_configuration"] != 1
                || (patch.contains_key("task_routing")
                    && !matches!(hello["task_routing"].as_u64(), Some(1 | 2)))
            {
                return Err("The Mac background engine needs its update before saving model configuration. Let active work finish.".into());
            }
            host::call(root, "save_preferences", json!({"patch":patch}))
        }
        "save_thread_todo_card" => {
            let enabled = crate::companion_operations::thread_todo_card_enabled(input)?;
            let hello = host::call(root, "hello", json!({}))?;
            if hello["thread_todo_card"].as_u64().is_none_or(|v| v < 1) {
                return Err("The Mac background engine needs its update before saving the thread to-do card setting. Let active work finish.".into());
            }
            host::call(
                root,
                "save_preferences",
                json!({"patch":{"thread_todo_card":enabled}}),
            )
        }
        "skill_catalog" => skill_catalog::run(root, db, input),
        "save_workspaces" => {
            let workspaces: Vec<freddai_core::runtime::Workspace> =
                serde_json::from_value(input["workspaces"].clone())
                    .map_err(|_| "Invalid workspaces")?;
            if workspaces.len() > 200
                || workspaces.iter().any(|w| {
                    w.id.trim().is_empty()
                        || w.id.len() > 200
                        || w.name.trim().is_empty()
                        || w.name.len() > 200
                        || w.color.len() != 7
                        || !w.color.starts_with('#')
                        || !w.color[1..].bytes().all(|b| b.is_ascii_hexdigit())
                        || w.projects.len() > db.projects.len()
                        || w.projects
                            .iter()
                            .any(|id| !db.projects.iter().any(|p| &p.id == id))
                })
            {
                return Err("Invalid workspace name, color or projects".into());
            }
            let mut ids = std::collections::HashSet::new();
            if workspaces.iter().any(|w| !ids.insert(&w.id)) {
                return Err("Duplicate workspace id".into());
            }
            host::call(
                root,
                "save_preferences",
                json!({"patch":{"workspaces":freddai_core::runtime::workspaces_patch_value(&input["workspaces"], &workspaces)}}),
            )
        }
        "generated_file" => freddai_core::generated_files::chunk(
            db,
            text(input, "thread")?,
            text(input, "href")?,
            input["offset"].as_u64().unwrap_or(0),
            Some(
                input["length"]
                    .as_u64()
                    .filter(|n| *n > 0)
                    .unwrap_or(192 * 1024)
                    .min(COMPANION_FILE_CHUNK),
            ),
        ),
        "models" => {
            let account = if let Some(s) = session {
                input["assistant"]
                    .as_str()
                    .unwrap_or(&s.account)
                    .to_string()
            } else {
                let project = db
                    .projects
                    .iter()
                    .find(|x| Some(x.id.as_str()) == input["project"].as_str())
                    .ok_or("Project not found")?;
                resolve(db, project, input["assistant"].as_str().map(str::to_owned))?
            };
            let mut catalog = host::call(root, "account_models", json!({"account":account}))?;
            if db
                .accounts
                .iter()
                .any(|a| a.id == account && a.provider == "codex")
            {
                if let Some(rows) = catalog.as_array_mut() {
                    for level in ["fast", "normal", "smart"] {
                        let mapping = freddai_core::model_levels::mapping(
                            &db.preferences.model_configuration,
                            "codex",
                            level,
                        );
                        if let Ok(id) = freddai_core::model_levels::resolve_codex(
                            &mapping.family,
                            &mapping.effort,
                            rows,
                        ) {
                            let id = id.to_owned();
                            if let Some(row) = rows.iter_mut().find(|r| r["model"] == id) {
                                row["callLevels"][level] = json!(mapping.family);
                            }
                        }
                    }
                }
            }
            Ok(catalog)
        }
        "resume_thread" => {
            let session = session.ok_or("Thread unavailable")?;
            if session.status != "interrupted"
                || session.pending.is_some()
                || session.provider_id.is_none()
            {
                return Err("This thread cannot be resumed right now".into());
            }
            let request_id = text(input, "requestId")?;
            if request_id.len() > 200 {
                return Err("Invalid request id".into());
            }
            if db.queues.iter().any(|q| q.session == session.id) {
                host::call(
                    root,
                    "queue_action",
                    json!({"session":session.id,"action":"pause","message":null}),
                )?;
            }
            host::call(
                root,
                "launch",
                json!({"project":session.project,"account":null,"existing":session.id,
                "prompt":"Continue where you left off.","options":{"request_id":format!("phone:{request_id}")}}),
            )
        }
        "queue" => {
            let session = session.ok_or("Thread unavailable")?;
            let action = text(input, "action")?;
            if ![
                "pause",
                "resume",
                "delete",
                "clear",
                "steer",
                "interrupt",
                "edit",
            ]
            .contains(&action)
            {
                return Err("Unknown queue action".into());
            }
            host::call(
                root,
                "queue_action",
                json!({"session":session.id,"action":action,"message":input["message"],"prompt":input["prompt"]}),
            )
        }
        _ => Err("Unknown composer operation".into()),
    }
}
// Bounded chunks fit the existing encrypted relay envelope; only private upload files are accepted.
fn upload(root: &Path, p: &Value) -> Result<Value, String> {
    use std::{
        io::{Seek, SeekFrom, Write},
        os::unix::fs::DirBuilderExt,
    };
    // Upload operations no longer queue behind the global gate (snapshots take seconds), so they serialise among
    // themselves: a retried chunk that races its original must not append twice.
    static UPLOAD_LOCK: Mutex<()> = Mutex::new(());
    let _upload = UPLOAD_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let base = root.join("companion/uploads");
    fs::DirBuilder::new()
        .recursive(true)
        .mode(0o700)
        .create(&base)
        .map_err(|e| e.to_string())?;
    for entry in fs::read_dir(&base).map_err(|e| e.to_string())?.flatten() {
        if entry
            .metadata()
            .ok()
            .and_then(|m| m.modified().ok())
            .and_then(|t| t.elapsed().ok())
            .is_some_and(|age| age.as_secs() > 86400)
        {
            let _ = fs::remove_dir_all(entry.path());
        }
    }
    if p["action"] == "begin" {
        let name = text(p, "name")?;
        if name.len() > 255 || name.contains(['/', '\\', '\0']) || name == "." || name == ".." {
            return Err("Invalid filename".into());
        }
        if fs::read_dir(&base)
            .map_err(|e| e.to_string())?
            .flatten()
            .filter(|entry| !entry.path().join("result").exists())
            .count()
            >= 32
        {
            return Err("Too many unfinished attachments. Try again later.".into());
        }
        let id = crate::companion_crypto::random();
        let dir = base.join(&id);
        fs::DirBuilder::new()
            .mode(0o700)
            .create(&dir)
            .map_err(|e| e.to_string())?;
        fs::write(dir.join("name"), name).map_err(|e| e.to_string())?;
        fs::write(dir.join("bytes"), []).map_err(|e| e.to_string())?;
        return Ok(if p["negotiate"] == true {
            json!({"id":id,"chunkBytes":64*1024})
        } else {
            json!(id)
        });
    }
    let id = text(p, "id")?;
    if id.len() != 64 || hex::decode(id).is_err() {
        return Err("Invalid upload".into());
    }
    let dir = base.join(id);
    if p["action"] == "chunk" {
        let data = text(p, "data")?;
        if data.len() > 128 * 1024 {
            return Err("Attachment chunk too large".into());
        }
        let bytes = hex::decode(data).map_err(|_| "Invalid attachment chunk")?;
        let offset = p["offset"].as_u64().ok_or("Missing attachment offset")?;
        if offset + bytes.len() as u64 > 25 * 1024 * 1024 {
            return Err("Each attachment must be 25 MB or smaller".into());
        }
        let mut file = fs::OpenOptions::new()
            .read(true)
            .write(true)
            .open(dir.join("bytes"))
            .map_err(|_| "Upload expired")?;
        let len = file.metadata().map_err(|e| e.to_string())?.len();
        if len != offset {
            if len == offset + bytes.len() as u64 {
                file.seek(SeekFrom::Start(offset))
                    .map_err(|e| e.to_string())?;
                let mut prior = Vec::new();
                file.read_to_end(&mut prior).map_err(|e| e.to_string())?;
                if prior == bytes {
                    return Ok(Value::Null);
                }
            }
            return Err("Attachment upload out of order".into());
        }
        file.seek(SeekFrom::End(0)).map_err(|e| e.to_string())?;
        file.write_all(&bytes).map_err(|e| e.to_string())?;
        return Ok(Value::Null);
    }
    if p["action"] == "finish" {
        if let Ok(saved) = fs::read(dir.join("result")) {
            return serde_json::from_slice(&saved).map_err(|e| e.to_string());
        }
        let size = p["size"].as_u64().ok_or("Missing attachment size")?;
        if fs::metadata(dir.join("bytes"))
            .map_err(|_| "Upload expired")?
            .len()
            != size
        {
            return Err("Attachment is incomplete".into());
        }
        let name = fs::read_to_string(dir.join("name")).map_err(|e| e.to_string())?;
        let content = dir.join(&name);
        // A separate subdirectory avoids collisions with our bookkeeping filenames.
        let payload = dir.join("payload");
        fs::create_dir_all(&payload).map_err(|e| e.to_string())?;
        let content = payload.join(content.file_name().ok_or("Invalid filename")?);
        fs::copy(dir.join("bytes"), &content).map_err(|e| e.to_string())?;
        let result =
            freddai_core::attachments::import(root, &[content.to_string_lossy().into()])?.remove(0);
        let result = json!(result);
        fs::write(dir.join("result"), serde_json::to_vec(&result).unwrap())
            .map_err(|e| e.to_string())?;
        let _ = fs::remove_file(dir.join("bytes"));
        let _ = fs::remove_dir_all(payload);
        return Ok(result);
    }
    Err("Unknown upload operation".into())
}
// Phone push-to-talk dictation. The audio rides the normal upload chunks but is never imported as an attachment:
// `transcribe` consumes the unfinished upload, runs the local model and always deletes the audio.
const VOICE_MAX_BYTES: u64 = 10 * 1024 * 1024;
fn voice_upload_dir(root: &Path, input: &Value) -> Result<PathBuf, String> {
    let id = text(input, "id")?;
    if id.len() != 64 || hex::decode(id).is_err() {
        return Err("Invalid upload".into());
    }
    let dir = root.join("companion/uploads").join(id);
    if !dir.join("bytes").is_file() || dir.join("result").exists() {
        return Err("Upload expired".into());
    }
    Ok(dir)
}
/// Verifies the received bytes and moves them to a file whose extension (from the original name) lets the decoder probe the format.
fn voice_prepare_audio(dir: &Path, input: &Value) -> Result<PathBuf, String> {
    let len = fs::metadata(dir.join("bytes"))
        .map_err(|_| "Upload expired")?
        .len();
    if len == 0 {
        return Err("The recording is empty".into());
    }
    if len > VOICE_MAX_BYTES {
        return Err("The recording is too large (10 MB limit)".into());
    }
    if let Some(size) = input["size"].as_u64() {
        if size != len {
            return Err("Recording upload is incomplete".into());
        }
    }
    let name = fs::read_to_string(dir.join("name")).unwrap_or_default();
    let ext = Path::new(&name)
        .extension()
        .and_then(|e| e.to_str())
        .filter(|e| !e.is_empty() && e.len() <= 8 && e.chars().all(|c| c.is_ascii_alphanumeric()))
        .unwrap_or("m4a")
        .to_ascii_lowercase();
    let audio = dir.join(format!("audio.{ext}"));
    fs::rename(dir.join("bytes"), &audio).map_err(|e| e.to_string())?;
    Ok(audio)
}
fn voice_composer(root: &Path, p: &Value) -> Result<Value, String> {
    if p["operation"] == "voice" {
        let status = crate::voice::status(root);
        return Ok(json!({"enabled":status.enabled,"ready":status.ready}));
    }
    let input = &p["input"];
    let dir = voice_upload_dir(root, input)?;
    let started = std::time::Instant::now();
    let id = dir
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or("?")
        .chars()
        .take(8)
        .collect::<String>();
    let bytes = fs::metadata(dir.join("bytes"))
        .map(|m| m.len())
        .unwrap_or(0);
    let result = crate::voice::ready(root)
        .and_then(|_| voice_prepare_audio(&dir, input))
        .and_then(|audio| {
            if p["input"]["gate"].as_bool().unwrap_or(false) {
                crate::voice::call_debug::phone_segment(root, &id, &audio, bytes);
                crate::voice::transcribe_file_gated(root, &audio, &id)
                    .map(|(t, turn)| (t, Some(turn)))
            } else {
                crate::voice::transcribe_file(root, &audio)
                    .map(|t| (crate::voice::with_dictionary_notice(t), None))
            }
        });
    let _ = fs::remove_dir_all(&dir);
    match result {
        Ok((t, turn)) => {
            eprintln!("companion.transcribe id={id} bytes={bytes} result=ok model={} audio_ms={} elapsed_ms={} raw_chars={} chars={} rms={:.5} peak={:.5}",t.model,t.duration_ms,started.elapsed().as_millis(),t.clip.raw_chars,t.text.chars().count(),t.clip.rms,t.clip.peak);
            let mut out = json!({"text":t.text,"durationMs":t.duration_ms,"model":t.model});
            // Call recordings only (`gate: true`): Smart Turn end-of-turn probability, null when the model failed (logged).
            if let Some(turn) = turn {
                out["turnComplete"] = json!(turn);
            }
            if let Some(notice) = &t.dictionary_notice {
                out["dictionaryNotice"] = json!(notice);
            }
            Ok(out)
        }
        Err(e) => {
            eprintln!(
                "companion.transcribe id={id} bytes={bytes} result=err elapsed_ms={} error={e}",
                started.elapsed().as_millis()
            );
            if p["input"]["gate"].as_bool().unwrap_or(false) {
                crate::voice::call_debug::phone_transcript_failed(root, &id, &e);
            }
            Err(e)
        }
    }
}
/// Preview tunnel RPC: needs the calling device's key and mailbox, so it is handled before generic dispatch.
fn preview_open(
    root: &Path,
    device: &crate::companion_pairing::Device,
    input: &Value,
) -> Result<Value, String> {
    crate::preview_host::import_shared(root);
    let port = input["port"].as_u64().ok_or("preview_invalid_request")?;
    let path = input["path"].as_str().unwrap_or("/");
    let thread = text(input, "threadId").map_err(|_| "preview_invalid_request".to_string())?;
    // Only granted ports may spawn a server: a share is the only thing that can carry a command, so
    // nothing else is ever started, and only when the phone sends `start: true` after the user confirmed.
    // The wait is 1 s because the direct LAN path times out at 8 s (mobile.rs) and the relay dial can take
    // 10 s. A server that is still starting returns `preview_server_starting` and the UI retries every 2 s.
    let start = input["start"].as_bool().unwrap_or(false);
    if let Ok(p) = u16::try_from(port) {
        // A project's dev-server port is always granted (the 12 h share expiry must not break its links)
        // and starts with the project's command.
        let projects = crate::preview_host::project_dev_servers(root);
        let project = freddai_core::project_server::for_port(&projects, p);
        if let Some(e) = project {
            if !crate::preview_host::is_granted(p)
                && crate::preview_host::grant_port(p, &format!("project:{}", e.id)).is_err()
            {
                return Err(format!(
                    "preview_not_granted: port {p} of project {} cannot be granted",
                    e.id
                ));
            }
        }
        if (project.is_some() || crate::preview_host::is_granted(p))
            && !freddai_core::preview_grants::is_listening(p)
        {
            crate::preview_host::server_status(
                root,
                p,
                start,
                std::time::Duration::from_secs(1),
                project,
            )?;
        }
    }
    // Read the transcript only when no explicit share exists for the port.
    let transcript = if u16::try_from(port).is_ok_and(crate::preview_host::is_granted) {
        None
    } else {
        // Local port/URL detection, not a relay payload: inline every tool text, no budget.
        let (db, _, _, _) = snapshot_with_budget(root, true, Some(thread), usize::MAX)?;
        db.sessions
            .iter()
            .find(|s| {
                s.id == thread && !s.archived && s.deleted_at.is_none() && s.status != "archived"
            })
            .map(|s| json!(s.messages).to_string())
    };
    let relay = crate::companion_pairing::edit(root, |r| Ok(r.relay.clone()))?;
    crate::preview_host::open(
        &crate::preview_host::RelayAuth {
            relay: relay.as_deref(),
            token: &device.mailbox,
            key: &device.key,
        },
        port,
        path,
        transcript.as_deref(),
    )
}
/// `preview_open_external {threadId, url}`: opens a granted localhost URL in this Mac's default browser,
/// exactly as written (a phone cannot reach the Mac's localhost and the user's browser session lives here).
/// Errors: `preview_not_granted: ..`, `external_open_invalid_url`, `external_open_failed: ..`.
fn preview_open_external(root: &Path, input: &Value) -> Result<Value, String> {
    preview_open_external_with(root, input, &|url| {
        tauri_plugin_opener::open_url(url, None::<&str>).map_err(|e| e.to_string())
    })
}
fn preview_open_external_with(
    root: &Path,
    input: &Value,
    open: &dyn Fn(&str) -> Result<(), String>,
) -> Result<Value, String> {
    let thread = input["threadId"].as_str().unwrap_or("");
    let fail = |code: &str, port: Option<u16>, detail: &str| {
        eprintln!(
            "{}",
            json!({"event":"preview.open_external_failed","thread":thread,"port":port,"code":code,"detail":detail})
        );
        if detail.is_empty() {
            code.to_string()
        } else {
            format!("{code}: {detail}")
        }
    };
    let (port, url) =
        match crate::preview_url::parse_external_open_url(input["url"].as_str().unwrap_or("")) {
            Ok(v) if !thread.is_empty() => v,
            _ => return Err(fail("external_open_invalid_url", None, "")),
        };
    crate::preview_host::import_shared(root);
    // Same grant rules as preview_open: a project's dev-server port is always granted; otherwise an explicit
    // share or a localhost URL for the port in the thread's messages.
    let projects = crate::preview_host::project_dev_servers(root);
    if let Some(e) = freddai_core::project_server::for_port(&projects, port) {
        if !crate::preview_host::is_granted(port) {
            let _ = crate::preview_host::grant_port(port, &format!("project:{}", e.id));
        }
    }
    let transcript = if crate::preview_host::is_granted(port) {
        None
    } else {
        let (db, _, _, _) = snapshot_with_budget(root, true, Some(thread), usize::MAX)
            .map_err(|e| fail("external_open_failed", Some(port), &e))?;
        db.sessions
            .iter()
            .find(|s| {
                s.id == thread && !s.archived && s.deleted_at.is_none() && s.status != "archived"
            })
            .map(|s| json!(s.messages).to_string())
    };
    crate::preview_host::authorize(port, transcript.as_deref())
        .map_err(|reason| fail("preview_not_granted", Some(port), &reason))?;
    open(&url).map_err(|e| fail("external_open_failed", Some(port), &e))?;
    eprintln!(
        "{}",
        json!({"event":"preview.open_external","thread":thread,"port":port,"url":url})
    );
    Ok(json!({"ok": true}))
}
/// Devices may edit schedule content but never host-owned fields: launch options (permission mode,
/// model, attachments), run history and run-now. Old hosts must also not silently drop routine controls.
fn guard_schedule_save(root: &Path, mut input: Value) -> Result<Value, String> {
    let schedule = input["schedule"].clone();
    if !schedule.is_object() {
        return Ok(input);
    }
    if crate::companion_operations::schedule_needs_hello(&schedule) {
        let hello = host::call(root, "hello", json!({}))?;
        crate::companion_operations::require_schedule_support(&schedule, &hello)?;
    }
    let id = schedule["id"].as_str().unwrap_or("");
    let host_options = if id.is_empty() {
        serde_json::to_value(LaunchOptions::default()).map_err(|e| e.to_string())?
    } else {
        let db = host::call(root, "snapshot", json!({}))?;
        let existing = db["schedules"]
            .as_array()
            .and_then(|all| all.iter().find(|s| s["id"] == id))
            .ok_or("Schedule not found")?;
        existing["options"].clone()
    };
    if !schedule["options"].is_null() && schedule["options"] != host_options {
        eprintln!("companion.schedule.options_overridden id={id:?} reason=\"device sent options that differ from host-owned options\" sent={}", schedule["options"]);
    }
    let target = input["schedule"].as_object_mut().unwrap();
    target.insert("options".into(), host_options);
    target.remove("runs");
    target.remove("run_now");
    Ok(input)
}
/// `/v1/desktop`: `{"command": <tauri command name>, "args": <webview args or null>}` run on this host.
fn desktop_command(root: &Path, p: &Value) -> Result<Value, String> {
    let command = p["command"]
        .as_str()
        .filter(|c| !c.is_empty())
        .ok_or("Missing desktop command")?;
    if crate::companion_operations::is_desktop_only(command) {
        return Err("desktop-only operation".into());
    }
    crate::satellite_host::dispatch(root, command, &p["args"])
}
const HOST_UNAVAILABLE: &str = "host is unavailable";
/// Delays between attempts while the host is being swapped: 100, 200, 400, 800 ms, then 1 s steps (~5 s total).
pub(crate) const HOST_WAIT_DELAYS_MS: [u64; 8] = [100, 200, 400, 800, 1000, 1000, 1000, 1000];
/// A phone request that lands while the host process is being replaced finds no socket for about a second.
/// A failed connect means the request never reached the host, so retrying is safe even for mutations.
/// Bounded: after the budget the original error is returned unchanged. `attempt` must not hold a lock
/// across calls; the caller's locks are taken inside it so they are released during each sleep.
pub(crate) fn with_host_wait<T>(
    command: &str,
    delays: &[u64],
    mut attempt: impl FnMut() -> Result<T, String>,
) -> Result<T, String> {
    let first = match attempt() {
        Err(e) if e.contains(HOST_UNAVAILABLE) => e,
        other => return other,
    };
    let started = Instant::now();
    eprintln!("companion.host_wait.start command={command}");
    for (n, delay) in delays.iter().enumerate() {
        std::thread::sleep(Duration::from_millis(*delay));
        match attempt() {
            Err(e) if e.contains(HOST_UNAVAILABLE) => {}
            other => {
                eprintln!(
                    "companion.host_wait.recovered command={command} attempts={} elapsed_ms={}",
                    n + 2,
                    started.elapsed().as_millis()
                );
                return other;
            }
        }
    }
    eprintln!(
        "companion.host_wait.exhausted command={command} attempts={} elapsed_ms={}",
        delays.len() + 1,
        started.elapsed().as_millis()
    );
    Err(first)
}
/// One structured line per composer/start/reply request, on both the LAN and relay paths. Never logs
/// input payloads (message text, tokens): only the operation, outcome, timing and the error text.
pub(crate) fn request_log_line(
    route: &str,
    p: &Value,
    ok: bool,
    elapsed_ms: u128,
    error: Option<&str>,
) -> Option<String> {
    let error: String = error
        .map(|e| e.replace(['\n', '\r'], " ").chars().take(300).collect())
        .unwrap_or_else(|| "-".into());
    let ok = if ok { "true" } else { "false" };
    let ts = epoch_ms();
    match route {
        "/v1/composer" => {
            let op = p["operation"].as_str().unwrap_or("-");
            // Chief operations name their scope (a project id, never text) so manager vs Master Chief polling is visible.
            let project = if op.starts_with("commander_") || op.starts_with("manager_") {
                format!(" project={}", p["input"]["project"].as_str().filter(|id| !id.is_empty()).map(|id| id.chars().take(80).collect::<String>()).unwrap_or_else(|| "-".into()))
            } else { String::new() };
            Some(format!("companion.server.composer ts={ts} op={op}{project} ok={ok} elapsed_ms={elapsed_ms} error={error}"))
        }
        "/v1/start" => Some(format!("companion.server.start ts={ts} project={} ok={ok} elapsed_ms={elapsed_ms} error={error}", p["project"].as_str().unwrap_or("-"))),
        "/v1/reply" => Some(format!("companion.server.reply ts={ts} ok={ok} elapsed_ms={elapsed_ms} error={error}")),
        _ => None,
    }
}
pub(crate) fn dispatch_for_device(
    root: &Path,
    device: &crate::companion_pairing::Device,
    route: &str,
    p: Value,
) -> Result<Value, String> {
    let started = Instant::now();
    let log_input = matches!(route, "/v1/composer" | "/v1/start" | "/v1/reply").then(|| json!({"operation":p["operation"],"project":p["project"],"input":{"project":p["input"]["project"]}}));
    let result = dispatch_for_device_inner(root, device, route, p);
    if let Some(input) = log_input {
        if let Some(line) = request_log_line(
            route,
            &input,
            result.is_ok(),
            started.elapsed().as_millis(),
            result.as_ref().err().map(String::as_str),
        ) {
            eprintln!("{line}");
        }
    }
    result
}
fn dispatch_for_device_inner(
    root: &Path,
    device: &crate::companion_pairing::Device,
    route: &str,
    mut p: Value,
) -> Result<Value, String> {
    // The calling device, from the authenticated session only: a value the phone sent is overwritten. Private-thread
    // visibility and ownership checks read this and nothing else.
    if p.is_null() {
        p = json!({});
    }
    if let Some(object) = p.as_object_mut() {
        object.insert("deviceId".into(), json!(device.id));
    }
    if route == "/v1/desktop" {
        return desktop_command(root, &p);
    }
    if route == "/v1/composer" && p["operation"] == "preview_open" {
        return preview_open(root, device, &p["input"]);
    }
    if route == "/v1/composer" && p["operation"] == "preview_open_external" {
        return preview_open_external(root, &p["input"]);
    }
    if route == "/v1/composer" && p["operation"] == "push_token" {
        return push_token(root, device, &p["input"]);
    }
    if route == "/v1/composer" && p["operation"] == "cloud_push" {
        return cloud_push(root, device, &p["input"]);
    }
    if route == "/v1/composer" && p["operation"] == "client_log" && p["input"]["event"] == "diag" {
        let result = client_diag(&device.name, &p["input"]["detail"]);
        if let Err(e) = &result {
            eprintln!(
                "companion-diag.rejected device={} reason={e:?}",
                device.name.replace(['\n', '\r', ' '], "_")
            );
        }
        return result;
    }
    if route == "/v1/composer" && p["operation"] == "client_log" {
        return client_log(&p["input"]);
    }
    #[cfg(target_os = "macos")]
    if route == "/v1/composer" && p["operation"] == "recording_review" {
        return freddai_core::recording_retention::request(root, &p["input"]);
    }
    // Call debug recording: events of the phone's call controller (never rate-limited, never behind the dispatch gate).
    if route == "/v1/composer" && p["operation"] == "call_debug_events" {
        return crate::voice::call_debug::ingest_batch(root, "phone", &p["input"]);
    }
    // The phone's in-call Debug toggle: persists the preference and starts / ends the session for the current call.
    if route == "/v1/composer" && p["operation"] == "call_debug_set" {
        return crate::voice::call_debug::set_from_phone(root, &device.name, &p["input"]);
    }
    // Call presence heartbeat / hangup: suppresses duplicate notifications for the thread being called. Never behind the dispatch gate.
    if route == "/v1/composer" && p["operation"] == "call_presence" {
        return crate::call_presence::phone_op(root, &device.id, &p["input"]);
    }
    // Call start: the Mac answers whether Debug recording is on and under which session the phone sends its events.
    if route == "/v1/composer" && p["operation"] == "call_prewarm" {
        let thread = p["input"]["thread"].as_str().map(str::to_string);
        let mut out = dispatch(root, route, p)?;
        let session = crate::voice::call_debug::begin_phone(root, &device.name, thread.as_deref());
        out["debug"] = json!(session.is_some());
        out["debugSession"] = json!(session);
        return Ok(out);
    }
    dispatch(root, route, p)
}
const CLIENT_LOG_PER_MINUTE: u32 = 60;
/// Navigation breadcrumbs (`nav`, `nav.*`, `perf.*`) get their own, larger budget so a burst of screen changes cannot starve
/// the failure events (and vice versa).
const CLIENT_NAV_LOG_PER_MINUTE: u32 = 300;
pub(crate) fn epoch_ms() -> u128 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis())
        .unwrap_or(0)
}
/// Phone → Mac diagnostics: the phone's web layer reports named events (never message text) so a failure
/// that happens on the phone is still visible in the Mac's native.log. Rate-limited so it cannot flood the log;
/// events dropped by the limit are counted and reported as `dropped=N` on the next accepted line of that channel.
fn client_log(input: &Value) -> Result<Value, String> {
    // (window start, accepted, dropped) per channel: 0 = general, 1 = nav/perf.
    static WINDOWS: Mutex<[Option<(Instant, u32, u32)>; 2]> = Mutex::new([None, None]);
    let event = input["event"]
        .as_str()
        .filter(|e| {
            !e.is_empty()
                && e.len() <= 64
                && e.bytes()
                    .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b'-'))
        })
        .ok_or("client_log.event must be a short name")?;
    let nav = event == "nav" || event.starts_with("nav.") || event.starts_with("perf.");
    let dropped = {
        let mut windows = WINDOWS.lock().unwrap();
        let now = Instant::now();
        let (start, count, dropped) = windows[nav as usize].get_or_insert((now, 0, 0));
        if now.duration_since(*start) > Duration::from_secs(60) {
            *start = now;
            *count = 0;
        }
        *count += 1;
        if *count
            > if nav {
                CLIENT_NAV_LOG_PER_MINUTE
            } else {
                CLIENT_LOG_PER_MINUTE
            }
        {
            *dropped += 1;
            return Err("client_log rate limit".into());
        }
        std::mem::take(dropped)
    };
    let detail: String = serde_json::to_string(&input["detail"])
        .unwrap_or_default()
        .replace(['\n', '\r'], " ")
        .chars()
        .take(if nav { 900 } else { 500 })
        .collect();
    eprintln!(
        "companion.client ts={} event={event} dropped={dropped} detail={detail}",
        epoch_ms()
    );
    Ok(Value::Null)
}
/// Phone → Mac freeze diagnostics: batches of the phone's own `[commander-diag]`/nav log lines (iOS NavLog ring buffer), one
/// native.log line each, `companion-diag device=<name> <line>`. Own budget (60 batches/min, 200 lines/batch, 600 chars/line); a rejection is an Err
/// to the phone and is also logged by the caller.
fn client_diag(device: &str, detail: &Value) -> Result<Value, String> {
    static WINDOW: Mutex<Option<(Instant, u32)>> = Mutex::new(None);
    let lines = detail["lines"]
        .as_array()
        .ok_or("client_log diag.detail.lines must be an array of strings")?;
    if lines.len() > 200 {
        return Err(format!(
            "client_log diag.detail.lines has {} entries (max 200)",
            lines.len()
        ));
    }
    {
        let mut w = WINDOW.lock().unwrap();
        let now = Instant::now();
        let (start, count) = w.get_or_insert((now, 0));
        if now.duration_since(*start) > Duration::from_secs(60) {
            *start = now;
            *count = 0;
        }
        *count += 1;
        if *count > 60 {
            return Err("client_log diag rate limit (60 batches/min)".into());
        }
    }
    let device: String = device
        .chars()
        .map(|c| {
            if c.is_whitespace() || c.is_control() {
                '_'
            } else {
                c
            }
        })
        .take(40)
        .collect();
    for (i, line) in lines.iter().enumerate() {
        let line = line
            .as_str()
            .ok_or_else(|| format!("client_log diag.detail.lines[{i}] must be a string"))?;
        let line: String = line.replace(['\n', '\r'], " ").chars().take(600).collect();
        eprintln!("companion-diag device={device} {line}");
    }
    Ok(Value::Null)
}
/// Phone → Mac APNs registration (docs/companion-push.md). `token: null` unregisters.
fn push_token(
    root: &Path,
    device: &crate::companion_pairing::Device,
    input: &Value,
) -> Result<Value, String> {
    if input["platform"] != "ios" {
        return Err("push_token.platform must be ios".into());
    }
    // An explicit `null` unregisters; a missing field is a malformed request, not an unregister.
    let registration = match input
        .get("token")
        .ok_or("push_token.token must be lowercase hex")?
    {
        Value::Null => None,
        Value::String(token) => {
            if token.is_empty()
                || token.len() > 256
                || !token
                    .bytes()
                    .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
            {
                return Err("push_token.token must be lowercase hex".into());
            }
            let environment = input["environment"]
                .as_str()
                .filter(|e| *e == "sandbox" || *e == "production")
                .ok_or("push_token.environment must be sandbox or production")?;
            Some(crate::companion_pairing::PushRegistration {
                platform: "ios".into(),
                token: token.clone(),
                environment: environment.into(),
                updated_at: crate::companion_crypto::now(),
            })
        }
        _ => return Err("push_token.token must be lowercase hex".into()),
    };
    let registered = registration.is_some();
    crate::companion_pairing::edit(root, |r| {
        let stored = r
            .devices
            .iter_mut()
            .find(|d| d.id == device.id)
            .ok_or("Device revoked")?;
        stored.push = registration;
        Ok(())
    })?;
    Ok(json!({"registered":registered}))
}
/// Phone → Mac CloudKit push registration (docs/cloudkit-push.md). Device identity comes from the
/// authenticated channel. `state: active` stores the pair id; any other state clears it.
fn cloud_push(
    root: &Path,
    device: &crate::companion_pairing::Device,
    input: &Value,
) -> Result<Value, String> {
    const STATES: [&str; 5] = [
        "active",
        "permissionDenied",
        "iCloudUnavailable",
        "cloudKitNotEnabled",
        "failed",
    ];
    let state = input["state"]
        .as_str()
        .filter(|s| STATES.contains(s))
        .ok_or("cloud_push.state must be active, permissionDenied, iCloudUnavailable, cloudKitNotEnabled or failed")?;
    match input.get("detail") {
        None | Some(Value::Null) => {}
        Some(Value::String(d)) if d.chars().count() <= 200 => {}
        _ => return Err("cloud_push.detail must be a string of at most 200 characters".into()),
    }
    let pair = match input.get("pair") {
        Some(Value::String(p))
            if p.len() == 32
                && p.bytes()
                    .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b)) =>
        {
            Some(p.clone())
        }
        Some(Value::Null) => None,
        _ => return Err("cloud_push.pair must be 32 lowercase hex".into()),
    };
    let registration = if state == "active" {
        Some(crate::companion_pairing::CloudPushRegistration {
            pair: pair.ok_or("cloud_push.pair must be 32 lowercase hex when state is active")?,
            updated_at: crate::companion_crypto::now(),
        })
    } else {
        None
    };
    let registered = registration.is_some();
    crate::companion_pairing::edit(root, |r| {
        let stored = r
            .devices
            .iter_mut()
            .find(|d| d.id == device.id)
            .ok_or("Device revoked")?;
        stored.cloud_push = registration;
        stored.cloud_push_state = (state != "active").then(|| state.to_string());
        Ok(())
    })?;
    eprintln!(
        "companion.cloudpush.state device={} state={state}",
        device.id
    );
    Ok(json!({"registered":registered}))
}
// Active background hosts upgrade only when idle. Keep their projected metadata intact
// and never reconstruct tool bodies while serving the new paged companion protocol.
fn paged_host_snapshot(root: &Path, thread: Option<&str>) -> Result<Value, String> {
    match host::call(root, "companion_snapshot", json!({"thread":thread})) {
        Err(error) if error == "Unknown host command: companion_snapshot" => {
            let mut value = host::call(
                root,
                "snapshot_since",
                json!({"revision":0,"openThreads":thread.into_iter().collect::<Vec<_>>()}),
            )?;
            let mut page = Value::Null;
            if let Some(sessions) = value["sessions"].as_array_mut() {
                for session in sessions {
                    if session["id"].as_str() == thread {
                        page = legacy_history_page(session, None)?;
                    }
                    session["messages"] = json!([]);
                }
            }
            value["historyPage"] = page;
            Ok(value)
        }
        result => result,
    }
}
fn legacy_history_page(session: &Value, before: Option<&str>) -> Result<Value, String> {
    let messages = session["messages"]
        .as_array()
        .ok_or("History unavailable")?;
    let end = match before {
        Some(id) => messages
            .iter()
            .position(|m| m["id"] == id)
            .ok_or("History cursor is no longer available. Reopen the thread.")?,
        None => messages.len(),
    };
    let start = end.saturating_sub(60);
    Ok(
        json!({"messages":&messages[start..end],"before":if start > 0 {messages[start]["id"].clone()} else {Value::Null}}),
    )
}
/// Composer operations that must not take the global dispatch gate: `preview_open` may dial the relay for seconds,
/// `client_log`/`local_speech` are independent, `thread_reply` is a long poll, `call_prewarm` only starts a background load, and `transcribe`/`upload` only touch their
/// own upload id (uploads have their own lock, the transcription engine serialises itself) so they cannot queue behind a snapshot.
pub(crate) fn is_ungated_composer_operation(operation: Option<&str>) -> bool {
    matches!(
        operation,
        Some(
            "preview_open"
                | "preview_open_external"
                | "client_log"
                | "local_speech"
                | "thread_reply"
                | "call_prewarm"
                | "call_presence"
                | "call_debug_events"
                | "call_debug_set"
                | "transcribe"
                | "upload"
        )
    )
}
/// The longest the Mac holds a `thread_reply` request when the phone is on the direct LAN.
const THREAD_REPLY_MAX_WAIT_MS: u64 = 15_000;
/// Phone call fast path: only the latest reply text, turn status and a change cursor of one thread (no snapshot).
/// Input `{thread, cursor?, wait_ms?}`: with a `wait_ms` the Mac holds the request until the thread's assistant text or
/// status moves past `cursor` (or the wait ends); without one it answers at once. `host` is the host RPC.
pub(crate) fn thread_reply(
    input: &Value,
    host: &dyn Fn(Value) -> Result<Value, String>,
) -> Result<Value, String> {
    let thread = input["thread"]
        .as_str()
        .filter(|t| !t.is_empty() && t.len() <= 200)
        .ok_or("thread_reply.thread is required: the id of the thread being called")?;
    let cursor = match &input["cursor"] {
        Value::Null => None,
        Value::String(c) => Some(c.as_str()),
        _ => {
            return Err(
                "thread_reply.cursor must be the cursor string of the previous answer".into(),
            )
        }
    };
    let wait_ms = match &input["wait_ms"] {
        Value::Null => 0,
        v => v
            .as_u64()
            .ok_or("thread_reply.wait_ms must be a whole number of milliseconds")?,
    };
    host(json!({"thread":thread,"cursor":cursor,"waitMs":wait_ms.min(THREAD_REPLY_MAX_WAIT_MS)})).map_err(|error| {
        if error.contains("Unknown host command") {
            "thread_reply: the Mac's background host is too old for live call replies. Reopen Freddai on your Mac to update it.".to_string()
        } else {
            error
        }
    })
}
/// Phone call start: extends the phone-call lease (so the speech model is not idle-unloaded) and kicks off the model
/// prewarm in the background. Both closures return at once; the model load never blocks this answer. Input: `{}` or
/// `{thread?}` (a thread id, only for the log line).
pub(crate) fn call_prewarm(
    input: &Value,
    touch_lease: &dyn Fn(),
    prewarm: &dyn Fn(),
) -> Result<Value, String> {
    let thread = match input {
        Value::Null => None,
        Value::Object(o) => match o.get("thread") {
            None | Some(Value::Null) => None,
            Some(Value::String(t)) if t.len() <= 200 => Some(t.as_str()),
            Some(_) => {
                return Err(
                    "call_prewarm.thread must be a thread id of at most 200 characters".into(),
                )
            }
        },
        _ => return Err("call_prewarm input must be an object".into()),
    };
    touch_lease();
    prewarm();
    eprintln!(
        "companion.call_prewarm ts={} thread={}",
        epoch_ms(),
        thread.unwrap_or("-")
    );
    Ok(json!({"started":true}))
}
fn companion_history(root: &Path, input: Value) -> Result<Value, String> {
    match host::call(root, "thread_history", input.clone()) {
        Err(error) if error == "Unknown host command: thread_history" => {
            let thread = text(&input, "thread")?;
            let value = host::call(
                root,
                "snapshot_since",
                json!({"revision":0,"openThreads":[thread]}),
            )?;
            let session = value["sessions"]
                .as_array()
                .and_then(|sessions| {
                    sessions.iter().find(|s| {
                        s["id"] == thread && s["archived"] != true && s["deleted_at"].is_null()
                    })
                })
                .ok_or("Thread unavailable")?;
            legacy_history_page(session, input["before"].as_str())
        }
        result => result,
    }
}
/// Scout operations from a phone. Host operations forward `input` unchanged (it is the desktop command's `params`); the file operations
/// run here against `<root>/scout-v6/` through `scout_files` (same allowlist and JSON validation as the desktop) and never return a filesystem path.
fn companion_scout(root: &Path, operation: &str, input: Value) -> Result<Value, String> {
    use crate::companion_operations::{
        is_scout_phone_operation, require_scout_support, scout_refused_reason,
        SCOUT_PHONE_WRITABLE_FILES,
    };
    if let Some(reason) = scout_refused_reason(operation) {
        return Err(reason.into());
    }
    if !is_scout_phone_operation(operation) {
        return Err("Unknown composer operation".into());
    }
    // An older background host has no Scout host commands: say so, never answer with empty data.
    require_scout_support(&crate::companion_operations::host_capabilities(root))?;
    let without_path = |mut v: Value| {
        if let Some(o) = v.as_object_mut() {
            o.remove("path");
        }
        v
    };
    match operation {
        "scout_inbox_read" => crate::scout_files::inbox_read(root).map(without_path),
        "scout_sources_read" => crate::scout_files::sources_read(root).map(without_path),
        "scout_file_read" => {
            crate::scout_files::file_read(root, text(&input, "name")?).map(without_path)
        }
        "scout_sources_write" => {
            crate::scout_files::sources_write(root, text(&input, "content")?).map(without_path)
        }
        "scout_file_write" => {
            let name = text(&input, "name")?;
            if !SCOUT_PHONE_WRITABLE_FILES.contains(&name) {
                return Err(format!(
                    "{name:?} cannot be changed from your phone (allowed: {})",
                    SCOUT_PHONE_WRITABLE_FILES.join(", ")
                ));
            }
            crate::scout_files::file_write(root, name, text(&input, "content")?).map(without_path)
        }
        // The owner decides a proposal here, send and forward proposals included (the phone shows the outgoing message before it asks). The permission-request rule in `/v1/respond` is separate and stays untouched.
        _ => host::call(root, operation, input),
    }
}
/// Composer operations that read or drive one thread by id. A private thread answers only its owning device.
const THREAD_COMPOSER_OPERATIONS: &[&str] = &[
    "thread_reply",
    "tool_text",
    "thread_message",
    "generated_file",
];
fn private_composer_guard(root: &Path, p: &Value) -> Result<(), String> {
    let Some(operation) = p["operation"]
        .as_str()
        .filter(|o| THREAD_COMPOSER_OPERATIONS.contains(o))
    else {
        return Ok(());
    };
    let input = &p["input"];
    let Some(thread) = input["thread"].as_str().or_else(|| input["session"].as_str()) else {
        return Ok(());
    };
    match host::call(root, "reply_target", json!({"thread":thread})) {
        Ok(target) => private_access(
            target["private"].as_bool() == Some(true),
            target["privateOwner"].as_str(),
            p["deviceId"].as_str(),
        ),
        // A host that predates `reply_target` also predates private threads; an unknown or archived thread is answered
        // by the operation itself.
        Err(error) if error.contains("Unknown host command") || error == "Thread unavailable" => {
            Ok(())
        }
        Err(error) => Err(format!("{operation}: could not check thread access: {error}")),
    }
}
/// What a phone reply turns into once its thread has been looked up.
enum ReplyPlan {
    /// The request id was already delivered (retry after a lost answer): nothing to do.
    Duplicate,
    Dispatch {
        command: &'static str,
        options: LaunchOptions,
    },
}
/// Validates a reply against the narrow thread facts from the host's `reply_target` and picks the host command.
/// Messages are identical to the former snapshot-based check.
fn reply_plan(
    target: &Value,
    mut options: LaunchOptions,
    steer: bool,
    auto_dispatch: Option<bool>,
) -> Result<ReplyPlan, String> {
    let status = target["status"].as_str().unwrap_or("");
    if target["duplicate"].as_bool() == Some(true) && options.request_id.is_some() {
        return Ok(ReplyPlan::Duplicate);
    }
    if target["pending"].as_bool() == Some(true) {
        return Err("This thread needs a decision on your Mac before continuing.".into());
    }
    if options.retry_failed {
        retry_reply_allowed(status)?;
    } else if !can_queue_reply(target["resumable"].as_bool() == Some(true), status) {
        return Err("This conversation cannot be resumed. Start a new thread.".into());
    }
    let command = if options.retry_failed {
        options.queue_if_busy = false;
        "launch"
    } else {
        options.queue_if_busy = true;
        reply_command(status, steer)
    };
    options.auto_dispatch =
        !options.call_model_override && reply_auto_dispatch(command, auto_dispatch);
    Ok(ReplyPlan::Dispatch { command, options })
}
/// `/v1/reply`: look up just this thread (host `reply_target`), validate, dispatch the user's turn.
fn reply(root: &Path, p: &Value) -> Result<Value, String> {
    let reply_arm_started = Instant::now();
    let prompt = text(p, "prompt")?;
    let request_id = text(p, "requestId")?;
    if prompt.len() > 64000 || request_id.len() > 200 {
        return Err("Message is too long".into());
    }
    let mut options = message_options(&p["options"], request_id)?;
    // A reply never starts a thread: the private flag only applies to `/v1/start`.
    options.private = false;
    let thread = p["thread"].as_str().unwrap_or("");
    let target = host::call(
        root,
        "reply_target",
        json!({"thread":thread,"requestId":options.request_id}),
    )
    .map_err(|error| {
        if error.contains("Unknown host command") {
            "reply: the Mac's background host is too old for phone replies. Reopen Freddai on your Mac to update it.".to_string()
        } else {
            error
        }
    })?;
    private_access(
        target["private"].as_bool() == Some(true),
        target["privateOwner"].as_str(),
        p["deviceId"].as_str(),
    )?;
    let status = target["status"].as_str().unwrap_or("").to_string();
    let (command, options) = match reply_plan(
        &target,
        options,
        p["options"]["steer"].as_bool().unwrap_or(false),
        p["options"]["auto_dispatch"].as_bool(),
    )? {
        ReplyPlan::Duplicate => return Ok(Value::Null),
        ReplyPlan::Dispatch { command, options } => (command, options),
    };
    // Voice-call turns: time the validation above and the host call, so the pre-model delay can be split (no text logged).
    let call_turn = prompt.contains("<voice-call>");
    if call_turn {
        crate::voice::call_debug::turn_received(thread, &prompt);
    }
    let validated_ms = reply_arm_started.elapsed().as_millis();
    let host_started = Instant::now();
    let request = json!({"session":thread,"project":target["project"],"existing":thread,"account":null,"prompt":prompt,"options":options});
    // An old-build host still classifies and reserve-holds the owner's Master Chief messages: ask it the way that does neither.
    let result = freddai_core::chief_hold_release::send_if_old_host(root, command, &request)
        .unwrap_or_else(|| host::call(root, command, request))
        .map(|_| Value::Null);
    if call_turn {
        eprintln!("companion.reply.phase ts={} thread={thread} command={command} status_before={status} validate_ms={validated_ms} host_call_ms={} ok={}", epoch_ms(), host_started.elapsed().as_millis(), result.is_ok());
    }
    result
}
/// The saved thread-list preferences (grouping, project order) every snapshot carries.
fn attach_thread_list(root: &Path, result: &mut Value) -> Result<(), String> {
    if let Ok(bytes) = fs::read(root.join("companion/thread-list.json")) {
        if let Ok(settings) = serde_json::from_slice::<ThreadListSettings>(&bytes) {
            result["threadList"] = json!(settings);
        }
    }
    if let Some(order) = crate::thread_list_settings::project_order(root)? {
        if !result["threadList"].is_object() {
            result["threadList"] = json!({});
        }
        result["threadList"]["projectOrder"] = json!(order);
    }
    Ok(())
}
/// Most threads one synced request may name as open or held: a bound on what a phone can ask the host to load.
const SYNC_MAX_THREADS: usize = 64;
fn id_list(p: &Value, key: &str) -> Result<Option<Vec<String>>, String> {
    let Some(value) = p.get(key).filter(|v| !v.is_null()) else {
        return Ok(None);
    };
    let ids = value
        .as_array()
        .filter(|a| a.len() <= SYNC_MAX_THREADS && a.iter().all(Value::is_string))
        .ok_or_else(|| format!("Invalid {key}: expected at most {SYNC_MAX_THREADS} thread ids"))?;
    let mut out: Vec<String> = Vec::new();
    for id in ids.iter().filter_map(Value::as_str) {
        if !out.iter().any(|o| o == id) {
            out.push(id.to_owned());
        }
    }
    Ok(Some(out))
}
/// Fingerprint of what per-thread fields (`canReply`, `provider`) derive from the agent accounts. A delta only re-sends changed
/// threads, so when this differs from the phone's copy the answer is a full snapshot.
fn accounts_key(accounts: &[freddai_core::runtime::Account]) -> String {
    use sha2::{Digest, Sha256};
    let mut hash = Sha256::new();
    for a in accounts {
        hash.update([a.disabled as u8]);
        hash.update(a.id.as_bytes());
        hash.update([0]);
        hash.update(a.provider.as_bytes());
        hash.update([1]);
    }
    format!("{:x}", hash.finalize())[..16].to_owned()
}
static LAST_ACCOUNTS: Mutex<
    Option<std::collections::HashMap<PathBuf, Vec<freddai_core::runtime::Account>>>,
> = Mutex::new(None);
/// The Mac-side parts of a snapshot that do not come from the host's revisioned database: sent on every kind of response, `unchanged` included.
fn attach_ambient(
    root: &Path,
    result: &mut Value,
    accounts: Option<&[freddai_core::runtime::Account]>,
) -> Result<(), String> {
    attach_thread_list(root, result)?;
    let known = match accounts {
        Some(accounts) => {
            if let Ok(mut cache) = LAST_ACCOUNTS.lock() {
                cache
                    .get_or_insert_with(Default::default)
                    .insert(root.to_path_buf(), accounts.to_vec());
            }
            Some(accounts.to_vec())
        }
        None => LAST_ACCOUNTS
            .lock()
            .ok()
            .and_then(|c| c.as_ref()?.get(root).cloned()),
    };
    if let Some(accounts) = known {
        result["productUsage"] = companion_product_usage_for(root, &accounts);
    }
    result["canReorderProjects"] = json!(true);
    if let Ok(status) = host::call(root, "whatsapp_control", json!({"action":"status"})) {
        result["whatsapp"] =
            json!({"state":status["state"],"number":status["number"],"error":status["error"]});
    }
    let capabilities = crate::companion_operations::host_capabilities(root);
    if !capabilities.is_null() {
        result["hostCapabilities"] = capabilities;
    }
    Ok(())
}
/// Synced snapshot protocol (request carries a numeric `revision`).
///
/// Request: `{revision, hostId?, openThreads?, thread?, loadedThreads?, accountsKey?}`.
/// Response: the usual companion snapshot plus `sync: {kind: unchanged|delta|full, revision, hostId, accountsKey}`.
/// * `unchanged`: only `sync` and the ambient fields (thread list settings, usage, capabilities, WhatsApp).
/// * `delta`: `threads` holds only the changed threads, `threadIds` every thread in display order, `messageIds`
///   (open threads whose changed messages are sent) lists the full ordered ids so the phone can merge, and every other
///   top-level field is sent in full. `queueByThread` is sent on every non-unchanged response: queues live in the host's
///   database next to, not inside, the sessions, so a queue change does not mark its thread changed.
/// * `full`: every thread; the phone replaces its state.
fn synced_snapshot(root: &Path, p: &Value) -> Result<Value, String> {
    let mut revision = p["revision"].as_u64().unwrap_or(0);
    let mut host_id = p["hostId"].as_str();
    let mut open = id_list(p, "openThreads")?.unwrap_or_default();
    if let Some(thread) = p["thread"].as_str() {
        if !open.iter().any(|o| o == thread) {
            open.push(thread.to_owned());
        }
    }
    let loaded = id_list(p, "loadedThreads")?;
    let viewer = p["deviceId"].as_str();
    let client_key = p["accountsKey"].as_str();
    let mut attempt = 0;
    loop {
        let mut raw = host::call(
            root,
            "snapshot_since",
            json!({"revision":revision,"hostId":host_id,"openThreads":open,"loadedThreads":loaded}),
        )?;
        let current = raw["revision"]
            .as_u64()
            .ok_or("Host snapshot_since reply has no revision")?;
        let host = raw["hostId"]
            .as_str()
            .ok_or("Host snapshot_since reply has no hostId")?
            .to_owned();
        if raw["unchanged"] == true {
            let mut result = json!({"sync":{"kind":"unchanged","revision":current,"hostId":host}});
            attach_ambient(root, &mut result, None)?;
            return Ok(result);
        }
        // An older host sends no `phoneSessionIds`; it cannot say which unchanged threads the phone shows, so answer in full.
        if !raw["full"].as_bool().unwrap_or(true)
            && !raw["phoneSessionIds"].is_array()
            && attempt == 0
        {
            eprintln!("ev=companion.snapshot.resync reason=host_without_phone_session_ids revision={revision}");
            attempt += 1;
            revision = 0;
            host_id = None;
            continue;
        }
        let full = raw["full"].as_bool().unwrap_or(true) || !raw["sessionIds"].is_array();
        let session_ids: Vec<String> = raw["phoneSessionIds"]
            .as_array()
            .map(|a| {
                a.iter()
                    .filter_map(|v| v.as_str().map(str::to_owned))
                    .collect()
            })
            .unwrap_or_default();
        // Private threads this device may not see are dropped from the display order (they stay in the host's ids).
        let private_owners = raw["privateOwners"].take();
        let session_ids: Vec<String> = session_ids
            .into_iter()
            .filter(|id| match private_owners.get(id.as_str()) {
                Some(owner) => private_access(true, owner.as_str(), viewer).is_ok(),
                None => true,
            })
            .collect();
        let message_ids = raw["messageIds"].take();
        // Open transcripts keep the host's original JSON (tool previews and paging fields); the typed copy needs no messages.
        let mut open_rows = std::collections::HashMap::<String, (Value, Value)>::new();
        let mut changed = std::collections::HashSet::<String>::new();
        if let Some(sessions) = raw["sessions"].as_array_mut() {
            for session in sessions {
                let id = session["id"].as_str().unwrap_or("").to_owned();
                let messages = session["messages"].take();
                if open.contains(&id) {
                    open_rows.insert(id.clone(), (messages, session["historyBefore"].take()));
                }
                session["messages"] = json!([]);
                changed.insert(id);
            }
        }
        let mut db: Database =
            serde_json::from_value(raw).map_err(|e| format!("Invalid host snapshot: {e}"))?;
        apply_account_order(root, &mut db);
        let key = accounts_key(&db.accounts);
        if !full && client_key != Some(key.as_str()) && attempt == 0 {
            eprintln!("ev=companion.snapshot.resync reason=accounts_changed revision={revision}");
            attempt += 1;
            revision = 0;
            host_id = None;
            continue;
        }
        let open_refs: Vec<&str> = open.iter().map(String::as_str).collect();
        let mut result = project_snapshot_open_for(&db, &open_refs, true, viewer);
        let mut row_ids = Vec::<String>::new();
        if let Some(rows) = result["threads"].as_array_mut() {
            for row in rows {
                let id = row["id"].as_str().unwrap_or("").to_owned();
                if let Some((messages, before)) = open_rows.remove(&id) {
                    row["messages"] = messages;
                    row["historyBefore"] = before;
                }
                row_ids.push(id);
            }
        }
        // Display order: exactly the threads a fresh full snapshot has rows for. The host lists them (`phoneSessionIds`,
        // same predicate as the projection above); a changed thread the projection dropped is also skipped, as a guard.
        let ids: Vec<String> = if full {
            row_ids
        } else {
            let shown: std::collections::HashSet<&String> = row_ids.iter().collect();
            session_ids
                .into_iter()
                .filter(|id| !changed.contains(id) || shown.contains(id))
                .collect()
        };
        result["threadIds"] = json!(ids);
        let mut queues = serde_json::Map::new();
        for q in db
            .queues
            .iter()
            .filter(|q| !q.messages.is_empty() || q.error.is_some() || q.notice.is_some())
        {
            queues.insert(q.session.clone(), json!({
                "queue":q.messages.iter().map(|m|json!({"id":m.id,"prompt":m.prompt,"attachments":m.options.attachments.len(),"dispatch":m.dispatch})).collect::<Vec<_>>(),
                "queued":q.messages.iter().filter(|m| !m.id.starts_with(freddai_core::commander_autonomy::WAKE_ID_PREFIX)).count(),
                "queuePaused":q.paused && q.messages.iter().any(|m| !m.id.starts_with(freddai_core::commander_autonomy::WAKE_ID_PREFIX)),
                "queuePauseReason":q.pause_reason.clone(),
                "queueNotice":q.notice.clone(),
                "queueError":q.error.clone(),
            }));
        }
        result["queueByThread"] = Value::Object(queues);
        if !full && message_ids.is_object() {
            result["messageIds"] = message_ids;
        }
        result["sync"] = json!({"kind":if full {"full"} else {"delta"},"revision":current,"hostId":host,"accountsKey":key});
        attach_ambient(root, &mut result, Some(&db.accounts))?;
        return Ok(result);
    }
}
/// Entry point for every phone route. Snapshot requests are timed and logged here (one `ev=companion.snapshot` line each);
/// a request carrying a numeric `revision` speaks the synced protocol, anything else gets today's full snapshot.
pub(crate) fn dispatch(root: &Path, route: &str, p: Value) -> Result<Value, String> {
    if route != "/v1/snapshot" {
        return dispatch_routes(root, route, p);
    }
    let started = Instant::now();
    let result = if p["revision"].is_u64() {
        synced_snapshot(root, &p)
    } else {
        dispatch_routes(root, route, p)
    };
    let ms = started.elapsed().as_millis();
    match &result {
        Ok(value) => {
            let kind = value["sync"]["kind"].as_str().unwrap_or("legacy_full");
            let bytes = serde_json::to_vec(value).map(|b| b.len()).unwrap_or(0);
            let sessions = value["threads"].as_array().map_or(0, Vec::len);
            let total = value["threadIds"].as_array().map_or(sessions, Vec::len);
            // The server cannot tell LAN from relay: the phone logs `ev=companion.request path=...` for that.
            eprintln!("ev=companion.snapshot kind={kind} bytes={bytes} sessions={sessions} total={total} ms={ms} path=-");
        }
        Err(error) => eprintln!(
            "ev=companion.snapshot kind=error bytes=0 sessions=0 ms={ms} path=- error={}",
            error
                .replace(['\n', '\r'], " ")
                .chars()
                .take(300)
                .collect::<String>()
        ),
    }
    result
}
fn dispatch_routes(root: &Path, route: &str, p: Value) -> Result<Value, String> {
    if route == "/v1/composer"
        && p["operation"]
            .as_str()
            .is_some_and(crate::companion_operations::is_desktop_only)
    {
        return Err("desktop-only operation".into());
    }
    if route == "/v1/composer"
        && p["operation"].as_str().is_some_and(|o| {
            o.starts_with("scout_") || o.starts_with("openrouter_") || o.starts_with("connectors_")
        })
    {
        return companion_scout(
            root,
            p["operation"].as_str().unwrap_or(""),
            p["input"].clone(),
        );
    }
    if route == "/v1/composer" {
        private_composer_guard(root, &p)?;
    }
    if route == "/v1/composer" && p["operation"] == "thread_history" {
        // The host checks that a private thread belongs to this device (`viewer`), in the same call.
        let mut input = p["input"].clone();
        if let (Some(object), Some(device)) = (input.as_object_mut(), p["deviceId"].as_str()) {
            object.insert("viewer".into(), json!(device));
        }
        return companion_history(root, input);
    }
    if route == "/v1/composer" && p["operation"] == "call_prewarm" {
        return call_prewarm(
            &p["input"],
            &|| {
                crate::voice::transcribe::touch_phone_call();
            },
            &|| crate::voice::prewarm_call(root, "phone"),
        );
    }
    if route == "/v1/composer" && p["operation"] == "thread_reply" {
        return thread_reply(&p["input"], &|input| {
            host::call(root, "thread_reply_state", input)
        });
    }
    if route == "/v1/composer"
        && matches!(
            p["operation"].as_str(),
            Some(
                "tool_text"
                    | "thread_message"
                    | "commander_settings_get"
                    | "commander_settings_save"
                    | "commander_token_maxing_get"
                    | "commander_token_maxing_save"
                    | "generated_file"
                    | "vanity_stats"
                    | "day_summary"
                    | "summarize_day"
                    | "save_schedule"
                    | "schedule_action"
                    | "google_capability"
                    | "gmail_cards_capability"
                    | "gmail_card_message"
                    | "gmail_card_draft_get"
                    | "gmail_card_draft_save"
                    | "gmail_card_draft_send"
                    | "google_accounts"
                    | "google_disconnect"
                    | "google_triggers"
                    | "google_trigger_save"
                    | "google_trigger_delete"
                    | "email_followups_status"
                    | "commander_state"
                    | "commander_proposals"
                    | "commander_proposal_respond"
                    | "commander_todos"
                    | "commander_todo_save"
                    | "commander_notes"
                    | "commander_note_read"
                    | "commander_note_write"
                    | "commander_note_delete"
                    | "manager_ensure"
                    | "commander_activity"
                    | "commander_profile"
                    | "commander_profile_save"
                    | "commander_revision_restore"
                    | "vault_list"
                    | "vault_operations"
                    | "vault_handoffs"
                    | "vault_handoff_resolve"
                    | "boards_list"
                    | "boards_get"
                    | "boards_refresh"
                    | "boards_action"
                    | "boards_data"
                    | "boards_set_scope"
                    | "pages_list"
                    | "pages_get"
                    | "pages_refresh"
                    | "pages_action"
            )
        )
    {
        let operation = text(&p, "operation")?;
        if operation == "google_capability" {
            return Ok(crate::companion_operations::google_capability(&host::call(
                root,
                "hello",
                json!({}),
            )?));
        }
        if operation == "gmail_cards_capability" {
            return Ok(crate::companion_operations::gmail_cards_capability(
                &host::call(root, "hello", json!({}))?,
            ));
        }
        let mut input = p["input"].clone();
        if operation == "save_schedule" {
            input = guard_schedule_save(root, input)?;
        }
        let result = host::call(root, operation, input);
        freddai_core::chief_hold_release::notify_failed_approval_if_old_host(root, operation, &result);
        let mut result = result?;
        // The companion snapshot never exposes filesystem paths.
        // get_mut, never IndexMut: `result["project"]` on a null result (project without a manager yet) would turn it into `{"project":null}`, a state with no status that crashed the phone UI.
        if operation == "commander_state" {
            if let Some(project) = result.get_mut("project").and_then(Value::as_object_mut) {
                project.remove("path");
            }
        }
        return Ok(result);
    }
    if route == "/v1/composer" && p["operation"] == "upload" {
        return upload(root, &p["input"]);
    }
    #[cfg(target_os = "macos")]
    if route == "/v1/composer" {
        if let Some(op) = p["operation"]
            .as_str()
            .filter(|o| crate::show_and_tell::companion::is_operation(o))
        {
            return crate::show_and_tell::companion::call(root, op, &p["input"]);
        }
    }
    // Speech synthesis for satellites: answered by the headless local-TTS supervisor of this process (errors are `local_voice:<code>: <message>`).
    if route == "/v1/composer" && p["operation"] == "local_speech" {
        return crate::voice::local_tts::local_speech(root, &p["input"]);
    }
    if route == "/v1/composer" && p["operation"] == "voice_connection" {
        return crate::voice::connections::call(
            root,
            p["input"]["operation"].as_str().unwrap_or(""),
            &p["input"]["input"],
        );
    }
    if route == "/v1/composer" && matches!(p["operation"].as_str(), Some("voice" | "transcribe")) {
        return voice_composer(root, &p);
    }
    // Network details only (hardware MACs, IPs, broadcast); no thread, account or project data.
    if route == "/v1/wake" {
        return crate::wake::mac::collect().map(|w| json!(w));
    }
    // A reply only needs one thread's status: never load a full snapshot (~3 MB, 100-150 ms) for it.
    if route == "/v1/reply" {
        return reply(root, &p);
    }
    let scoped = route != "/v1/snapshot" || p["scoped"].as_bool().unwrap_or(false);
    let thread = if route == "/v1/snapshot" {
        p["thread"].as_str()
    } else {
        None
    };
    let paged = route == "/v1/snapshot" && p["paged"].as_bool().unwrap_or(false);
    let mut history_page = Value::Null;
    let mut whatsapp = Value::Null;
    let (db, supports_workspaces, supports_pins, inlining) = if paged {
        let mut value = paged_host_snapshot(root, thread)?;
        whatsapp = value["whatsapp"].take();
        history_page = value["historyPage"].take();
        let mut db: Database = serde_json::from_value(value).map_err(|e| e.to_string())?;
        apply_account_order(root, &mut db);
        (db, true, true, Inlining::default())
    } else {
        snapshot(root, scoped, thread)?
    };
    if route == "/v1/composer" {
        if p["operation"] == "save_workspaces" && !supports_workspaces {
            return Err("The background host needs an update before editing workspaces. Let active work finish and reopen Freddai on your Mac.".into());
        }
        return composer(root, &db, &p);
    }
    if route == "/v1/snapshot" {
        let mut result = project_snapshot_selection_for(
            &db,
            p["thread"].as_str(),
            p["scoped"].as_bool().unwrap_or(false),
            p["deviceId"].as_str(),
        );
        restore_elided(&mut result, thread, &inlining.elided);
        if !paged && scoped && inlining.inlined > 0 {
            // Last line of defense: whatever the content, never hand the relay more than it accepts.
            let bytes = serde_json::to_vec(&result).map(|b| b.len()).unwrap_or(0);
            if bytes > SNAPSHOT_OVERSIZE_BYTES {
                eprintln!(
                    "WARN ev=companion.snapshot.oversize bytes={bytes} thread={}",
                    thread.unwrap_or("-")
                );
                let (bare, _, _, rebuilt) = snapshot_with_budget(root, scoped, thread, 0)?;
                result = project_snapshot_selection_for(&bare, p["thread"].as_str(), true, p["deviceId"].as_str());
                restore_elided(&mut result, thread, &rebuilt.elided);
            }
        }
        if paged {
            if let Some(row) = result["threads"]
                .as_array_mut()
                .and_then(|rows| rows.iter_mut().find(|row| row["id"].as_str() == thread))
            {
                row["messages"] = history_page["messages"].take();
                row["historyBefore"] = history_page["before"].take();
            }
        }
        if !whatsapp.is_null() {
            result["whatsapp"] = whatsapp;
        }
        if !supports_workspaces {
            result.as_object_mut().unwrap().remove("workspaces");
        }
        if !supports_pins {
            for thread in result["threads"].as_array_mut().unwrap() {
                thread.as_object_mut().unwrap().remove("pinned");
            }
        }
        attach_thread_list(root, &mut result)?;
        result["productUsage"] = companion_product_usage(root, &db);
        result["canReorderProjects"] = json!(true);
        // Gates UI on what the running host (not this app build) supports; omitted when the host cannot be asked.
        let capabilities = crate::companion_operations::host_capabilities(root);
        if !capabilities.is_null() {
            result["hostCapabilities"] = capabilities;
        }
        return Ok(result);
    }
    if route == "/v1/action" {
        let thread = text(&p, "thread")?;
        let session = db
            .sessions
            .iter()
            .find(|s| {
                s.id == thread && !s.archived && s.deleted_at.is_none() && s.status != "archived"
            })
            .ok_or("Thread unavailable")?;
        private_access(
            session.private,
            session.private_owner.as_deref(),
            p["deviceId"].as_str(),
        )?;
        let action = text(&p, "action")?;
        if ![
            "stop",
            "archive",
            "delete",
            "pin",
            "unpin",
            "clear_status",
            "rename",
            "purge",
        ]
        .contains(&action)
        {
            return Err("Unknown thread action".into());
        }
        // `purge` closes a private thread for good; it is accepted for nothing else (the ownership check above
        // already refused every other device). Archiving or deleting a private thread would keep its content.
        if action == "purge" && !session.private {
            return Err("Only a private thread can be closed this way".into());
        }
        if session.private && matches!(action, "archive" | "delete") {
            return Err("Close a private thread to remove it".into());
        }
        if action == "rename" {
            let title = p["title"].as_str().map(str::trim).unwrap_or("");
            if title.is_empty() {
                return Err("Rename failed: `title` is required and cannot be empty".into());
            }
            if title.chars().count() > 200 {
                return Err("Rename failed: `title` must be 200 characters or fewer".into());
            }
            return host::call(
                root,
                "rename_session",
                json!({"session":thread,"title":title}),
            );
        }
        if matches!(action, "pin" | "unpin") && !supports_pins {
            return Err("The background host needs an update before pinning threads. Let active work finish and reopen Freddai on your Mac.".into());
        }
        let busy = matches!(session.status.as_str(), "starting" | "running" | "waiting");
        if action == "stop" && !busy {
            return Err("Thread is not running".into());
        }
        if action == "archive" && busy {
            return Err("Stop this thread before archiving it".into());
        }
        return if action == "stop" {
            host::call(root, "stop", json!({"session":thread}))
        } else {
            host::call(
                root,
                "thread_action",
                json!({"session":thread,"action":action,"project":null}),
            )
        };
    }
    if route == "/v1/read" {
        // Read cursors only: no thread content, no status change. Same max-merge host ops as the desktop.
        if p["cursors"].is_object() {
            let cursors = p["cursors"].as_object().unwrap();
            if cursors.len() > 5000 {
                return Err("Too many read cursors".into());
            }
            return host::call(root, "merge_read", json!({"cursors":p["cursors"]}));
        }
        let thread = text(&p, "thread")?;
        let at = p["at"].as_u64().ok_or("Missing read cursor")?;
        return host::call(root, "mark_read", json!({"thread":thread,"at":at}));
    }
    if route == "/v1/dismiss-callbacks" {
        // Dismissed update-card ids for one thread; same host op as the desktop. Validation errors name the field.
        let thread = text(&p, "thread").map_err(|_| "thread: expected a thread id string".to_string())?;
        let ids = p["ids"]
            .as_array()
            .ok_or("ids: expected an array of strings")?;
        if ids.len() > 5000 {
            return Err("ids: at most 5000 ids per call".into());
        }
        if ids.iter().any(|v| !v.is_string()) {
            return Err("ids: every id must be a string".into());
        }
        return host::call(root, "dismiss_callbacks", json!({"thread":thread,"ids":p["ids"]}));
    }
    if route == "/v1/respond" {
        let thread = text(&p, "thread")?;
        let session = db
            .sessions
            .iter()
            .find(|s| s.id == thread && !s.archived && s.deleted_at.is_none())
            .ok_or("Thread unavailable")?;
        private_access(
            session.private,
            session.private_owner.as_deref(),
            p["deviceId"].as_str(),
        )?;
        let request_id = text(&p, "requestId")?;
        let allow = p["allow"].as_bool().ok_or("Missing decision")?;
        // `via` lets the host refuse the phone for requests raised by a Scout thread that read email: only the desktop window may answer those.
        let mut payload = json!({"session":thread,"requestId":request_id,"allow":allow,"answers":p["answers"],"via":"companion"});
        if p["scope"] == "session" {
            payload["scope"] = json!("session");
        }
        return host::call(root, "respond", payload);
    }
    if route == "/v1/permission_mode" {
        let thread = text(&p, "thread")?;
        let session = db
            .sessions
            .iter()
            .find(|s| s.id == thread && !s.archived && s.deleted_at.is_none())
            .ok_or("Thread unavailable")?;
        private_access(
            session.private,
            session.private_owner.as_deref(),
            p["deviceId"].as_str(),
        )?;
        let mode = match p["mode"].as_str() {
            Some(m @ ("ask" | "bypass")) => m,
            _ => return Err("`mode` must be \"ask\" or \"bypass\"".into()),
        };
        return host::call(
            root,
            "set_permission_mode",
            json!({"session":thread,"mode":mode}),
        );
    }
    let prompt = text(&p, "prompt")?;
    let request_id = text(&p, "requestId")?;
    if prompt.len() > 64000 || request_id.len() > 200 {
        return Err("Message is too long".into());
    }
    let options = message_options(&p["options"], request_id)?;
    match route {
        "/v1/start" => {
            let project = db
                .projects
                .iter()
                .find(|x| Some(x.id.as_str()) == p["project"].as_str())
                .ok_or("Project not found")?;
            let account = resolve(&db, project, p["assistant"].as_str().map(str::to_owned))?;
            // The phone names the project's default too, so only another agent is a choice made by hand.
            let by_default = resolve(&db, project, None).is_ok_and(|default| default == account);
            let provider = &db
                .accounts
                .iter()
                .find(|a| a.id == account)
                .ok_or("Account not found")?
                .provider;
            let mut options = new_thread_options(provider, db.preferences.use_worktree, options);
            options.auto_agent = by_default;
            options.agent_manual = !by_default;
            if options.private {
                // The owner is the authenticated calling device, never a value the phone sent.
                options.private_owner = Some(
                    p["deviceId"]
                        .as_str()
                        .ok_or("A private thread needs a paired device")?
                        .to_owned(),
                );
                options.worktree = false;
            }
            crate::companion_operations::launch_checked(
                root,
                json!({"project":project.id,"account":account,"prompt":prompt,"existing":null,"options":options}),
            )
        }
        _ => Err("Unknown companion operation".into()),
    }
}
#[cfg(test)]
fn authorized(value: &[u8], token: &[u8]) -> bool {
    value.len() == token.len() && bool::from(value.ct_eq(token))
}
pub fn start(root: PathBuf) -> Result<bool, String> {
    let dir = root.join("companion");
    if !dir.join("server.crt").exists() {
        return Ok(false);
    } // Disabled until explicit provisioning.
    let lock = fs::OpenOptions::new()
        .create(true)
        .truncate(false)
        .read(true)
        .write(true)
        .open(dir.join("listener.lock"))
        .map_err(|e| e.to_string())?;
    match lock.try_lock_exclusive() {
        Ok(()) => {}
        Err(e) if e.kind() == std::io::ErrorKind::WouldBlock => return Ok(false),
        Err(e) => return Err(e.to_string()),
    }
    let lock = Arc::new(lock);
    #[cfg(unix)]
    install_signal_logging();
    // Record build identity so a newer desktop can replace this process after an app update.
    let identity = std::env::current_exe()
        .map(|e| build_identity(&e))
        .map_err(|e| e.to_string())?;
    fs::write(
        dir.join("server.identity"),
        json!({"pid":std::process::id(),"identity":identity}).to_string(),
    )
    .map_err(|e| e.to_string())?;
    eprintln!(
        "companion_server.started pid={} identity={identity:?}",
        std::process::id()
    );
    // Opt-in Tailscale transport: make server.crt cover this Mac's tailnet IP before it is loaded below.
    crate::companion_tailscale::prepare(&root);
    crate::companion_tailscale::watch(root.clone());
    let server = Server::https(
        format!("0.0.0.0:{PORT}"),
        SslConfig {
            certificate: fs::read(dir.join("server.crt")).map_err(|e| e.to_string())?,
            private_key: fs::read(dir.join("server.key")).map_err(|e| e.to_string())?,
        },
    )
    .map_err(|e| format!("Cannot start companion connection: {e}"))?;
    let server = Arc::new(server);
    // Serialize dispatch so concurrent retries cannot race across snapshot/launch.
    let gate = Arc::new(Mutex::new(()));
    crate::companion_relay::start(root.clone(), gate.clone());
    // A parked `thread_reply` long poll holds a worker, so keep spare workers for snapshots and uploads.
    for _ in 0..8 {
        let server = server.clone();
        let root = root.clone();
        let gate = gate.clone();
        let lock = lock.clone();
        std::thread::spawn(move || {
            let _lock = lock;
            loop {
                let Some(mut req) = server.recv_timeout(Duration::from_secs(5)).ok().flatten()
                else {
                    continue;
                };
                let auth = req
                    .headers()
                    .iter()
                    .find(|h| h.field.equiv("Authorization"))
                    .map(|h| h.value.as_str())
                    .unwrap_or("");
                let auth = auth.to_string();
                let route = req.url().to_string();
                let started = Instant::now();
                let mut reason = String::new();
                let pairing = ["/v1/pair/request", "/v1/pair/claim"].contains(&route.as_str());
                let (mut status, result) = if req.method() != &Method::Post
                    || !(pairing
                        || [
                            "/v1/snapshot",
                            "/v1/start",
                            "/v1/reply",
                            "/v1/respond",
                            "/v1/permission_mode",
                            "/v1/action",
                            "/v1/composer",
                            "/v1/read",
                            "/v1/dismiss-callbacks",
                            "/v1/wake",
                            "/v1/desktop",
                        ]
                        .contains(&route.as_str()))
                {
                    reason = "unknown route or method".into();
                    (404, Err("Unknown companion operation".into()))
                } else if !pairing
                    && crate::companion_pairing::device(&root, &auth)
                        .ok()
                        .flatten()
                        .is_none()
                {
                    reason = "auth failure: no paired device matches the bearer token".into();
                    (
                        401,
                        Err("Device is not authorized. Pair this iPhone in Mac settings.".into()),
                    )
                } else {
                    let reading = Instant::now();
                    let mut body = Vec::new();
                    let result = req
                        .as_reader()
                        .take(body_limit(&route) + 1)
                        .read_to_end(&mut body);
                    let read_done = Instant::now();
                    if result.is_err() || body.len() as u64 > body_limit(&route) {
                        reason = "request body unreadable or over limit".into();
                        (413, Err("Request is too large".into()))
                    } else {
                        // preview_open may spend seconds dialing the relay, so it must not hold the global gate; it only reads state.
                        // thread_reply is a long poll; transcribe and upload touch only their own upload id (and the engine's own lock).
                        let preview = route == "/v1/composer"
                            && serde_json::from_slice::<Value>(&body).is_ok_and(|p| {
                                is_ungated_composer_operation(p["operation"].as_str())
                            });
                        // /v1/desktop commands (git push, terminal polls...) may be slow and must not stall snapshot polls.
                        let caught = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
                            serde_json::from_slice(&body)
                                .map_err(|_| "Invalid request".to_string())
                                .and_then(|p| match route.as_str() {
                                    "/v1/pair/request" => {
                                        crate::companion_pairing::request(&root, &p)
                                    }
                                    "/v1/pair/claim" => crate::companion_pairing::claim(&root, &p),
                                    _ => {
                                        let Some(device) =
                                            crate::companion_pairing::device(&root, &auth)?
                                        else {
                                            return Err("Device revoked".into());
                                        };
                                        let label = p["command"]
                                            .as_str()
                                            .or_else(|| p["operation"].as_str())
                                            .unwrap_or(route.as_str())
                                            .to_string();
                                        // The global gate is taken per attempt so it is free while waiting for a swapped host.
                                        with_host_wait(&label, &HOST_WAIT_DELAYS_MS, || {
                                            let waiting = Instant::now();
                                            let lock = (!preview && route != "/v1/desktop")
                                                .then(|| gate.lock().unwrap());
                                            let entered = Instant::now();
                                            let result = dispatch_for_device(&root, &device, &route, p.clone());
                                            drop(lock);
                                            if matches!(route.as_str(), "/v1/reply" | "/v1/start")
                                                && p["prompt"].as_str().is_some_and(|v| v.contains("<voice-call>")) {
                                                eprintln!("ev=call_wire.mac ts={} body_bytes={} before_read_us={} body_read_us={} parse_auth_to_gate_us={} gate_us={} dispatch_us={} ok={}",
                                                    epoch_ms(), body.len(), reading.duration_since(started).as_micros(),
                                                    read_done.duration_since(reading).as_micros(),
                                                    waiting.duration_since(read_done).as_micros(),
                                                    entered.duration_since(waiting).as_micros(), entered.elapsed().as_micros(), result.is_ok());
                                            }
                                            result
                                        })
                                    }
                                })
                        }));
                        let mut panicked = false;
                        let result = caught.unwrap_or_else(|_| {
                            panicked = true;
                            reason = "panic while handling request".into();
                            Err("Companion server error. Check the Freddai log on your Mac.".into())
                        });
                        match result {
                            Ok(v) => (200, Ok(v)),
                            Err(e) => {
                                if reason.is_empty() {
                                    reason = e.clone();
                                }
                                (if panicked { 500 } else { 400 }, Err(e))
                            }
                        }
                    }
                };
                let payload = match result {
                    Ok(v) => {
                        let (relay, tailscale) = crate::companion_pairing::edit(&root, |r| {
                            Ok((r.relay.clone(), r.tailscale))
                        })
                        .unwrap_or((None, false));
                        json!({"result":v,"relay":relay,"tailscale":crate::companion_tailscale::advertised(tailscale)})
                    }
                    Err(e) => json!({"error":e}),
                };
                let text = match serde_json::to_string(&payload) {
                    Ok(t) => t,
                    Err(e) => {
                        reason = format!("serialization failure: {e}");
                        status = 500;
                        json!({"error":"Companion server could not encode the response."})
                            .to_string()
                    }
                };
                eprintln!("companion.server.request ts={} op={route} status={status} response_bytes={} duration_ms={} reason={reason:?}",epoch_ms(),text.len(),started.elapsed().as_millis());
                let response = Response::from_string(text)
                    .with_status_code(StatusCode(status))
                    .with_header(Header::from_bytes("Content-Type", "application/json").unwrap())
                    .with_header(Header::from_bytes("Cache-Control", "no-store").unwrap());
                let delivered = req.respond(response);
                eprintln!("companion.server.delivery op={route} scoped={} elapsed_ms={} delivered={} error={:?}",route=="/v1/snapshot" && payload["result"]["threads"].as_array().is_some_and(|threads|threads.iter().any(|t|t["messagesLoaded"]==false)),started.elapsed().as_millis(),delivered.is_ok(),delivered.err().map(|e|e.to_string()));
            }
        });
    }
    Ok(true)
}
/// Identity of one installed build: version plus the resolved binary path, size and mtime.
/// The desktop caches binaries under a content-hash name, so this changes on every new build.
pub fn build_identity(binary: &Path) -> String {
    let real = fs::canonicalize(binary).unwrap_or_else(|_| binary.to_path_buf());
    let meta = fs::metadata(&real).ok();
    let mtime = meta
        .as_ref()
        .and_then(|m| m.modified().ok())
        .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
        .map(|d| d.as_secs())
        .unwrap_or(0);
    format!(
        "{}|{}|{}|{}",
        env!("CARGO_PKG_VERSION"),
        real.display(),
        meta.map(|m| m.len()).unwrap_or(0),
        mtime
    )
}
#[derive(Debug, PartialEq)]
enum ServerState {
    Current,
    Stale { pid: Option<u32>, old: String },
}
/// Decides whether a running server (lock held) must be replaced. `recorded` is (pid, identity)
/// from server.identity; None means a server that predates identity recording.
fn server_state(recorded: Option<(u32, String)>, own: &str) -> ServerState {
    match recorded {
        Some((_, id)) if id == own => ServerState::Current,
        Some((pid, id)) => ServerState::Stale {
            pid: Some(pid),
            old: id,
        },
        None => ServerState::Stale {
            pid: None,
            old: "unrecorded (pre-identity build)".into(),
        },
    }
}
fn lock_held(path: &Path) -> bool {
    let Ok(f) = fs::OpenOptions::new()
        .create(true)
        .truncate(false)
        .read(true)
        .write(true)
        .open(path)
    else {
        return false;
    };
    match f.try_lock_exclusive() {
        Ok(()) => {
            let _ = f.unlock();
            false
        }
        Err(_) => true,
    }
}
fn lock_holders(path: &Path) -> Vec<u32> {
    let Ok(out) = std::process::Command::new("/usr/sbin/lsof")
        .arg("-t")
        .arg(path)
        .output()
    else {
        return vec![];
    };
    String::from_utf8_lossy(&out.stdout)
        .lines()
        .filter_map(|l| l.trim().parse().ok())
        .filter(|p| *p != std::process::id())
        .collect()
}
/// The recorded server pid when that process predates the current macOS login session (a WindowServer
/// crash re-logs the user in without ending detached processes, which then lose Keychain access).
/// The pid is only trusted when it actually holds the listener lock; unknown times never count as stale.
fn session_stale_server(lock: &Path, recorded_pid: Option<u32>) -> Option<u32> {
    use crate::login_session::{console_login_started, epoch_ms, predates_login_session, process_started};
    static UNKNOWN_LOGGED: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);
    let pid = recorded_pid?;
    if !lock_holders(lock).contains(&pid) {
        return None;
    }
    let (started, login) = (process_started(pid), console_login_started());
    let (Some(started), Some(login)) = (started, login) else {
        if !UNKNOWN_LOGGED.swap(true, std::sync::atomic::Ordering::SeqCst) {
            eprintln!(
                "companion_session.unknown pid={pid} missing={:?}",
                if started.is_none() { "process_start" } else { "login_start" }
            );
        }
        return None;
    };
    if !predates_login_session(started, login) {
        return None;
    }
    eprintln!(
        "companion_session.stale pid={pid} process_started_ms={} login_started_ms={}",
        epoch_ms(started),
        epoch_ms(login)
    );
    Some(pid)
}
/// The companion server is a stateless HTTP front end over the host socket (agent work runs in the
/// separate `--host` process), so terminating it never interrupts agent turns.
fn replace_stale(dir: &Path, own: &str) {
    let lock = dir.join("listener.lock");
    if !lock_held(&lock) {
        return;
    }
    let recorded = fs::read_to_string(dir.join("server.identity"))
        .ok()
        .and_then(|t| serde_json::from_str::<Value>(&t).ok())
        .and_then(|v| {
            Some((
                v["pid"].as_u64()? as u32,
                v["identity"].as_str()?.to_string(),
            ))
        });
    let state = match server_state(recorded.clone(), own) {
        ServerState::Current => match session_stale_server(&lock, recorded.as_ref().map(|r| r.0)) {
            Some(pid) => ServerState::Stale {
                pid: Some(pid),
                old: "started before the current macOS login session".into(),
            },
            None => return,
        },
        stale => stale,
    };
    let ServerState::Stale { pid, old } = state else {
        return;
    };
    let pids = match pid {
        Some(p) => vec![p],
        None => lock_holders(&lock),
    };
    if pids.is_empty() {
        eprintln!("companion_server.stale_replace_failed reason=\"lock held but holder pid not found\" old={old:?} new={own:?}");
        return;
    }
    eprintln!("companion_server.stale_replacing pids={pids:?} old={old:?} new={own:?}");
    for p in &pids {
        unsafe {
            libc::kill(*p as i32, libc::SIGTERM);
        }
    }
    let deadline = Instant::now() + Duration::from_secs(5);
    while Instant::now() < deadline {
        if !lock_held(&lock) {
            eprintln!("companion_server.stale_replaced pids={pids:?} old={old:?} new={own:?}");
            return;
        }
        std::thread::sleep(Duration::from_millis(100));
    }
    eprintln!("companion_server.stale_replace_failed reason=\"old server still holds lock after SIGTERM and 5s\" pids={pids:?} old={old:?} new={own:?}");
}
/// Spawns one `--companion-server` in its own session (so a GUI quit, group kill or
/// `terminate_old_host` does not take it down) and reaps it, logging how it ended.
/// stderr is inherited: the GUI/host stderr is `~/Library/Logs/Freddai/native.log`.
fn spawn_server(root: &Path, binary: &Path, owner: &'static str) -> Result<u32, String> {
    use std::os::unix::process::CommandExt;
    let mut cmd = std::process::Command::new(binary);
    cmd.arg("--companion-server")
        .arg(root)
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::inherit());
    unsafe {
        cmd.pre_exec(|| {
            if libc::setsid() < 0 {
                Err(std::io::Error::last_os_error())
            } else {
                Ok(())
            }
        });
    }
    let mut child = cmd.spawn().map_err(|e| e.to_string())?;
    let pid = child.id();
    std::thread::spawn(move || {
        use std::os::unix::process::ExitStatusExt;
        match child.wait() {
            Ok(st) => {
                eprintln!("companion_server.exited owner={owner} pid={pid} status={st} code={:?} signal={:?}",st.code(),st.signal());
                // Exit 0 is normal (e.g. the listener lock was already taken by another server).
                if !st.success() {
                    eprintln!(
                        "companion_server.restart_failed owner={owner} reason={:?}",
                        format!("server pid {pid} exited with {st}")
                    );
                }
            }
            Err(e) => eprintln!(
                "companion_server.restart_failed owner={owner} reason={:?}",
                format!("wait on pid {pid} failed: {e}")
            ),
        }
    });
    Ok(pid)
}
pub fn ensure(root: PathBuf, binary: PathBuf) -> Result<(), String> {
    if !root.join("companion/server.crt").exists() {
        return Ok(());
    }
    replace_stale(&root.join("companion"), &build_identity(&binary));
    spawn_server(&root, &binary, "ensure")?;
    Ok(())
}

/// Delay before the next restart attempt after `failures` consecutive unhealthy attempts: 10 s doubling to 5 min.
fn supervise_backoff(failures: u32) -> Duration {
    Duration::from_secs((10u64.saturating_mul(1u64 << failures.min(10))).min(300))
}
/// How long a supervisor waits after seeing the lock free before restarting. It keeps an
/// intentional replace (kill old server, `ensure` spawns the new one) from being raced, and the
/// two owners differ so the later one finds the lock re-taken instead of double-spawning.
fn supervise_grace(owner: &str) -> Duration {
    Duration::from_secs(if owner == "gui" { 7 } else { 5 })
}
/// Blocks until `listener.lock` is free (the kernel wakes the waiter the instant the holder dies),
/// then releases it again so the restarted server can take it. Returns whether it had to wait,
/// i.e. whether a server was running when called.
fn wait_until_lock_free(path: &Path) -> std::io::Result<bool> {
    let f = fs::OpenOptions::new()
        .create(true)
        .truncate(false)
        .read(true)
        .write(true)
        .open(path)?;
    let waited = match f.try_lock_exclusive() {
        Ok(()) => false,
        Err(e) if e.kind() == std::io::ErrorKind::WouldBlock => {
            f.lock_exclusive()?;
            true
        }
        Err(e) => return Err(e),
    };
    f.unlock()?;
    Ok(waited)
}
/// Keeps the companion listener alive: restarts it when it is provisioned but nothing holds
/// `listener.lock`. Event driven: the thread blocks on the lock instead of polling. Spawn only,
/// never replaces a stale server. Safe to run in several processes (host + GUI): the lock is
/// released before any spawn, each owner re-checks it after its own grace period, and a server
/// that finds the lock taken exits 0, so at worst one redundant child starts and quits.
pub fn supervise(root: PathBuf, binary: PathBuf, owner: &'static str) {
    std::thread::spawn(move || {
        let dir = root.join("companion");
        let (mut failures, mut not_before) = (0u32, Instant::now());
        loop {
            // Not provisioned yet (certificate is created by pairing): nothing to supervise, check slowly.
            if !dir.join("server.crt").exists() {
                std::thread::sleep(Duration::from_secs(30));
                continue;
            }
            match wait_until_lock_free(&dir.join("listener.lock")) {
                Ok(true) => failures = 0,
                Ok(false) => {}
                Err(e) => {
                    eprintln!(
                        "companion_server.watch_failed owner={owner} reason={:?}",
                        e.to_string()
                    );
                    std::thread::sleep(Duration::from_secs(30));
                    continue;
                }
            }
            std::thread::sleep(supervise_grace(owner));
            if !dir.join("server.crt").exists() || lock_held(&dir.join("listener.lock")) {
                continue;
            }
            let wait = not_before.saturating_duration_since(Instant::now());
            if !wait.is_zero() {
                std::thread::sleep(wait);
                if lock_held(&dir.join("listener.lock")) {
                    continue;
                }
            }
            let recorded = fs::read_to_string(dir.join("server.identity"))
                .ok()
                .and_then(|t| serde_json::from_str::<Value>(&t).ok());
            let last_pid = recorded
                .as_ref()
                .and_then(|v| v["pid"].as_u64())
                .map(|p| p.to_string())
                .unwrap_or_else(|| "unknown".into());
            let last_identity = recorded
                .as_ref()
                .and_then(|v| v["identity"].as_str().map(String::from))
                .unwrap_or_else(|| "unknown".into());
            eprintln!("companion_server.down owner={owner} last_pid={last_pid} last_identity={last_identity:?}");
            not_before = Instant::now() + supervise_backoff(failures);
            failures = failures.saturating_add(1);
            match spawn_server(&root, &binary, owner) {
                Ok(pid) => eprintln!("companion_server.restarted owner={owner} pid={pid}"),
                Err(e) => eprintln!("companion_server.restart_failed owner={owner} reason={e:?}"),
            }
        }
    });
}

/// Logs (async-signal-safe: only write(2)) who sent a terminating signal, then re-raises with the default action.
#[cfg(unix)]
extern "C" fn log_signal(sig: libc::c_int, info: *mut libc::siginfo_t, _ctx: *mut libc::c_void) {
    fn put(buf: &mut [u8; 160], n: &mut usize, bytes: &[u8]) {
        for b in bytes {
            if *n < buf.len() {
                buf[*n] = *b;
                *n += 1;
            }
        }
    }
    fn put_num(buf: &mut [u8; 160], n: &mut usize, mut v: u64) {
        let mut digits = [0u8; 20];
        let mut i = digits.len();
        loop {
            i -= 1;
            digits[i] = b'0' + (v % 10) as u8;
            v /= 10;
            if v == 0 {
                break;
            }
        }
        put(buf, n, &digits[i..]);
    }
    let (pid, uid) = if info.is_null() {
        (0, 0)
    } else {
        unsafe { ((*info).si_pid as u64, (*info).si_uid as u64) }
    };
    let mut buf = [0u8; 160];
    let mut n = 0;
    put(&mut buf, &mut n, b"companion_server.signal sig=");
    put_num(&mut buf, &mut n, sig as u64);
    put(&mut buf, &mut n, b" sender_pid=");
    put_num(&mut buf, &mut n, pid);
    put(&mut buf, &mut n, b" sender_uid=");
    put_num(&mut buf, &mut n, uid);
    put(&mut buf, &mut n, b"\n");
    unsafe {
        libc::write(libc::STDERR_FILENO, buf.as_ptr() as *const libc::c_void, n);
        libc::signal(sig, libc::SIG_DFL);
        libc::kill(libc::getpid(), sig);
    }
}
#[cfg(unix)]
fn install_signal_logging() {
    for sig in [libc::SIGTERM, libc::SIGINT, libc::SIGHUP] {
        unsafe {
            let mut act: libc::sigaction = std::mem::zeroed();
            act.sa_sigaction = log_signal
                as extern "C" fn(libc::c_int, *mut libc::siginfo_t, *mut libc::c_void)
                as usize;
            act.sa_flags = libc::SA_SIGINFO | libc::SA_RESETHAND | libc::SA_NODEFER;
            libc::sigemptyset(&mut act.sa_mask);
            if libc::sigaction(sig, &act, std::ptr::null_mut()) != 0 {
                eprintln!(
                    "companion_server.signal_handler_failed sig={sig} error={:?}",
                    std::io::Error::last_os_error().to_string()
                );
            }
        }
    }
}

#[cfg(test)]
mod supervise_tests {
    use super::*;
    #[test]
    fn backoff_doubles_from_ten_seconds_to_five_minutes() {
        let s: Vec<u64> = (0..8).map(|f| supervise_backoff(f).as_secs()).collect();
        assert_eq!(s, [10, 20, 40, 80, 160, 300, 300, 300]);
    }
    #[test]
    fn owners_use_different_grace_periods() {
        assert_ne!(supervise_grace("host"), supervise_grace("gui"));
    }
    #[test]
    fn free_lock_returns_immediately_and_is_released() {
        let d = std::env::temp_dir().join(format!("fr-sup-free-{}", std::process::id()));
        fs::create_dir_all(&d).unwrap();
        let lock = d.join("listener.lock");
        assert!(!wait_until_lock_free(&lock).unwrap());
        assert!(!lock_held(&lock));
        fs::remove_dir_all(d).unwrap();
    }
    #[test]
    fn blocks_until_holder_releases_then_frees_the_lock() {
        let d = std::env::temp_dir().join(format!("fr-sup-block-{}", std::process::id()));
        fs::create_dir_all(&d).unwrap();
        let lock = d.join("listener.lock");
        let held = fs::OpenOptions::new()
            .create(true)
            .truncate(false)
            .read(true)
            .write(true)
            .open(&lock)
            .unwrap();
        held.try_lock_exclusive().unwrap();
        let p = lock.clone();
        let waiter = std::thread::spawn(move || {
            let t = Instant::now();
            (wait_until_lock_free(&p).unwrap(), t.elapsed())
        });
        std::thread::sleep(Duration::from_millis(300));
        assert!(!waiter.is_finished());
        held.unlock().unwrap();
        let (waited, elapsed) = waiter.join().unwrap();
        assert!(waited && elapsed >= Duration::from_millis(250));
        assert!(
            !lock_held(&lock),
            "watchdog must release the lock so the child can take it"
        );
        fs::remove_dir_all(d).unwrap();
    }
}

#[cfg(test)]
mod identity_tests {
    use super::*;
    #[test]
    fn server_replacement_decision() {
        assert_eq!(
            server_state(Some((1, "a".into())), "a"),
            ServerState::Current
        );
        assert_eq!(
            server_state(Some((7, "a".into())), "b"),
            ServerState::Stale {
                pid: Some(7),
                old: "a".into()
            }
        );
        assert!(matches!(
            server_state(None, "b"),
            ServerState::Stale { pid: None, .. }
        ));
    }
    #[test]
    fn identity_changes_with_binary() {
        let d = std::env::temp_dir().join(format!("fr-id-{}", std::process::id()));
        fs::create_dir_all(&d).unwrap();
        let (a, b) = (d.join("a"), d.join("b"));
        fs::write(&a, "1").unwrap();
        fs::write(&b, "1").unwrap();
        assert_eq!(build_identity(&a), build_identity(&a));
        assert_ne!(build_identity(&a), build_identity(&b));
        fs::remove_dir_all(d).unwrap();
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn companion_snapshot_omits_the_scout_workspace_project() {
        let mut db = Database::default();
        for id in ["p1", freddai_core::runtime::SCOUT_WORKSPACE_ID] {
            db.projects.push(serde_json::from_value(json!({"id": id, "name": id, "path": "/tmp", "color": "#000000", "policy": "fixed", "account": null, "last": null})).unwrap());
        }
        let snap = project_snapshot(&db);
        let ids: Vec<_> = snap["projects"]
            .as_array()
            .unwrap()
            .iter()
            .map(|p| p["id"].as_str().unwrap())
            .collect();
        assert_eq!(ids, vec!["p1"]);
    }
    #[test]
    fn next_message_controls_are_scoped_and_preserve_explicit_approval() {
        let options=message_options(&json!({"model":"chosen","effort":"high","permission_mode":"ask","attachments":["file-id"],"update_agent_controls":true,"worktree":true,"scheduled":true,"request_id":"forged"}),"retry-1").unwrap();
        assert_eq!(options.model.as_deref(), Some("chosen"));
        assert_eq!(options.request_id.as_deref(), Some("phone:retry-1"));
        assert!(!options.worktree && !options.scheduled);
        assert!(options.update_agent_controls);
        assert_eq!(
            new_thread_options("codex", false, options).permission_mode,
            Some(freddai_core::runtime::PermissionMode::Ask)
        );
        assert!(message_options(&json!({"attachments":vec!["a";21]}), "r").is_err());
    }
    #[test]
    fn phone_quote_is_whitelisted_and_validated() {
        let ok=message_options(&json!({"quote":{"id":"m1","author":"assistant","excerpt":"x".repeat(400)},"reply_quotes":[{"id":"z","author":"user","excerpt":"forged"}]}),"q1").unwrap();
        let quote = ok.quote.unwrap();
        assert_eq!(
            (
                quote.id.as_str(),
                quote.author.as_str(),
                quote.excerpt.chars().count()
            ),
            ("m1", "assistant", 280)
        );
        assert!(ok.reply_quotes.is_empty());
        for bad in [
            json!("text"),
            json!({"id":5,"author":"user","excerpt":"e"}),
            json!({"id":"","author":"user","excerpt":"e"}),
            json!({"id":"a".repeat(201),"author":"user","excerpt":"e"}),
            json!({"id":"m","author":"u".repeat(33),"excerpt":"e"}),
            json!({"id":"m","author":"user"}),
        ] {
            assert!(
                message_options(&json!({"quote":bad,"model":"chosen"}), "q2")
                    .unwrap()
                    .quote
                    .is_none()
            );
        }
        assert!(message_options(&json!({"reply_quotes":"junk"}), "q3")
            .unwrap()
            .reply_quotes
            .is_empty());
    }
    #[test]
    fn phone_attachment_chunks_are_bounded_ordered_and_immutable() {
        let root =
            std::env::temp_dir().join(format!("fr-upload-{}", crate::companion_crypto::random()));
        assert!(upload(&root, &json!({"action":"begin","name":"../escape"})).is_err());
        let id = upload(&root, &json!({"action":"begin","name":"name"})).unwrap();
        let chunk = json!({"action":"chunk","id":id,"offset":0,"data":"686579"});
        upload(&root, &chunk).unwrap();
        upload(&root, &chunk).unwrap();
        assert!(upload(
            &root,
            &json!({"action":"chunk","id":id,"offset":1,"data":"61"})
        )
        .is_err());
        assert!(upload(
            &root,
            &json!({"action":"chunk","id":id,"offset":25*1024*1024,"data":"61"})
        )
        .is_err());
        assert!(upload(&root, &json!({"action":"finish","id":id,"size":4})).is_err());
        let done = json!({"action":"finish","id":id,"size":3});
        let file = upload(&root, &done).unwrap();
        assert_eq!(upload(&root, &done).unwrap(), file);
        assert_eq!(file["name"], "name");
        let (_, bytes, path) =
            freddai_core::attachments::load(&root, file["id"].as_str().unwrap()).unwrap();
        assert_eq!(bytes, b"hey");
        fs::write(path, "changed").unwrap();
        assert!(freddai_core::attachments::load(&root, file["id"].as_str().unwrap()).is_err());
        fs::remove_dir_all(root).unwrap();
    }
    #[test]
    fn negotiated_photo_chunk_fits_the_encrypted_relay_request() {
        let root =
            std::env::temp_dir().join(format!("fr-upload-{}", crate::companion_crypto::random()));
        let session = upload(
            &root,
            &json!({"action":"begin","name":"photo.png","negotiate":true}),
        )
        .unwrap();
        let size = session["chunkBytes"].as_u64().unwrap() as usize;
        assert!(size > 24 * 1024);
        let chunk =
            json!({"action":"chunk","id":session["id"],"offset":0,"data":"ab".repeat(size)});
        upload(&root, &chunk).unwrap();
        let id = crate::companion_crypto::random();
        let request = json!({"id":id,"route":"/v1/composer","body":{"operation":"upload","input":chunk},"expires":9999999999u64});
        let envelope =
            crate::companion_crypto::seal(&crate::companion_crypto::random(), "fixture", &request)
                .unwrap();
        assert!(
            serde_json::to_vec(&json!({"id":id,"envelope":envelope}))
                .unwrap()
                .len()
                < 300 * 1024
        );
        fs::remove_dir_all(root).unwrap();
    }
    #[test]
    fn phone_dictation_validates_upload_before_transcribing() {
        let root =
            std::env::temp_dir().join(format!("fr-voice-{}", crate::companion_crypto::random()));
        assert!(voice_upload_dir(&root, &json!({})).is_err());
        assert!(voice_upload_dir(&root, &json!({"id":"../escape"})).is_err());
        assert!(voice_upload_dir(&root, &json!({"id":"ab".repeat(32)})).is_err());
        let id = upload(&root, &json!({"action":"begin","name":"dictation.m4a"})).unwrap();
        let id = id.as_str().unwrap();
        let input = json!({"id":id});
        let dir = voice_upload_dir(&root, &input).unwrap();
        assert!(voice_prepare_audio(&dir, &input).is_err()); // empty
        upload(
            &root,
            &json!({"action":"chunk","id":id,"offset":0,"data":"686579"}),
        )
        .unwrap();
        assert!(voice_prepare_audio(&dir, &json!({"id":id,"size":4})).is_err()); // size mismatch
        let audio = voice_prepare_audio(&dir, &json!({"id":id,"size":3})).unwrap();
        assert_eq!(audio.file_name().unwrap(), "audio.m4a");
        assert_eq!(fs::read(&audio).unwrap(), b"hey");
        fs::remove_dir_all(root).unwrap();
    }
    #[test]
    fn device_auth_rejects_missing_and_wrong_credentials() {
        assert!(!authorized(b"", b"Bearer secret"));
        assert!(!authorized(b"Bearer wrong!", b"Bearer secret"));
        assert!(authorized(b"Bearer secret", b"Bearer secret"));
    }
    #[test]
    fn assistant_projection_exposes_only_display_metadata() {
        let mut db = Database::default();
        db.accounts.push(serde_json::from_value(json!({"id":"synthetic","name":"Test assistant","provider":"codex","color":"#aaa","config_home":"/private/test-credentials"})).unwrap());
        db.projects.push(serde_json::from_value(json!({"id":"p","name":"Project","path":std::env::temp_dir(),"color":"#aaa","policy":"inherit","account":null,"last":null})).unwrap());
        let v = project_snapshot(&db);
        assert_eq!(
            v["projects"][0]["assistants"],
            json!([{"id":"synthetic","name":"Test assistant","provider":"codex","color":"#aaa"}])
        );
        assert_eq!(v["projects"][0]["canStart"], true);
        assert!(resolve(&db, &db.projects[0], Some("synthetic".into())).is_ok());
        assert!(resolve(&db, &db.projects[0], Some("removed".into())).is_err());
        assert!(!v.to_string().contains("test-credentials"));
    }
    #[test]
    fn companion_follows_saved_account_order() {
        let root = std::env::temp_dir().join(format!(
            "fr-acct-order-{}",
            crate::companion_crypto::random()
        ));
        crate::thread_list_settings::save_account_order(&root, &["b".to_string(), "a".to_string()])
            .unwrap();
        let mut db = Database::default();
        for id in ["a", "b"] {
            db.accounts.push(
                serde_json::from_value(
                    json!({"id":id,"name":id,"provider":"codex","color":"#aaa"}),
                )
                .unwrap(),
            );
        }
        apply_account_order(&root, &mut db);
        let ids = |v: &Value| {
            v.as_array()
                .unwrap()
                .iter()
                .map(|a| a["id"].as_str().unwrap().to_string())
                .collect::<Vec<_>>()
        };
        assert_eq!(ids(&companion_product_usage(&root, &db)), ["b", "a"]);
        fs::remove_dir_all(root).unwrap();
    }
    #[test]
    fn projection_excludes_configuration_and_archived_work() {
        let db = Database::default();
        let v = project_snapshot(&db);
        assert_eq!(
            v,
            json!({"projects":[],"threads":[],"schedules":[],"workspaces":[],"modelConfiguration":{},"threadTodoCard":false,"taskRouting":{},"accounts":[]})
        );
        assert!(v.get("preferences").is_none());
        let session = json!({"id":"s1","project":"p1","account":"missing","title":"Synthetic thread","status":"waiting","updated":1,"last_user_message_at":7,"provider_id":null,"messages":[],"pending":{"id":7,"method":"item/tool/requestUserInput"},"error":null});
        let mut archived = session.clone();
        archived["id"] = json!("archived");
        archived["archived"] = json!(true);
        let mut deleted = session.clone();
        deleted["id"] = json!("deleted");
        deleted["deleted_at"] = json!(1);
        let db:Database=serde_json::from_value(json!({
            "accounts":[],"preferences":{"last":null},
            "projects":[{"id":"p1","name":"Synthetic project","path":"/private/not-a-real-project","color":"#aaa","policy":"inherit","account":null,"last":null}],
            "sessions":[session,archived,deleted]
        })).unwrap();
        let v = project_snapshot(&db);
        assert_eq!(v["threads"].as_array().unwrap().len(), 1);
        assert_eq!(v["threads"][0]["canReply"], false);
        assert_eq!(v["threads"][0]["pending"]["id"], 7);
        assert_eq!(v["threads"][0]["last_user_message_at"], 7);
        assert_eq!(v["projects"][0]["canStart"], false);
        assert!(v["projects"][0].get("path").is_none());
        assert!(v["threads"][0].get("account").is_none());
        assert!(v["threads"][0].get("provider_id").is_none());
    }
}

#[cfg(test)]
mod snapshot_scale_tests {
    use super::*;
    #[test]
    fn open_thread_tool_text_is_inlined_only_within_the_budget_and_the_rest_stays_pageable() {
        use std::{
            io::{BufRead, BufReader, Write},
            os::unix::net::UnixListener,
        };
        const MIB: usize = 1024 * 1024;
        let root = std::env::temp_dir().join(format!(
            "fr-tool-budget-{}",
            &crate::companion_crypto::random()[..12]
        ));
        fs::create_dir_all(&root).unwrap();
        let socket = UnixListener::bind(root.join("host.sock")).unwrap();
        // Only the four in-budget messages may be read: 4 x 1 MiB in 64 KiB pages.
        let host = std::thread::spawn(move || {
            for _ in 0..4 * (MIB / (64 * 1024)) {
                let (mut connection, _) = socket.accept().unwrap();
                let mut line = String::new();
                BufReader::new(connection.try_clone().unwrap())
                    .read_line(&mut line)
                    .unwrap();
                let request: Value = serde_json::from_str(&line).unwrap();
                assert_eq!(request["method"], "tool_text");
                let offset = request["params"]["offset"].as_u64().unwrap();
                writeln!(
                    connection,
                    "{}",
                    json!({"result":{"text":"a".repeat(64 * 1024),"offset":offset}})
                )
                .unwrap();
            }
        });
        let messages: Vec<Value> = (0..10).map(|n| json!({"id":format!("t{n}"),"role":"tool","text":"{\"type\":\"tool_use\"}","toolTextBytes":MIB,"toolTextHash":format!("h{n}")})).collect();
        let mut sessions = vec![
            json!({"id":"thread","project":"p","account":"none","title":"Heavy","status":"done","updated":1,"provider_id":null,"messages":messages,"pending":null,"error":null}),
            json!({"id":"other","project":"p","account":"none","title":"Other","status":"done","updated":1,"provider_id":null,"messages":[{"id":"x","role":"assistant","text":"hi"}],"pending":null,"error":null}),
        ];
        let Inlining { elided, inlined } = inline_open_tool_text(
            &root,
            &mut sessions,
            Some("thread"),
            OPEN_THREAD_TOOL_TEXT_BUDGET,
        )
        .unwrap();
        assert_eq!(inlined, 4 * MIB);
        host.join().unwrap();
        assert_eq!(
            elided.iter().map(|e| e.0.as_str()).collect::<Vec<_>>(),
            ["t4", "t5", "t6", "t7", "t8", "t9"]
        );
        assert_eq!(sessions[1]["messages"], json!([]));
        let mut db = Database::default();
        for session in &sessions {
            db.sessions
                .push(serde_json::from_value(session.clone()).unwrap());
        }
        let mut result = project_snapshot_selection(&db, Some("thread"), true);
        restore_elided(&mut result, Some("thread"), &elided);
        let rows = result["threads"][0]["messages"].as_array().unwrap();
        for (n, row) in rows.iter().enumerate() {
            if n < 4 {
                assert_eq!(row["text"].as_str().unwrap().len(), MIB, "t{n} inlined");
                assert!(row.get("toolTextBytes").is_none());
            } else {
                assert_eq!(row["toolTextBytes"], MIB, "t{n} stays pageable");
                assert_eq!(row["toolTextHash"], format!("h{n}"));
                assert!(row["text"].as_str().unwrap().len() < 4096);
            }
        }
        let bytes = serde_json::to_vec(&result).unwrap().len();
        assert!(
            bytes < 16 * MIB,
            "snapshot {bytes} bytes exceeds the relay limit"
        );
        fs::remove_dir_all(root).unwrap();
    }
    #[test]
    fn a_thread_whose_account_was_removed_cannot_reply_but_can_switch_agent() {
        let mut db = Database::default();
        db.accounts.push(
            serde_json::from_value(
                json!({"id":"kept","name":"Kept","provider":"claude","color":"#aaa"}),
            )
            .unwrap(),
        );
        for (id, account, provider_id) in [
            ("orphaned", "removed", json!("session")),
            ("healthy", "kept", json!("session")),
            ("unstarted", "removed", Value::Null),
        ] {
            db.sessions.push(serde_json::from_value(json!({"id":id,"project":"p","account":account,"title":id,"status":"done","updated":1,"provider_id":provider_id,"messages":[]})).unwrap());
        }
        let snapshot = project_snapshot_selection(&db, None, false);
        let row = |id: &str| {
            snapshot["threads"]
                .as_array()
                .unwrap()
                .iter()
                .find(|t| t["id"] == id)
                .unwrap()
                .clone()
        };
        assert_eq!(
            (
                row("orphaned")["canReply"].clone(),
                row("orphaned")["canSwitchAgent"].clone()
            ),
            (json!(false), json!(true))
        );
        assert!(row("orphaned")["provider"].is_null());
        assert_eq!(
            (
                row("healthy")["canReply"].clone(),
                row("healthy")["canSwitchAgent"].clone()
            ),
            (json!(true), json!(true))
        );
        // The phone reply path refuses a thread with no provider session and no handoff history, so it must not be offered.
        assert_eq!(row("unstarted")["canSwitchAgent"], false);
    }
    #[test]
    fn unopened_threads_carry_only_list_metadata_but_opened_threads_keep_every_detail() {
        let mut db = Database::default();
        db.sessions.push(serde_json::from_value(json!({"id":"thread","project":"p","account":"none","title":"Waiting task","status":"running","updated":9,"read_at":4,"last_user_message_at":7,"provider_id":null,
            "messages":[{"id":"m","role":"assistant","text":"TRANSCRIPT_DETAIL"}],
            "pending":{"id":3,"params":{"command":"APPROVAL_DETAIL"}},"error":"ERROR_DETAIL",
            "options":{"model":"MODEL_DETAIL"},"usage":{"context_tokens":42,"context_window":100}})).unwrap());
        db.queues.push(serde_json::from_value(json!({"session":"thread","paused":true,"pause_reason":"usage_wait","notice":"QUEUE_NOTICE_DETAIL","error":"QUEUE_ERROR_DETAIL","messages":[{"id":"q","prompt":"QUEUE_PROMPT_DETAIL","options":{}},{"id":"commander-heartbeat-1","prompt":"Heartbeat","options":{}},{"id":"commander-wake-1","prompt":"Delegated notice","options":{}}]})).unwrap());
        let overview = project_snapshot_selection(&db, None, true);
        let row = &overview["threads"][0];
        assert_eq!(row["title"], "Waiting task");
        assert_eq!(
            row["pending"],
            json!({}),
            "only an attention marker belongs in the title index"
        );
        assert_eq!(row["queued"], 1);
        assert_eq!(row["read_at"], 4);
        assert_eq!(row["last_user_message_at"], 7);
        assert_eq!(row["messagesLoaded"], false);
        assert_eq!(row["canReply"], false);
        assert_eq!(row["agent"], "none");
        assert!(
            row["provider"].is_null(),
            "no matching account means no provider, not a guess"
        );
        assert_eq!(
            row["options"]["model"], "MODEL_DETAIL",
            "a linked thread's card needs its model without opening it"
        );
        for field in ["usage", "queue", "queueError", "queuePauseReason", "queueNotice", "tasks"] {
            assert!(
                row.get(field).is_none(),
                "{field} belongs to the opened conversation"
            );
        }
        assert!(!overview
            .to_string()
            .replace("MODEL_DETAIL", "")
            .contains("_DETAIL"));
        assert!(
            row["summary"].is_null(),
            "a host without a row summary sends null, not a made-up one"
        );
        let full = project_snapshot_selection(&db, Some("thread"), true);
        let full = &full["threads"][0];
        assert_eq!(full["messages"], json!(db.sessions[0].messages));
        assert_eq!(full["pending"], json!(db.sessions[0].pending));
        assert_eq!(full["usage"]["context_tokens"], 42);
        assert_eq!(full["options"]["model"], "MODEL_DETAIL");
        assert_eq!(full["queue"][0]["prompt"], "QUEUE_PROMPT_DETAIL");
        assert_eq!(full["queueError"], "QUEUE_ERROR_DETAIL");
        assert_eq!(full["queuePauseReason"], "usage_wait");
        assert_eq!(full["queueNotice"], "QUEUE_NOTICE_DETAIL");
        assert_eq!(full["messagesLoaded"], true);
    }
    #[test]
    fn unopened_threads_carry_the_host_row_summary_with_its_digest() {
        let mut db = Database::default();
        db.sessions.push(serde_json::from_value(json!({"id":"t","project":"p","account":"none","title":"T","status":"waiting","updated":1,"provider_id":null,"messages":[],"pending":null,"error":null,
            "summary":{"message_count":4,"user_message_count":1,"first_user_text":"Ask","last_assistant_text":"Which?","last_assistant_digest":{"status":"DECISION NEEDED","decide":"A or B?"},"last_message_at":5}})).unwrap());
        for thread in [None, Some("t")] {
            let row = &project_snapshot_selection(&db, thread, true)["threads"][0];
            assert_eq!(row["summary"]["last_assistant_digest"]["decide"], "A or B?");
            assert_eq!(row["summary"]["last_message_at"], 5);
        }
    }
    #[test]
    fn home_snapshot_does_not_download_every_conversation() {
        let mut db = Database::default();
        for n in 0..124 {
            db.sessions.push(serde_json::from_value(json!({"id":format!("thread-{n}"),"project":"p","account":"none","title":"Synthetic thread","status":"done","updated":1,"provider_id":null,"messages":[{"id":"m","role":"assistant","text":"synthetic history ".repeat(20_000)}],"pending":null,"error":null})).unwrap());
        }
        let result = project_snapshot_selection(&db, None, true);
        let bytes = serde_json::to_vec(&result).unwrap().len();
        assert!(
            bytes < 256 * 1024,
            "Home loaded all transcripts: {bytes} bytes"
        );
        assert_eq!(result["threads"].as_array().unwrap().len(), 124);
        assert_eq!(result["threads"][0]["messagesLoaded"], false);
        let selected = project_snapshot_selection(&db, Some("thread-73"), true);
        assert!(serde_json::to_vec(&selected).unwrap().len() < 1024 * 1024);
        assert_eq!(
            selected["threads"][73]["messages"],
            json!(db.sessions[73].messages)
        );
        assert_eq!(selected["threads"][73]["messagesLoaded"], true);
        assert_eq!(selected["threads"][0]["messages"], json!([]));
        // Older clients continue to receive every transcript, with no silent history loss.
        assert_eq!(
            project_snapshot(&db)["threads"][0]["messages"],
            json!(db.sessions[0].messages)
        );
        eprintln!("Scoped home snapshot: {bytes} bytes for 124 threads");
    }
}

#[cfg(test)]
mod legacy_snapshot_transcript_tests {
    use super::*;
    fn thread(id: &str, summary_count: u64, loaded: usize) -> freddai_core::runtime::Session {
        let messages: Vec<Value> = (0..loaded)
            .map(|n| json!({"id":format!("m{n}"),"role":"assistant","text":"hi"}))
            .collect();
        serde_json::from_value(json!({"id":id,"project":"p","account":"none","title":"T","status":"done","updated":1,"provider_id":null,"messages":messages,"pending":null,"error":null,
            "summary":{"message_count":summary_count,"user_message_count":0,"first_user_text":null,"last_assistant_text":null,"last_message_at":null}})).unwrap()
    }
    #[test]
    fn unloaded_transcript_is_flagged_not_shown_empty() {
        let mut db = Database::default();
        db.sessions.push(thread("unloaded", 7, 0));
        db.sessions.push(thread("loaded", 2, 2));
        assert!(transcript_missing(&db.sessions[0]));
        assert!(!transcript_missing(&db.sessions[1]));
        let v = project_snapshot(&db);
        assert_eq!(v["threads"][0]["messagesLoaded"], false);
        assert_eq!(v["threads"][1]["messagesLoaded"], true);
        assert_eq!(v["threads"][1]["messages"].as_array().unwrap().len(), 2);
    }
    #[test]
    fn carried_over_request_keeps_its_marker_in_unloaded_rows_and_allows_a_reply() {
        let mut db = Database::default();
        db.accounts.push(
            serde_json::from_value(
                json!({"id":"acct","name":"A","provider":"claude","color":"#fff"}),
            )
            .unwrap(),
        );
        let mut carried = thread("carried", 3, 0);
        carried.status = "interrupted".into();
        carried.account = "acct".into();
        carried.provider_id = Some("provider".into());
        carried.pending = Some(
            json!({"type":"control_request","request_id":"r","request":{"subtype":"can_use_tool","tool_name":"Bash","input":{"command":"ls"}},"freddai":{"asked_at":1,"carried_over":{"at":2}}}),
        );
        db.sessions.push(carried);
        let unloaded = project_snapshot_selection(&db, None, true);
        assert_eq!(
            unloaded["threads"][0]["pending"],
            json!({"freddai":{"carried_over":{"at":2}}})
        );
        let opened = project_snapshot_selection(&db, Some("carried"), true);
        assert_eq!(
            opened["threads"][0]["canReply"], true,
            "a new message may move past a carried-over card"
        );
    }
}

#[cfg(test)]
mod summary_transport_tests {
    use super::*;
    use std::{
        io::{BufRead, BufReader, Write},
        os::unix::net::UnixListener,
    };

    #[test]
    fn mobile_summary_commands_pass_the_guard_and_reach_the_host() {
        let root = std::env::temp_dir().join(format!(
            "fr-sum-{}",
            &crate::companion_crypto::random()[..12]
        ));
        fs::create_dir_all(&root).unwrap();
        let socket = UnixListener::bind(root.join("host.sock")).unwrap();
        let cached = json!({"date":"2026-11-04","summary":{"date":"2026-11-04","markdown":"Cached summary","generated_at":1,"provider":"","account":"","model":"","threads":2},"running":false,"threads":2,"error":null});
        let expected = cached.clone();
        let host = std::thread::spawn(move || {
            for operation in ["day_summary", "summarize_day"] {
                let (mut connection, _) = socket.accept().unwrap();
                let mut line = String::new();
                BufReader::new(connection.try_clone().unwrap())
                    .read_line(&mut line)
                    .unwrap();
                let request: Value = serde_json::from_str(&line).unwrap();
                assert_eq!(request["method"], operation);
                assert_eq!(request["params"]["date"], "2026-11-04");
                if operation == "summarize_day" {
                    assert_eq!(request["params"]["force"], false);
                }
                writeln!(connection, "{}", json!({"result":cached})).unwrap();
            }
        });
        for operation in ["day_summary", "summarize_day"] {
            crate::companion_operations::validate(operation).unwrap();
            let result = dispatch(
                &root,
                "/v1/composer",
                json!({"operation":operation,"input":{"date":"2026-11-04","force":false}}),
            )
            .unwrap();
            assert_eq!(result, expected);
        }
        host.join().unwrap();
        fs::remove_dir_all(root).unwrap();
    }
}

#[cfg(test)]
mod schedule_transport_tests {
    use super::*;
    use std::{
        io::{BufRead, BufReader, Write},
        os::unix::net::UnixListener,
    };
    #[test]
    fn schedule_commands_reach_host_without_arbitrary_rpc_access() {
        let root = std::env::temp_dir().join(format!(
            "fr-sched-{}",
            &crate::companion_crypto::random()[..12]
        ));
        fs::create_dir_all(&root).unwrap();
        let socket = UnixListener::bind(root.join("host.sock")).unwrap();
        let host = std::thread::spawn(move || {
            for operation in ["save_schedule", "schedule_action"] {
                let (mut connection, _) = socket.accept().unwrap();
                let mut line = String::new();
                BufReader::new(connection.try_clone().unwrap())
                    .read_line(&mut line)
                    .unwrap();
                let request: Value = serde_json::from_str(&line).unwrap();
                assert_eq!(request["method"], operation);
                assert_eq!(request["params"]["schedule"], "schedule-id");
                writeln!(connection, "{}", json!({"result":null})).unwrap();
            }
        });
        for operation in ["save_schedule", "schedule_action"] {
            crate::companion_operations::validate(operation).unwrap();
            dispatch(
                &root,
                "/v1/composer",
                json!({"operation":operation,"input":{"schedule":"schedule-id","action":"delete"}}),
            )
            .unwrap();
        }
        assert!(crate::companion_operations::validate("shell").is_err());
        host.join().unwrap();
        fs::remove_dir_all(root).unwrap();
    }
}

#[cfg(test)]
mod schedule_guard_tests {
    use super::*;
    use std::{
        io::{BufRead, BufReader, Write},
        os::unix::net::UnixListener,
        sync::mpsc,
    };
    /// Fake host answering `expected` calls in order; returns (root, requests received, join handle).
    fn fake_host(
        tag: &str,
        replies: Vec<(&'static str, Value)>,
    ) -> (PathBuf, mpsc::Receiver<Value>, std::thread::JoinHandle<()>) {
        let root = std::env::temp_dir().join(format!(
            "fr-{tag}-{}",
            &crate::companion_crypto::random()[..12]
        ));
        fs::create_dir_all(&root).unwrap();
        let socket = UnixListener::bind(root.join("host.sock")).unwrap();
        let (tx, rx) = mpsc::channel();
        let handle = std::thread::spawn(move || {
            for (method, reply) in replies {
                let (mut connection, _) = socket.accept().unwrap();
                let mut line = String::new();
                BufReader::new(connection.try_clone().unwrap())
                    .read_line(&mut line)
                    .unwrap();
                let request: Value = serde_json::from_str(&line).unwrap();
                assert_eq!(request["method"], method);
                tx.send(request).unwrap();
                writeln!(connection, "{}", json!({"result":reply})).unwrap();
            }
        });
        (root, rx, handle)
    }
    #[test]
    fn in_call_model_pick_reaches_the_busy_threads_next_turn() {
        let (root, requests, worker) = fake_host(
            "call-model-route",
            vec![
                (
                    "reply_target",
                    json!({"id":"chief","project":"commander","status":"running","pending":false,"resumable":false,"duplicate":false}),
                ),
                ("queue_message", Value::Null),
            ],
        );
        dispatch(
            &root,
            "/v1/reply",
            json!({
                "thread":"chief","requestId":"call-turn","prompt":"Next thought",
                "options":{"model":"haiku","update_agent_controls":true,"call_model_override":true}
            }),
        )
        .unwrap();
        let lookup = requests.recv().unwrap();
        assert_eq!(
            lookup["method"], "reply_target",
            "a reply looks up one thread, never a snapshot"
        );
        assert_eq!(
            lookup["params"],
            json!({"thread":"chief","requestId":"phone:call-turn"})
        );
        let queued = requests.recv().unwrap();
        assert_eq!(queued["method"], "queue_message");
        assert_eq!(queued["params"]["session"], "chief");
        assert_eq!(queued["params"]["options"]["model"], "haiku");
        assert_eq!(queued["params"]["options"]["call_model_override"], true);
        assert_ne!(queued["params"]["options"]["auto_dispatch"], true);
        worker.join().unwrap();
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn companion_model_configuration_only_forwards_validated_mapping() {
        let config = json!({"claude":{"smart":{"family":"opus","effort":"high"}}});
        let (root, rx, worker) = fake_host(
            "model-config",
            vec![
                ("hello", json!({"model_configuration":1})),
                ("save_preferences", Value::Null),
            ],
        );
        composer(&root,&Database::default(),&json!({"operation":"save_model_configuration","input":{"configuration":config,"patch":{"last_selected":"must-not-forward"}}})).unwrap();
        assert_eq!(rx.recv().unwrap()["method"], "hello");
        assert_eq!(
            rx.recv().unwrap()["params"],
            json!({"patch":{"model_configuration":config}})
        );
        worker.join().unwrap();
        fs::remove_dir_all(root).unwrap();
    }
    #[test]
    fn companion_task_routing_forwards_validated_routing_without_model_configuration() {
        // A legacy-shaped save (single `account`) is accepted from a client on capability 1 and forwarded in the normalised shape.
        let routing = json!({"coding":{"account":null,"level":"smart"},"chief":{"account":null,"level":"fast"}});
        let forwarded = json!({"coding":{"accounts":[],"account":null,"level":"smart"},"chief":{"accounts":[],"account":null,"level":"fast"}});
        let (root, rx, worker) = fake_host(
            "task-routing",
            vec![
                ("hello", json!({"model_configuration":1,"task_routing":1})),
                ("save_preferences", Value::Null),
            ],
        );
        composer(
            &root,
            &Database::default(),
            &json!({"operation":"save_model_configuration","input":{"task_routing":routing}}),
        )
        .unwrap();
        assert_eq!(rx.recv().unwrap()["method"], "hello");
        assert_eq!(
            rx.recv().unwrap()["params"],
            json!({"patch":{"task_routing":forwarded}})
        );
        assert!(composer(&root,&Database::default(),&json!({"operation":"save_model_configuration","input":{"task_routing":{"chief":{"account":"x","level":"auto"}}}})).is_err());
        worker.join().unwrap();
        fs::remove_dir_all(root).unwrap();
    }
    #[test]
    fn companion_task_routing_forwards_an_ordered_accounts_list_including_chief() {
        let mut db = Database::default();
        db.accounts = serde_json::from_value(json!([{"id":"a","name":"A","provider":"codex","color":"#000"},{"id":"b","name":"B","provider":"claude","color":"#111"}])).unwrap();
        let routing = json!({"coding":{"accounts":["b","a"],"level":"auto"},"chief":{"accounts":["a","b"],"level":"fast"}});
        let forwarded = json!({"coding":{"accounts":["b","a"],"account":"b","level":"auto"},"chief":{"accounts":["a","b"],"account":"a","level":"fast"}});
        let (root, rx, worker) = fake_host(
            "task-routing-list",
            vec![
                ("hello", json!({"model_configuration":1,"task_routing":2})),
                ("save_preferences", Value::Null),
            ],
        );
        composer(
            &root,
            &db,
            &json!({"operation":"save_model_configuration","input":{"task_routing":routing}}),
        )
        .unwrap();
        assert_eq!(rx.recv().unwrap()["method"], "hello");
        assert_eq!(
            rx.recv().unwrap()["params"],
            json!({"patch":{"task_routing":forwarded}})
        );
        for bad in [
            json!({"coding":{"accounts":["a","a"],"level":"auto"}}),
            json!({"coding":{"accounts":["a","zz"],"level":"auto"}}),
        ] {
            assert!(composer(
                &root,
                &db,
                &json!({"operation":"save_model_configuration","input":{"task_routing":bad}})
            )
            .is_err());
        }
        worker.join().unwrap();
        fs::remove_dir_all(root).unwrap();
    }
    #[test]
    fn permission_mode_route_reaches_the_host_and_fails_loudly() {
        let snap = json!({"accounts":[],"preferences":{"last":null},
            "projects":[{"id":"p1","name":"P","path":"/x","color":"#aaa","policy":"inherit","account":null,"last":null}],
            "sessions":[{"id":"s1","project":"p1","account":"missing","title":"T","status":"running","updated":1,"last_user_message_at":1,"provider_id":null,"messages":[],"pending":null,"error":null}]});
        let (root, rx, host) = fake_host(
            "perm-mode",
            vec![
                ("snapshot_since", snap.clone()),
                ("set_permission_mode", json!(null)),
            ],
        );
        dispatch(
            &root,
            "/v1/permission_mode",
            json!({"thread":"s1","mode":"bypass"}),
        )
        .unwrap();
        host.join().unwrap();
        assert_eq!(rx.recv().unwrap()["method"], "snapshot_since");
        assert_eq!(
            rx.recv().unwrap()["params"],
            json!({"session":"s1","mode":"bypass"})
        );
        fs::remove_dir_all(root).unwrap();
        // Unknown thread and invalid mode are errors, never forwarded to set_permission_mode.
        let (root, _rx, host) = fake_host(
            "perm-mode-bad",
            vec![("snapshot_since", snap.clone()), ("snapshot_since", snap)],
        );
        assert_eq!(
            dispatch(
                &root,
                "/v1/permission_mode",
                json!({"thread":"nope","mode":"ask"})
            )
            .unwrap_err(),
            "Thread unavailable"
        );
        assert!(dispatch(
            &root,
            "/v1/permission_mode",
            json!({"thread":"s1","mode":"default"})
        )
        .unwrap_err()
        .contains("`mode` must be"));
        host.join().unwrap();
        fs::remove_dir_all(root).unwrap();
    }
    #[test]
    fn local_speech_is_dispatched_with_coded_errors() {
        let call = |root: &Path, input: Value| {
            dispatch(
                root,
                "/v1/composer",
                json!({"operation":"local_speech","input":input}),
            )
        };
        // Local voice off: every operation that needs it fails with `local_voice:<code>: <message>`; status explains why.
        let off = std::env::temp_dir().join(format!(
            "fr-local-speech-off-{}",
            &crate::companion_crypto::random()[..12]
        ));
        fs::create_dir_all(&off).unwrap();
        assert_eq!(
            call(&off, json!({"operation":"status"})).unwrap(),
            json!({"available":false,"reason":"disabled","voice":null})
        );
        for op in ["warm", "synthesize"] {
            let e = call(&off, json!({"operation":op,"text":"Hi."})).unwrap_err();
            assert!(e.starts_with("local_voice:disabled: "), "{op}: {e}");
        }
        assert_eq!(
            call(&off, json!({"operation":"release"})).unwrap(),
            json!({})
        );
        let e = call(&off, json!({"operation":"launch"})).unwrap_err();
        assert!(
            e.starts_with("local_voice:bad_request: ") && e.contains("`operation`"),
            "{e}"
        );
        let e = call(&off, json!({"operation":"synthesize","text":7})).unwrap_err();
        assert!(
            e.starts_with("local_voice:bad_request: ") && e.contains("`text`"),
            "{e}"
        );
        let _ = fs::remove_dir_all(off);
        // Ready fake helper: each operation answers with the documented shape.
        let root = crate::voice::local_tts::tests::install_fake_headless("companion-speech", "ok");
        let st = call(&root, json!({"operation":"status"})).unwrap();
        assert_eq!(
            (st["available"].clone(), st["voice"]["id"].clone()),
            (json!(true), json!("mine"))
        );
        assert_eq!(call(&root, json!({"operation":"warm"})).unwrap(), json!({}));
        let out = call(&root, json!({"operation":"synthesize","text":"Hello."})).unwrap();
        assert_eq!(
            (
                out["mime"].as_str(),
                out["audioMs"].as_f64(),
                out["genMs"].as_f64()
            ),
            (Some("audio/wav"), Some(1500.0), Some(200.0))
        );
        assert!(out["audio"].as_str().is_some_and(|a| !a.is_empty()));
        assert_eq!(
            call(&root, json!({"operation":"release"})).unwrap(),
            json!({})
        );
        let e = call(
            &root,
            json!({"operation":"synthesize","text":"a".repeat(1201)}),
        )
        .unwrap_err();
        assert!(e.starts_with("local_voice:text_too_long: "), "{e}");
        let _ = call(&root, json!({"operation":"release"}));
    }
    #[test]
    fn companion_thread_todo_card_forwards_exactly_the_validated_patch() {
        for enabled in [true, false] {
            let (root, rx, worker) = fake_host(
                "thread-todo-card",
                vec![
                    ("hello", json!({"thread_todo_card":1})),
                    ("save_preferences", Value::Null),
                ],
            );
            composer(
                &root,
                &Database::default(),
                &json!({"operation":"save_thread_todo_card","input":{"enabled":enabled}}),
            )
            .unwrap();
            assert_eq!(rx.recv().unwrap()["method"], "hello");
            assert_eq!(
                rx.recv().unwrap()["params"],
                json!({"patch":{"thread_todo_card":enabled}})
            );
            worker.join().unwrap();
            fs::remove_dir_all(root).unwrap();
        }
    }
    #[test]
    fn companion_thread_todo_card_rejects_invalid_payloads_before_touching_the_host() {
        let root =
            std::env::temp_dir().join(format!("freddai-todo-invalid-{}", std::process::id()));
        for (input, field) in [
            (json!({"enabled":"yes"}), "enabled"),
            (json!({"enabled":1}), "enabled"),
            (json!({}), "enabled"),
            (
                json!({"enabled":true,"patch":{"last_selected":"x"}}),
                "patch",
            ),
            (json!(null), "object"),
        ] {
            let error = composer(
                &root,
                &Database::default(),
                &json!({"operation":"save_thread_todo_card","input":input}),
            )
            .unwrap_err();
            assert!(
                error.contains(field) && error.contains("save_thread_todo_card"),
                "{error}"
            );
        }
    }
    #[test]
    fn companion_thread_todo_card_rejects_older_host_loudly() {
        let (root, rx, worker) = fake_host(
            "old-todo-card",
            vec![("hello", json!({"model_configuration":1}))],
        );
        let error = composer(
            &root,
            &Database::default(),
            &json!({"operation":"save_thread_todo_card","input":{"enabled":true}}),
        )
        .unwrap_err();
        assert!(
            error.contains("background engine") && error.contains("thread to-do card"),
            "{error}"
        );
        assert_eq!(rx.recv().unwrap()["method"], "hello");
        worker.join().unwrap();
        fs::remove_dir_all(root).unwrap();
    }
    #[test]
    fn snapshot_carries_the_host_wide_thread_todo_card_value() {
        let mut db = Database::default();
        assert_eq!(project_snapshot(&db)["threadTodoCard"], json!(false));
        db.preferences.thread_todo_card = true;
        assert_eq!(project_snapshot(&db)["threadTodoCard"], json!(true));
    }
    #[test]
    fn companion_model_configuration_rejects_older_host() {
        let (root, _rx, worker) =
            fake_host("old-model-config", vec![("hello", json!({"version":"2"}))]);
        assert!(composer(
            &root,
            &Database::default(),
            &json!({"operation":"save_model_configuration","input":{"configuration":{}}})
        )
        .unwrap_err()
        .contains("background engine"));
        worker.join().unwrap();
        fs::remove_dir_all(root).unwrap();
    }
    #[test]
    fn device_cannot_set_schedule_options_or_run_history() {
        let existing = json!({"permission_mode":"default","worktree":true,"scheduled":true});
        let (root, rx, host) = fake_host(
            "sched-opts",
            vec![
                (
                    "snapshot",
                    json!({"schedules":[{"id":"s1","options":existing}]}),
                ),
                ("save_schedule", json!(null)),
                ("save_schedule", json!(null)),
            ],
        );
        let forged = json!({"permission_mode":"bypass"});
        dispatch(&root, "/v1/composer", json!({"operation":"save_schedule","input":{"schedule":{"id":"s1","name":"n","options":forged,"runs":[{"x":1}],"run_now":5}}})).unwrap();
        assert_eq!(rx.recv().unwrap()["method"], "snapshot");
        let saved = rx.recv().unwrap();
        assert_eq!(saved["params"]["schedule"]["options"], existing);
        assert_eq!(saved["params"]["schedule"]["name"], "n");
        assert!(saved["params"]["schedule"].get("runs").is_none());
        assert!(saved["params"]["schedule"].get("run_now").is_none());
        dispatch(&root, "/v1/composer", json!({"operation":"save_schedule","input":{"schedule":{"id":"","name":"new","options":forged}}})).unwrap();
        let created = rx.recv().unwrap();
        assert_eq!(
            created["params"]["schedule"]["options"],
            serde_json::to_value(LaunchOptions::default()).unwrap()
        );
        assert_ne!(
            created["params"]["schedule"]["options"]["permission_mode"],
            "bypass"
        );
        host.join().unwrap();
        fs::remove_dir_all(root).unwrap();
    }
    #[test]
    fn device_can_set_schedule_models_while_options_stay_host_owned() {
        let existing = json!({"permission_mode":"default","worktree":true,"scheduled":true});
        let models = json!([{"account":"a","model":"freddai-level:smart"},{"account":"b","model":null,"effort":"low","speed":null}]);
        let (root, rx, host) = fake_host(
            "sched-models",
            vec![
                (
                    "hello",
                    json!({"version":"2","schedule_model_sequence":true}),
                ),
                (
                    "snapshot",
                    json!({"schedules":[{"id":"s1","options":existing}]}),
                ),
                ("save_schedule", json!(null)),
            ],
        );
        dispatch(&root, "/v1/composer", json!({"operation":"save_schedule","input":{"schedule":{"id":"s1","name":"n","models":models,"options":{"permission_mode":"bypass"}}}})).unwrap();
        assert_eq!(rx.recv().unwrap()["method"], "hello");
        assert_eq!(rx.recv().unwrap()["method"], "snapshot");
        let saved = rx.recv().unwrap();
        assert_eq!(saved["params"]["schedule"]["models"], models);
        assert_eq!(saved["params"]["schedule"]["options"], existing);
        host.join().unwrap();
        fs::remove_dir_all(root).unwrap();
    }
    #[test]
    fn older_host_rejects_model_sequence_without_reaching_save() {
        let (root, rx, host) = fake_host(
            "sched-models-old",
            vec![("hello", json!({"version":"2","schedule_delivery":true}))],
        );
        let error = dispatch(&root, "/v1/composer", json!({"operation":"save_schedule","input":{"schedule":{"id":"","name":"n","models":[{"account":"a"}]}}})).unwrap_err();
        assert!(error.contains("model sequences"), "{error}");
        host.join().unwrap();
        assert_eq!(rx.recv().unwrap()["method"], "hello");
        assert!(rx.try_recv().is_err());
        fs::remove_dir_all(root).unwrap();
    }
    #[test]
    fn older_host_rejects_end_date_without_reaching_save() {
        let (root, rx, host) = fake_host("sched-old", vec![("hello", json!({"version":"2"}))]);
        let error = dispatch(&root, "/v1/composer", json!({"operation":"save_schedule","input":{"schedule":{"id":"","name":"n","end_date":"2027-01-01"}}})).unwrap_err();
        assert!(error.contains("enforce end dates"), "{error}");
        host.join().unwrap();
        assert_eq!(rx.recv().unwrap()["method"], "hello");
        assert!(rx.try_recv().is_err());
        fs::remove_dir_all(root).unwrap();
    }
    #[test]
    fn schedule_action_passes_through_unchanged() {
        let (root, rx, host) = fake_host("sched-act", vec![("schedule_action", json!(null))]);
        dispatch(
            &root,
            "/v1/composer",
            json!({"operation":"schedule_action","input":{"schedule":"s1","action":"pause"}}),
        )
        .unwrap();
        host.join().unwrap();
        assert_eq!(
            rx.recv().unwrap()["params"],
            json!({"schedule":"s1","action":"pause"})
        );
        fs::remove_dir_all(root).unwrap();
    }
}

#[cfg(test)]
mod boards_transport_tests {
    use super::*;
    use std::{
        io::{BufRead, BufReader, Write},
        os::unix::net::UnixListener,
    };
    #[test]
    fn boards_commands_reach_host_and_a_large_html_reply_comes_back_whole() {
        let root = std::env::temp_dir().join(format!(
            "fr-boards-{}",
            &crate::companion_crypto::random()[..12]
        ));
        fs::create_dir_all(&root).unwrap();
        let socket = UnixListener::bind(root.join("host.sock")).unwrap();
        let operations = [
            "boards_list",
            "boards_get",
            "boards_refresh",
            "boards_action",
            "boards_data",
            "boards_set_scope",
            "pages_list",
            "pages_get",
            "pages_refresh",
            "pages_action",
        ];
        // 2 MiB of HTML whose every byte needs a JSON escape (worst case, 2x).
        let html = "\"".repeat(2 * 1024 * 1024);
        let reply = json!({"board":{"id":"p1"},"html":html});
        let expected = reply.clone();
        let host = std::thread::spawn(move || {
            for operation in operations {
                let (mut connection, _) = socket.accept().unwrap();
                let mut line = String::new();
                BufReader::new(connection.try_clone().unwrap())
                    .read_line(&mut line)
                    .unwrap();
                let request: Value = serde_json::from_str(&line).unwrap();
                assert_eq!(request["method"], operation);
                assert_eq!(request["params"]["marker"], "kept");
                writeln!(connection, "{}", json!({"result":reply})).unwrap();
            }
        });
        for operation in operations {
            crate::companion_operations::validate(operation).unwrap();
            let result = dispatch(
                &root,
                "/v1/composer",
                json!({"operation":operation,"input":{"marker":"kept"}}),
            )
            .unwrap();
            assert_eq!(result, expected);
        }
        // The relay envelope (hex of AES-GCM ciphertext) must also carry it, with and without deflate.
        let key = crate::companion_crypto::random();
        for compressed in [false, true] {
            let envelope = crate::companion_crypto::seal_response(
                &key,
                "ctx",
                &json!({"result":expected}),
                compressed,
            )
            .unwrap();
            assert!(envelope.ciphertext.len() < 16 * 1024 * 1024);
            assert_eq!(
                crate::companion_crypto::open(&key, "ctx", &envelope).unwrap()["result"],
                expected
            );
        }
        host.join().unwrap();
        fs::remove_dir_all(root).unwrap();
    }
}

#[cfg(test)]
mod google_transport_tests {
    use super::*;
    use std::{
        io::{BufRead, BufReader, Write},
        os::unix::net::UnixListener,
    };
    #[test]
    fn google_accounts_and_triggers_reach_host_and_credentials_do_not() {
        let root = std::env::temp_dir().join(format!(
            "fr-google-{}",
            &crate::companion_crypto::random()[..12]
        ));
        fs::create_dir_all(&root).unwrap();
        let socket = UnixListener::bind(root.join("host.sock")).unwrap();
        let operations = [
            "google_accounts",
            "google_disconnect",
            "google_triggers",
            "google_trigger_save",
            "google_trigger_delete",
            "email_followups_status",
            "gmail_card_message",
            "gmail_card_draft_get",
            "gmail_card_draft_save",
            "gmail_card_draft_send",
        ];
        let host = std::thread::spawn(move || {
            for operation in operations {
                let (mut connection, _) = socket.accept().unwrap();
                let mut line = String::new();
                BufReader::new(connection.try_clone().unwrap())
                    .read_line(&mut line)
                    .unwrap();
                let request: Value = serde_json::from_str(&line).unwrap();
                assert_eq!(request["method"], operation);
                assert_eq!(request["params"]["marker"], "kept");
                writeln!(connection, "{}", json!({"result":null})).unwrap();
            }
        });
        for operation in operations {
            crate::companion_operations::validate(operation).unwrap();
            dispatch(
                &root,
                "/v1/composer",
                json!({"operation":operation,"input":{"marker":"kept"}}),
            )
            .unwrap();
        }
        for operation in [
            "google_config_get",
            "google_config_set",
            "google_connect_start",
            "google_connect_status",
        ] {
            assert!(crate::companion_operations::validate(operation).is_err());
        }
        host.join().unwrap();
        fs::remove_dir_all(root).unwrap();
    }
}

#[cfg(test)]
mod thread_list_settings_tests {
    use super::*;

    #[test]
    fn unread_experiment_is_backward_compatible_and_crosses_snapshot_boundary() {
        let legacy = json!({"projectOrder":[],"grouped":true,"hideRead":true,"recentFinished":5});
        let settings: ThreadListSettings = serde_json::from_value(legacy.clone()).unwrap();
        assert!(!settings.ignore_unread);
        let mut enabled = legacy;
        enabled["ignoreUnread"] = json!(true);
        let settings: ThreadListSettings = serde_json::from_value(enabled).unwrap();
        assert!(settings.ignore_unread);
        assert_eq!(
            serde_json::to_value(settings).unwrap()["ignoreUnread"],
            true
        );
    }

    #[test]
    fn unread_for_pinned_defaults_false_and_round_trips() {
        let legacy = json!({"projectOrder":[],"grouped":true,"hideRead":true,"ignoreUnread":true,"recentFinished":5});
        let settings: ThreadListSettings = serde_json::from_value(legacy.clone()).unwrap();
        assert!(!settings.unread_for_pinned);
        let mut enabled = legacy;
        enabled["unreadForPinned"] = json!(true);
        let settings: ThreadListSettings = serde_json::from_value(enabled).unwrap();
        assert!(settings.unread_for_pinned);
        assert_eq!(
            serde_json::to_value(settings).unwrap()["unreadForPinned"],
            true
        );
    }

    #[test]
    fn project_name_uppercase_defaults_false_and_round_trips() {
        let legacy = json!({"projectOrder":[],"grouped":true,"hideRead":true,"recentFinished":5});
        let settings: ThreadListSettings = serde_json::from_value(legacy.clone()).unwrap();
        assert!(!settings.project_name_uppercase);
        let mut enabled = legacy;
        enabled["projectNameUppercase"] = json!(true);
        let settings: ThreadListSettings = serde_json::from_value(enabled).unwrap();
        assert!(settings.project_name_uppercase);
        assert_eq!(
            serde_json::to_value(settings).unwrap()["projectNameUppercase"],
            true
        );
    }

    #[test]
    fn show_routine_chief_updates_defaults_false_and_round_trips() {
        let legacy = json!({"projectOrder":[],"grouped":true,"hideRead":true,"recentFinished":5});
        let settings: ThreadListSettings = serde_json::from_value(legacy.clone()).unwrap();
        assert!(!settings.show_routine_chief_updates);
        let mut enabled = legacy;
        enabled["showRoutineChiefUpdates"] = json!(true);
        let settings: ThreadListSettings = serde_json::from_value(enabled).unwrap();
        assert!(settings.show_routine_chief_updates);
        assert_eq!(
            serde_json::to_value(settings).unwrap()["showRoutineChiefUpdates"],
            true
        );
    }
}

#[cfg(test)]
mod workspace_pin_transport_tests {
    use super::*;
    use std::{
        io::{BufRead, BufReader, Write},
        os::unix::net::UnixListener,
    };

    fn database() -> Database {
        serde_json::from_value(json!({"accounts":[],"projects":[{"id":"p","name":"Project","path":"/not-a-real-folder","color":"#112233","policy":"inherit"}],
            "preferences":{"last":null,"workspaces":[{"id":"w","name":"Work","color":"#112233","projects":["p"]}]},
            "sessions":[{"id":"t","project":"p","account":"","title":"Pinned task","status":"running","updated":1,"pinned":true,"messages":[]}]})).unwrap()
    }
    #[test]
    fn interrupted_resume_reaches_launch_without_draining_paused_queue() {
        use std::{
            io::{BufRead, BufReader, Write},
            os::unix::net::UnixListener,
        };
        let root = std::env::temp_dir().join(format!(
            "fr-resume-{}",
            &crate::companion_crypto::random()[..12]
        ));
        fs::create_dir_all(&root).unwrap();
        let mut value = serde_json::to_value(database()).unwrap();
        value["sessions"][0]["status"] = json!("interrupted");
        value["sessions"][0]["provider_id"] = json!("synthetic-provider-thread");
        value["queues"] = json!([{"session":"t","paused":true,"messages":[]}]);
        let db: Database = serde_json::from_value(value).unwrap();
        let socket = UnixListener::bind(root.join("host.sock")).unwrap();
        let host = std::thread::spawn(move || {
            for method in ["queue_action", "launch"] {
                let (mut connection, _) = socket.accept().unwrap();
                let mut line = String::new();
                BufReader::new(connection.try_clone().unwrap())
                    .read_line(&mut line)
                    .unwrap();
                let request: Value = serde_json::from_str(&line).unwrap();
                assert_eq!(request["method"], method);
                if method == "queue_action" {
                    assert_eq!(request["params"]["action"], "pause");
                } else {
                    assert_eq!(request["params"]["existing"], "t");
                    assert_eq!(request["params"]["prompt"], "Continue where you left off.");
                    assert_eq!(
                        request["params"]["options"]["request_id"],
                        "phone:resume-test"
                    );
                }
                writeln!(connection, "{}", json!({"result":null})).unwrap();
            }
        });
        crate::companion_operations::validate("resume_thread").unwrap();
        composer(
            &root,
            &db,
            &json!({"operation":"resume_thread","input":{"thread":"t","requestId":"resume-test"}}),
        )
        .unwrap();
        host.join().unwrap();
        let mut invalid = db;
        invalid.sessions[0].status = "running".into();
        assert!(composer(
            &root,
            &invalid,
            &json!({"operation":"resume_thread","input":{"thread":"t","requestId":"rejected"}})
        )
        .is_err());
        fs::remove_dir_all(root).unwrap();
    }
    #[test]
    fn remote_project_presentation_rejects_invalid_input_and_filters_host_payload() {
        let root = std::env::temp_dir().join(format!(
            "fr-pe-{}",
            &crate::companion_crypto::random()[..12]
        ));
        fs::create_dir_all(&root).unwrap();
        let db = database();
        for input in [
            json!({"project":"missing","name":"Name","color":"#123456"}),
            json!({"project":"p","name":" ","color":"#123456"}),
            json!({"project":"p","name":"Name","color":"red"}),
        ] {
            assert!(composer(
                &root,
                &db,
                &json!({"operation":"update_project_organization","input":input})
            )
            .is_err());
        }
        let listener = UnixListener::bind(root.join("host.sock")).unwrap();
        let host = std::thread::spawn(move || {
            let (mut connection, _) = listener.accept().unwrap();
            let mut line = String::new();
            BufReader::new(connection.try_clone().unwrap())
                .read_line(&mut line)
                .unwrap();
            let request: Value = serde_json::from_str(&line).unwrap();
            assert_eq!(request["method"], "update_project_organization");
            assert_eq!(
                request["params"],
                json!({"project":"p","name":"Renamed","color":"#123456"})
            );
            writeln!(connection, "{}", json!({"result":null})).unwrap();
        });
        crate::companion_operations::validate("update_project_organization").unwrap();
        composer(&root, &db, &json!({"operation":"update_project_organization","input":{"project":"p","name":" Renamed ","color":"#123456","path":"/must-not-forward","account":"must-not-forward"}})).unwrap();
        host.join().unwrap();
        fs::remove_dir_all(root).unwrap();
    }
    #[test]
    fn remote_project_moves_preserve_hidden_projects_and_sidebar_settings() {
        let root =
            std::env::temp_dir().join(format!("fr-order-{}", crate::companion_crypto::random()));
        fs::create_dir_all(root.join("companion")).unwrap();
        let mut value = serde_json::to_value(database()).unwrap();
        let mut second = value["projects"][0].clone();
        second["id"] = json!("q");
        let mut hidden = second.clone();
        hidden["id"] = json!("hidden");
        value["projects"]
            .as_array_mut()
            .unwrap()
            .extend([second, hidden]);
        let db: Database = serde_json::from_value(value).unwrap();
        let settings = json!({"projectOrder":["p","hidden","q"],"grouped":true,"hideRead":false,"recentFinished":10});
        fs::write(
            root.join("companion/thread-list.json"),
            settings.to_string(),
        )
        .unwrap();
        crate::companion_operations::validate("move_project").unwrap();
        let result = composer(
            &root,
            &db,
            &json!({"operation":"move_project","input":{"project":"q","target":"p","after":false}}),
        )
        .unwrap();
        assert_eq!(result, json!(["q", "p", "hidden"]));
        assert_eq!(
            crate::thread_list_settings::project_order(&root)
                .unwrap()
                .unwrap(),
            vec!["q", "p", "hidden"]
        );
        assert_eq!(
            serde_json::from_slice::<Value>(
                &fs::read(root.join("companion/thread-list.json")).unwrap()
            )
            .unwrap(),
            settings
        );
        assert!(composer(
            &root,
            &db,
            &json!({"operation":"move_project","input":{"project":"q","target":"missing"}})
        )
        .is_err());
        assert_eq!(composer(&root, &db, &json!({"operation":"move_project","input":{"project":"q","target":"hidden","after":true}})).unwrap(), json!(["p","hidden","q"]));
        fs::remove_dir_all(root).unwrap();
    }
    #[test]
    fn manager_projects_cannot_be_hidden_pinned_or_reordered_from_the_phone() {
        let root =
            std::env::temp_dir().join(format!("fr-mgr-{}", crate::companion_crypto::random()));
        fs::create_dir_all(root.join("companion")).unwrap();
        let mut value = serde_json::to_value(database()).unwrap();
        let mut manager = value["projects"][0].clone();
        manager["id"] = json!("mgr");
        manager["kind"] = json!("manager");
        manager["manages"] = json!("p");
        value["projects"].as_array_mut().unwrap().push(manager);
        let db: Database = serde_json::from_value(value).unwrap();
        for (op, input) in [
            ("set_project_hidden", json!({"project":"mgr","hidden":true})),
            ("set_project_pinned", json!({"project":"mgr","pinned":true})),
            ("move_project", json!({"project":"mgr","target":"p"})),
            ("move_project", json!({"project":"p","target":"mgr"})),
        ] {
            assert_eq!(
                composer(&root, &db, &json!({"operation":op,"input":input})),
                Err("Project unavailable".to_string()),
                "{op}"
            );
        }
        let snapshot = project_snapshot(&db);
        let row = snapshot["projects"]
            .as_array()
            .unwrap()
            .iter()
            .find(|p| p["id"] == "mgr")
            .expect("manager stays in the snapshot");
        assert_eq!(row["kind"], "manager");
        assert_eq!(row["manages"], "p");
        fs::remove_dir_all(root).unwrap();
    }
    #[test]
    fn full_and_scoped_projection_share_workspaces_and_pins_without_preferences() {
        let db = database();
        for scoped in [false, true] {
            let value = project_snapshot_selection(&db, None, scoped);
            assert_eq!(value["workspaces"], json!(db.preferences.workspaces));
            assert_eq!(value["threads"][0]["pinned"], true);
            assert!(value.get("preferences").is_none());
            assert!(value["accounts"].as_array().unwrap().iter().all(|a| a
                .as_object()
                .unwrap()
                .keys()
                .all(|k| matches!(k.as_str(), "id" | "name" | "provider"))));
        }
    }
    #[test]
    fn rejects_invalid_remote_membership_and_duplicate_workspace_ids() {
        let db = database();
        let root = Path::new("/not-used-invalid-workspace");
        for workspaces in [
            json!([{"id":"w","name":"Work","color":"#112233","projects":["missing"]}]),
            json!([{"id":"w","name":"Work","color":"#112233","projects":[]},{"id":"w","name":"Duplicate","color":"#112233","projects":[]}]),
            json!([{"id":"w","name":" ","color":"#112233","projects":[]}]),
            json!([{"id":"w","name":"Work","color":"invalid","projects":[]}]),
        ] {
            assert!(composer(
                root,
                &db,
                &json!({"operation":"save_workspaces","input":{"workspaces":workspaces}})
            )
            .is_err());
        }
    }
    #[test]
    fn remote_pins_leave_running_threads_alone_and_workspace_saves_patch_only_workspaces() {
        let root = std::env::temp_dir().join(format!(
            "fr-ws-pin-{}",
            &crate::companion_crypto::random()[..12]
        ));
        fs::create_dir_all(&root).unwrap();
        let socket = UnixListener::bind(root.join("host.sock")).unwrap();
        let db = serde_json::to_value(database()).unwrap();
        let host = std::thread::spawn(move || {
            for action in ["pin", "unpin", "save_workspaces"] {
                for step in 0..2 {
                    let (mut connection, _) = socket.accept().unwrap();
                    let mut line = String::new();
                    BufReader::new(connection.try_clone().unwrap())
                        .read_line(&mut line)
                        .unwrap();
                    let request: Value = serde_json::from_str(&line).unwrap();
                    let result = if step == 0 {
                        assert_eq!(request["method"], "snapshot_since");
                        db.clone()
                    } else if action == "save_workspaces" {
                        assert_eq!(request["method"], "save_preferences");
                        assert_eq!(request["params"], json!({"patch":{"workspaces":[]}}));
                        Value::Null
                    } else {
                        assert_eq!(request["method"], "thread_action");
                        assert_eq!(request["params"]["action"], action);
                        assert_eq!(request["params"]["session"], "t");
                        Value::Null
                    };
                    writeln!(connection, "{}", json!({"result":result})).unwrap();
                }
            }
        });
        for action in ["pin", "unpin"] {
            dispatch(&root, "/v1/action", json!({"thread":"t","action":action})).unwrap();
        }
        crate::companion_operations::validate("save_workspaces").unwrap();
        dispatch(&root,"/v1/composer",json!({"operation":"save_workspaces","input":{"workspaces":[],"patch":{"last_selected":"must-not-forward"}}})).unwrap();
        host.join().unwrap();
        fs::remove_dir_all(root).unwrap();
    }
    #[test]
    fn remote_rename_forwards_trimmed_title_and_rejects_empty_without_calling_host() {
        let root = std::env::temp_dir().join(format!(
            "fr-rename-{}",
            &crate::companion_crypto::random()[..12]
        ));
        fs::create_dir_all(&root).unwrap();
        let socket = UnixListener::bind(root.join("host.sock")).unwrap();
        let db = serde_json::to_value(database()).unwrap();
        let host = std::thread::spawn(move || {
            // Empty title: snapshot only, never rename_session.
            for step in 0..4 {
                let (mut connection, _) = socket.accept().unwrap();
                let mut line = String::new();
                BufReader::new(connection.try_clone().unwrap())
                    .read_line(&mut line)
                    .unwrap();
                let request: Value = serde_json::from_str(&line).unwrap();
                let result = if request["method"] == "snapshot_since" {
                    db.clone()
                } else {
                    assert_eq!(step, 3);
                    assert_eq!(request["method"], "rename_session");
                    assert_eq!(request["params"], json!({"session":"t","title":"New name"}));
                    Value::Null
                };
                writeln!(connection, "{}", json!({"result":result})).unwrap();
            }
        });
        let empty = dispatch(
            &root,
            "/v1/action",
            json!({"thread":"t","action":"rename","title":"   "}),
        );
        assert!(empty.unwrap_err().contains("cannot be empty"));
        let missing = dispatch(&root, "/v1/action", json!({"thread":"t","action":"rename"}));
        assert!(missing.unwrap_err().contains("title"));
        dispatch(
            &root,
            "/v1/action",
            json!({"thread":"t","action":"rename","title":"  New name  "}),
        )
        .unwrap();
        host.join().unwrap();
        fs::remove_dir_all(root).unwrap();
    }
    #[test]
    fn dismiss_callbacks_route_validates_forwards_and_snapshot_projects_the_ids() {
        use std::sync::{Arc, Mutex};
        let root = std::env::temp_dir().join(format!(
            "fr-dismiss-{}",
            &crate::companion_crypto::random()[..12]
        ));
        fs::create_dir_all(&root).unwrap();
        let socket = UnixListener::bind(root.join("host.sock")).unwrap();
        let mut db = serde_json::to_value(database()).unwrap();
        db["sessions"][0]["dismissed_callbacks"] = json!(["wake-a", "report-b"]);
        let seen: Arc<Mutex<Vec<(String, Value)>>> = Arc::default();
        let log = seen.clone();
        // Fake host: answers by method name until a "__stop" request arrives, and records every call it gets.
        let host = std::thread::spawn(move || loop {
            let (mut connection, _) = socket.accept().unwrap();
            let mut line = String::new();
            BufReader::new(connection.try_clone().unwrap())
                .read_line(&mut line)
                .unwrap();
            let request: Value = serde_json::from_str(&line).unwrap();
            let method = request["method"].as_str().unwrap().to_string();
            log.lock()
                .unwrap()
                .push((method.clone(), request["params"].clone()));
            let reply = match method.as_str() {
                "__stop" => break,
                "hello" => json!({"result":{"version":"2"}}),
                "dismiss_callbacks" if request["params"]["thread"] == "ghost" => {
                    json!({"error":"thread: Thread not found (ghost)"})
                }
                "dismiss_callbacks" => json!({"result":{"added":2}}),
                _ => json!({"result":db.clone()}),
            };
            writeln!(connection, "{reply}").unwrap();
        });
        let count = |name: &str| seen.lock().unwrap().iter().filter(|(m, _)| m == name).count();
        // Validation errors name the field and never reach the host's dismiss_callbacks.
        let e = dispatch(&root, "/v1/dismiss-callbacks", json!({"ids":["a"]})).unwrap_err();
        assert!(e.starts_with("thread:"), "{e}");
        let e = dispatch(&root, "/v1/dismiss-callbacks", json!({"thread":"t","ids":"a"})).unwrap_err();
        assert!(e.starts_with("ids:") && e.contains("array"), "{e}");
        let e = dispatch(&root, "/v1/dismiss-callbacks", json!({"thread":"t"})).unwrap_err();
        assert!(e.starts_with("ids:") && e.contains("array"), "{e}");
        let e = dispatch(&root, "/v1/dismiss-callbacks", json!({"thread":"t","ids":["a", 1]})).unwrap_err();
        assert!(e.starts_with("ids:") && e.contains("string"), "{e}");
        let many: Vec<String> = (0..5001).map(|i| i.to_string()).collect();
        let e = dispatch(&root, "/v1/dismiss-callbacks", json!({"thread":"t","ids":many})).unwrap_err();
        assert!(e.starts_with("ids:") && e.contains("5000"), "{e}");
        assert_eq!(count("dismiss_callbacks"), 0);
        // A valid call forwards exactly the thread and ids to the host op.
        let ok = dispatch(
            &root,
            "/v1/dismiss-callbacks",
            json!({"thread":"t","ids":["wake-a","report-b"]}),
        )
        .unwrap();
        assert_eq!(ok, json!({"added":2}));
        assert_eq!(
            seen.lock().unwrap().iter().find(|(m, _)| m == "dismiss_callbacks").unwrap().1,
            json!({"thread":"t","ids":["wake-a","report-b"]})
        );
        // The host's own refusal for an unknown thread comes back with its field prefix intact.
        let e = dispatch(&root, "/v1/dismiss-callbacks", json!({"thread":"ghost","ids":["a"]})).unwrap_err();
        assert!(e.starts_with("thread:") && e.contains("Thread not found"), "{e}");
        // The phone snapshot projection carries the thread's dismissed ids.
        let snapshot = dispatch(&root, "/v1/snapshot", json!({})).unwrap();
        let thread = snapshot["threads"]
            .as_array()
            .unwrap()
            .iter()
            .find(|t| t["id"] == "t")
            .unwrap();
        assert_eq!(thread["dismissed_callbacks"], json!(["wake-a", "report-b"]));
        let mut stop = std::os::unix::net::UnixStream::connect(root.join("host.sock")).unwrap();
        writeln!(stop, "{}", json!({"version":"2","method":"__stop","params":{}})).unwrap();
        host.join().unwrap();
        fs::remove_dir_all(root).unwrap();
    }
}

#[cfg(test)]
mod old_workspace_host_tests {
    use super::*;
    use std::{
        io::{BufRead, BufReader, Write},
        os::unix::net::UnixListener,
    };
    #[test]
    fn older_host_cannot_silently_accept_workspace_edits() {
        let root = std::env::temp_dir().join(format!(
            "fr-old-ws-{}",
            &crate::companion_crypto::random()[..12]
        ));
        fs::create_dir_all(&root).unwrap();
        let socket = UnixListener::bind(root.join("host.sock")).unwrap();
        let mut db = serde_json::to_value(Database::default()).unwrap();
        db["preferences"]
            .as_object_mut()
            .unwrap()
            .remove("workspaces");
        let host = std::thread::spawn(move || {
            for step in 0..3 {
                let (mut connection, _) = socket.accept().unwrap();
                let mut line = String::new();
                BufReader::new(connection.try_clone().unwrap())
                    .read_line(&mut line)
                    .unwrap();
                let request: Value = serde_json::from_str(&line).unwrap();
                assert_eq!(
                    request["method"],
                    ["snapshot", "hello", "snapshot_since"][step]
                );
                // An older host's hello does not advertise the model-sequence flag.
                let reply = if step == 1 {
                    json!({"version":"2"})
                } else {
                    db.clone()
                };
                writeln!(connection, "{}", json!({"result":reply})).unwrap();
            }
        });
        let snapshot = dispatch(&root, "/v1/snapshot", json!({})).unwrap();
        assert_eq!(
            snapshot["hostCapabilities"],
            json!({"schedule_model_sequence":false,"task_routing":1})
        );
        assert!(snapshot.get("workspaces").is_none());
        assert!(dispatch(
            &root,
            "/v1/composer",
            json!({"operation":"save_workspaces","input":{"workspaces":[]}})
        )
        .unwrap_err()
        .contains("background host needs an update"));
        host.join().unwrap();
        fs::remove_dir_all(root).unwrap();
    }
}

#[cfg(test)]
mod scoped_host_transport_tests {
    use super::*;
    use std::{
        io::{BufRead, BufReader, Write},
        os::unix::net::UnixListener,
    };
    #[test]
    fn paged_compatibility_keeps_tools_lazy_and_exposes_older_cursor() {
        let root = std::env::temp_dir().join(format!(
            "fr-page-{}",
            &crate::companion_crypto::random()[..12]
        ));
        fs::create_dir_all(&root).unwrap();
        let socket = UnixListener::bind(root.join("host.sock")).unwrap();
        let worker = std::thread::spawn(move || {
            for step in 0..5 {
                let (mut connection, _) = socket.accept().unwrap();
                let mut line = String::new();
                BufReader::new(connection.try_clone().unwrap())
                    .read_line(&mut line)
                    .unwrap();
                let request: Value = serde_json::from_str(&line).unwrap();
                let reply = if step == 2 {
                    assert_eq!(request["method"], "hello");
                    json!({"result":{"schedule_model_sequence":true,"task_routing":2}})
                } else if step == 0 || step == 3 {
                    let method = if step == 0 {
                        "companion_snapshot"
                    } else {
                        "thread_history"
                    };
                    assert_eq!(request["method"], method);
                    json!({"error":format!("Unknown host command: {method}")})
                } else {
                    assert_eq!(request["method"], "snapshot_since");
                    let mut db = serde_json::to_value(Database::default()).unwrap();
                    db["sessions"] = json!([{"id":"open","project":"p","account":"none","title":"Open","status":"done","updated":1,
                        "messages":(0..125).map(|n|json!({"id":format!("m{n}"),"role":"tool","text":"{}","toolTextBytes":900000,"toolTextHash":"hash"})).collect::<Vec<_>>()}]);
                    json!({"result":db})
                };
                writeln!(connection, "{reply}").unwrap();
            }
        });
        let result = dispatch(
            &root,
            "/v1/snapshot",
            json!({"scoped":true,"paged":true,"thread":"open"}),
        )
        .unwrap();
        assert_eq!(
            result["hostCapabilities"],
            json!({"schedule_model_sequence":true,"task_routing":2})
        );
        let row = &result["threads"][0];
        assert_eq!(row["messages"].as_array().unwrap().len(), 60);
        assert_eq!(row["historyBefore"], "m65");
        assert_eq!(row["messages"][0]["toolTextBytes"], 900000);
        assert_eq!(row["messages"][0]["text"], "{}");
        crate::companion_operations::validate("thread_history").unwrap();
        crate::companion_operations::validate("tool_text").unwrap();
        crate::companion_operations::validate("thread_message").unwrap();
        let older = dispatch(
            &root,
            "/v1/composer",
            json!({"operation":"thread_history","input":{"thread":"open","before":"m65"}}),
        )
        .unwrap();
        assert_eq!(older["before"], "m5");
        worker.join().unwrap();
        fs::remove_dir_all(root).unwrap();
    }
    #[test]
    fn scoped_connection_restores_open_tool_history_without_loading_closed_history() {
        let root = std::env::temp_dir().join(format!(
            "fr-tool-{}",
            &crate::companion_crypto::random()[..12]
        ));
        fs::create_dir_all(&root).unwrap();
        let socket = UnixListener::bind(root.join("host.sock")).unwrap();
        let original = "🦀 tool output ".repeat(12_000);
        let expected = original.clone();
        let hash = freddai_core::desktop_snapshot::text_hash(&original);
        let worker = std::thread::spawn(move || {
            let mut restored = 0;
            loop {
                let (mut connection, _) = socket.accept().unwrap();
                let mut line = String::new();
                BufReader::new(connection.try_clone().unwrap())
                    .read_line(&mut line)
                    .unwrap();
                let request: Value = serde_json::from_str(&line).unwrap();
                let result = if request["method"] == "snapshot_since" {
                    assert_eq!(request["params"]["openThreads"], json!(["open"]));
                    let mut db = serde_json::to_value(Database::default()).unwrap();
                    db["sessions"] = json!([
                        {"id":"open","project":"p","account":"none","title":"Open","status":"done","updated":1,"messages":[{"id":"tool","role":"tool","text":"{}","toolTextBytes":original.len(),"toolTextHash":hash}]},
                        {"id":"closed","project":"p","account":"none","title":"Closed","status":"done","updated":1,"messages":[{"id":"user","role":"user","text":"Unrelated history"}]}]);
                    db
                } else {
                    assert_eq!(request["method"], "tool_text");
                    assert_eq!(request["params"]["hash"], hash);
                    assert_eq!(request["params"]["offset"], restored);
                    let page = freddai_core::desktop_snapshot::text_chunk(
                        &original,
                        restored,
                        Some(&hash),
                    )
                    .unwrap();
                    restored += page["text"].as_str().unwrap().len();
                    page
                };
                writeln!(connection, "{}", json!({"result":result})).unwrap();
                if restored == original.len() {
                    break;
                }
            }
        });
        let result = dispatch(
            &root,
            "/v1/snapshot",
            json!({"scoped":true,"thread":"open"}),
        )
        .unwrap();
        worker.join().unwrap();
        fs::remove_dir_all(root).unwrap();
        assert_eq!(result["threads"][0]["messages"][0]["text"], expected);
        assert_eq!(result["threads"][1]["messages"], json!([]));
        assert_eq!(result["threads"][0]["messagesLoaded"], true);
    }
    #[test]
    fn companion_connects_without_requesting_the_entire_workspace() {
        let root = std::env::temp_dir().join(format!(
            "fr-connect-{}",
            &crate::companion_crypto::random()[..12]
        ));
        fs::create_dir_all(&root).unwrap();
        let socket = UnixListener::bind(root.join("host.sock")).unwrap();
        let worker = std::thread::spawn(move || {
            let (mut connection, _) = socket.accept().unwrap();
            let mut line = String::new();
            BufReader::new(connection.try_clone().unwrap())
                .read_line(&mut line)
                .unwrap();
            let request: Value = serde_json::from_str(&line).unwrap();
            // Model the live failure at its actual RPC boundary, without a 512 MB fixture.
            let reply = if request["method"] == "snapshot_since"
                && request["params"]["openThreads"] == json!([])
            {
                json!({"result":Database::default()})
            } else {
                json!({"error":"Host reply for `snapshot` exceeded 536870912 bytes and was truncated"})
            };
            writeln!(connection, "{reply}").unwrap();
        });
        let result = dispatch(&root, "/v1/snapshot", json!({"scoped":true}));
        worker.join().unwrap();
        fs::remove_dir_all(root).unwrap();
        assert!(
            result.is_ok(),
            "Initial companion connection must use the bounded host projection: {result:?}"
        );
    }
}

#[cfg(test)]
mod scheduled_indicator_tests {
    use super::*;
    #[test]
    fn scheduled_flag_survives_summary_and_full_snapshots() {
        for (schedule_id, scheduled, expected) in [
            (Some("schedule"), false, true),
            (None, true, true),
            (None, false, false),
        ] {
            let mut db = Database::default();
            db.sessions.push(serde_json::from_value(json!({"id":"t","project":"p","account":"","title":"Task","status":"done","updated":1,"messages":[],"schedule_id":schedule_id,"options":{"scheduled":scheduled}})).unwrap());
            for scoped in [false, true] {
                assert_eq!(
                    project_snapshot_selection(&db, None, scoped)["threads"][0]["scheduled"],
                    expected
                );
            }
        }
    }
}

#[cfg(test)]
mod desktop_route_tests {
    use super::*;
    use std::{
        io::{BufRead, BufReader, Write},
        os::unix::net::UnixListener,
    };
    fn device() -> crate::companion_pairing::Device {
        crate::companion_pairing::Device {
            id: crate::companion_crypto::random(),
            name: "Synthetic".into(),
            key: crate::companion_crypto::random(),
            mailbox: crate::companion_crypto::random(),
            paired_at: 0,
            push: None,
            cloud_push: None,
            cloud_push_state: None,
        }
    }
    #[test]
    fn desktop_route_has_composer_sized_body_limit() {
        assert_eq!(body_limit("/v1/desktop"), COMPOSER_LIMIT);
        assert_eq!(body_limit("/v1/snapshot"), LIMIT);
    }
    #[test]
    fn desktop_route_reaches_the_host_and_rejects_bad_requests() {
        let root = std::env::temp_dir().join(format!(
            "fr-desktop-route-{}",
            &crate::companion_crypto::random()[..12]
        ));
        fs::create_dir_all(&root).unwrap();
        let socket = UnixListener::bind(root.join("host.sock")).unwrap();
        let host = std::thread::spawn(move || {
            let (mut connection, _) = socket.accept().unwrap();
            let mut line = String::new();
            BufReader::new(connection.try_clone().unwrap())
                .read_line(&mut line)
                .unwrap();
            let request: Value = serde_json::from_str(&line).unwrap();
            assert_eq!(request["method"], "respond");
            assert_eq!(
                request["params"],
                json!({"session":"s","requestId":"r","allow":true,"answers":{}})
            );
            writeln!(connection, "{}", json!({"result":{"done":true}})).unwrap();
        });
        let d = device();
        let out = dispatch_for_device(&root, &d, "/v1/desktop", json!({"command":"respond","args":{"session":"s","requestId":"r","allow":true,"answers":{}}})).unwrap();
        assert_eq!(out, json!({"done":true}));
        host.join().unwrap();
        // Blocked and unknown commands fail loudly and never reach a host (there is no socket left).
        assert!(dispatch_for_device(
            &root,
            &d,
            "/v1/desktop",
            json!({"command":"google_config_get","args":null})
        )
        .unwrap_err()
        .contains("original Mac"));
        assert_eq!(
            dispatch_for_device(&root, &d, "/v1/desktop", json!({"command":"nope"})).unwrap_err(),
            "Unknown desktop command: nope"
        );
        assert_eq!(
            dispatch_for_device(&root, &d, "/v1/desktop", json!({"args":{}})).unwrap_err(),
            "Missing desktop command"
        );
        fs::remove_dir_all(root).unwrap();
    }
    fn push_root() -> (std::path::PathBuf, crate::companion_pairing::Device) {
        let root = std::env::temp_dir().join(format!(
            "fr-push-token-{}",
            &crate::companion_crypto::random()[..12]
        ));
        let d = device();
        crate::companion_pairing::edit(&root, |r| {
            r.devices.push(d.clone());
            Ok(())
        })
        .unwrap();
        (root, d)
    }
    fn push_op(
        root: &Path,
        d: &crate::companion_pairing::Device,
        input: Value,
    ) -> Result<Value, String> {
        dispatch_for_device(
            root,
            d,
            "/v1/composer",
            json!({"operation":"push_token","input":input}),
        )
    }
    fn stored_push(root: &Path, id: &str) -> Option<crate::companion_pairing::PushRegistration> {
        crate::companion_pairing::edit(root, |r| {
            Ok(r.devices
                .iter()
                .find(|d| d.id == id)
                .and_then(|d| d.push.clone()))
        })
        .unwrap()
    }
    #[test]
    fn cloud_push_registers_clears_and_validates() {
        let (root, d) = push_root();
        assert!(crate::companion_operations::validate("cloud_push").is_ok());
        let op = |input: Value| {
            dispatch_for_device(
                &root,
                &d,
                "/v1/composer",
                json!({"operation":"cloud_push","input":input}),
            )
        };
        let stored = || {
            crate::companion_pairing::edit(&root, |r| {
                Ok(r.devices
                    .iter()
                    .find(|x| x.id == d.id)
                    .map(|x| (x.cloud_push.clone(), x.cloud_push_state.clone()))
                    .unwrap())
            })
            .unwrap()
        };
        let pair = "0123456789abcdef0123456789abcdef";
        assert_eq!(
            op(json!({"pair":pair,"state":"active"})).unwrap(),
            json!({"registered":true})
        );
        assert_eq!(stored().0.unwrap().pair, pair);
        for bad in [
            json!({"pair":"ABCDEF","state":"active"}),
            json!({"pair":"0123456789ABCDEF0123456789ABCDEF","state":"active"}),
            json!({"state":"active"}),
            json!({"pair":null,"state":"active"}),
        ] {
            let e = op(bad).unwrap_err();
            assert!(e.contains("cloud_push.pair must be 32 lowercase hex"), "{e}");
        }
        assert!(op(json!({"pair":pair,"state":"bogus"}))
            .unwrap_err()
            .contains("cloud_push.state"));
        assert!(op(json!({"pair":pair,"state":"failed","detail":"x".repeat(201)}))
            .unwrap_err()
            .contains("cloud_push.detail"));
        assert!(stored().0.is_some(), "rejected requests change nothing");
        assert_eq!(
            op(json!({"pair":null,"state":"permissionDenied","detail":"no"})).unwrap(),
            json!({"registered":false})
        );
        assert_eq!(stored(), (None, Some("permissionDenied".into())));
        let status = crate::companion_pairing::status(&root).unwrap();
        assert_eq!(status["devices"][0]["cloudPush"], false);
        assert_eq!(status["devices"][0]["cloudPushState"], "permissionDenied");
        op(json!({"pair":pair,"state":"active"})).unwrap();
        assert_eq!(stored().1, None);
        let status = crate::companion_pairing::status(&root).unwrap();
        assert_eq!(status["devices"][0]["cloudPush"], true);
        fs::remove_dir_all(root).unwrap();
    }
    #[test]
    fn push_token_registers_overwrites_and_unregisters() {
        let (root, d) = push_root();
        assert!(crate::companion_operations::validate("push_token").is_ok());
        assert_eq!(
            push_op(
                &root,
                &d,
                json!({"platform":"ios","token":"abc123","environment":"sandbox"})
            )
            .unwrap(),
            json!({"registered":true})
        );
        let first = stored_push(&root, &d.id).unwrap();
        assert_eq!(
            (
                first.platform.as_str(),
                first.token.as_str(),
                first.environment.as_str()
            ),
            ("ios", "abc123", "sandbox")
        );
        assert!(first.updated_at > 0);
        push_op(
            &root,
            &d,
            json!({"platform":"ios","token":"ff00","environment":"production"}),
        )
        .unwrap();
        let second = stored_push(&root, &d.id).unwrap();
        assert_eq!(
            (second.token.as_str(), second.environment.as_str()),
            ("ff00", "production")
        );
        assert_eq!(
            push_op(&root, &d, json!({"platform":"ios","token":null})).unwrap(),
            json!({"registered":false})
        );
        assert_eq!(stored_push(&root, &d.id), None);
        fs::remove_dir_all(root).unwrap();
    }
    #[test]
    fn push_token_validation_names_the_field_and_stores_nothing() {
        let (root, d) = push_root();
        let token_err = "push_token.token must be lowercase hex";
        for (input, error) in [
            (
                json!({"platform":"ios","token":"ABCD","environment":"sandbox"}),
                token_err,
            ),
            (
                json!({"platform":"ios","token":"xyz","environment":"sandbox"}),
                token_err,
            ),
            (
                json!({"platform":"ios","token":"","environment":"sandbox"}),
                token_err,
            ),
            (
                json!({"platform":"ios","token":"a".repeat(257),"environment":"sandbox"}),
                token_err,
            ),
            (
                json!({"platform":"ios","token":42,"environment":"sandbox"}),
                token_err,
            ),
            (json!({"platform":"ios","environment":"sandbox"}), token_err),
            (
                json!({"platform":"android","token":"ab","environment":"sandbox"}),
                "push_token.platform must be ios",
            ),
            (
                json!({"token":"ab","environment":"sandbox"}),
                "push_token.platform must be ios",
            ),
            (
                json!({"platform":"ios","token":"ab","environment":"development"}),
                "push_token.environment must be sandbox or production",
            ),
            (
                json!({"platform":"ios","token":"ab"}),
                "push_token.environment must be sandbox or production",
            ),
        ] {
            assert_eq!(
                push_op(&root, &d, input.clone()).unwrap_err(),
                error,
                "{input}"
            );
        }
        assert!(push_op(
            &root,
            &d,
            json!({"platform":"ios","token":"a".repeat(256),"environment":"production"})
        )
        .is_ok());
        fs::remove_dir_all(root).unwrap();
    }
    #[test]
    fn push_token_rejects_an_unknown_device() {
        let (root, d) = push_root();
        let stranger = device();
        assert_eq!(
            push_op(
                &root,
                &stranger,
                json!({"platform":"ios","token":"ab","environment":"sandbox"})
            )
            .unwrap_err(),
            "Device revoked"
        );
        assert_eq!(stored_push(&root, &d.id), None);
        assert!(crate::companion_pairing::edit(&root, |r| Ok(r
            .devices
            .iter()
            .all(|x| x.id != stranger.id)))
        .unwrap());
        fs::remove_dir_all(root).unwrap();
    }
}

#[cfg(test)]
mod host_wait_tests {
    use super::*;
    const UNAVAILABLE: &str = "Freddai host is unavailable. Reopen the app to recover.";
    #[test]
    fn recovers_after_transient_unavailable() {
        let mut calls = 0;
        let r = with_host_wait("t", &[1, 1, 1], || {
            calls += 1;
            if calls <= 2 {
                Err(UNAVAILABLE.to_string())
            } else {
                Ok(calls)
            }
        });
        assert_eq!(r, Ok(3));
        assert_eq!(calls, 3);
    }
    #[test]
    fn exhausts_with_original_error() {
        let mut calls = 0;
        let r: Result<(), String> = with_host_wait("t", &[1, 1, 1], || {
            calls += 1;
            Err(UNAVAILABLE.to_string())
        });
        assert_eq!(r, Err(UNAVAILABLE.to_string()));
        assert_eq!(calls, 4);
    }
    #[test]
    fn other_errors_return_immediately() {
        let mut calls = 0;
        let r: Result<(), String> = with_host_wait("t", &[1, 1, 1], || {
            calls += 1;
            Err("Unknown thread".to_string())
        });
        assert_eq!(r, Err("Unknown thread".to_string()));
        assert_eq!(calls, 1);
    }
    #[test]
    fn success_is_not_retried() {
        let mut calls = 0;
        assert_eq!(
            with_host_wait("t", &[1], || {
                calls += 1;
                Ok::<_, String>(7)
            }),
            Ok(7)
        );
        assert_eq!(calls, 1);
    }
    #[test]
    fn scout_secrets_and_mail_composition_are_refused_before_reaching_the_host() {
        let root = std::env::temp_dir().join("freddai-scout-refused-nohost");
        for (op, needle) in [
            ("openrouter_set_key", "stay on your Mac"),
            ("connectors_connect", "stay on your Mac"),
            ("scout_mail_send", "not available on your phone"),
            ("scout_skill_write_text", "skills"),
            ("scout_import_run", "Importing"),
        ] {
            let error =
                dispatch(&root, "/v1/composer", json!({"operation": op, "input": {}})).unwrap_err();
            assert!(error.contains(needle), "{op}: {error}");
        }
        assert_eq!(
            dispatch(
                &root,
                "/v1/composer",
                json!({"operation": "scout_notes_restore", "input": {}})
            )
            .unwrap_err(),
            "Unknown composer operation"
        );
    }
    #[test]
    fn composer_start_and_reply_requests_log_one_structured_line_without_payloads() {
        // Every line carries `ts=<epoch ms>` so request rates can be measured; strip it for the exact comparisons.
        let strip = |line: String| {
            let (head, rest) = line.split_once(" ts=").unwrap();
            assert!(rest.split(' ').next().unwrap().parse::<u128>().is_ok());
            format!("{head}{}", &rest[rest.find(' ').unwrap()..])
        };
        let ok = strip(
            request_log_line(
                "/v1/composer",
                &json!({"operation":"manager_ensure","input":{"project":"p1"}}),
                true,
                12,
                None,
            )
            .unwrap(),
        );
        assert_eq!(
            ok,
            "companion.server.composer op=manager_ensure project=p1 ok=true elapsed_ms=12 error=-"
        );
        let failed = strip(
            request_log_line(
                "/v1/composer",
                &json!({"operation":"manager_ensure"}),
                false,
                3,
                Some("Project not found\nsecond line"),
            )
            .unwrap(),
        );
        assert_eq!(failed, "companion.server.composer op=manager_ensure project=- ok=false elapsed_ms=3 error=Project not found second line");
        // Chief ops name their scope; other ops do not grow a project field.
        assert_eq!(
            strip(
                request_log_line(
                    "/v1/composer",
                    &json!({"operation":"commander_state","input":{"project":null}}),
                    true,
                    1,
                    None
                )
                .unwrap()
            ),
            "companion.server.composer op=commander_state project=- ok=true elapsed_ms=1 error=-"
        );
        assert_eq!(
            strip(
                request_log_line(
                    "/v1/composer",
                    &json!({"operation":"day_summary","input":{"project":"p1"}}),
                    true,
                    1,
                    None
                )
                .unwrap()
            ),
            "companion.server.composer op=day_summary ok=true elapsed_ms=1 error=-"
        );
        assert_eq!(
            strip(
                request_log_line(
                    "/v1/start",
                    &json!({"project":"p1","prompt":"secret text"}),
                    false,
                    5,
                    Some("Choose an agent account")
                )
                .unwrap()
            ),
            "companion.server.start project=p1 ok=false elapsed_ms=5 error=Choose an agent account"
        );
        assert!(
            strip(request_log_line("/v1/reply", &json!({}), true, 1, None).unwrap())
                .starts_with("companion.server.reply ok=true")
        );
        assert!(request_log_line("/v1/snapshot", &json!({}), true, 1, None).is_none());
        assert!(
            request_log_line(
                "/v1/composer",
                &json!({"operation":"x"}),
                false,
                1,
                Some(&"e".repeat(900))
            )
            .unwrap()
            .len()
                < 400
        );
    }
    #[test]
    fn thread_reply_forwards_cursor_and_clamped_wait_and_names_bad_fields() {
        let seen = std::cell::RefCell::new(vec![]);
        let host = |input: Value| {
            seen.borrow_mut().push(input);
            Ok(json!({"cursor":"c2","held":true}))
        };
        let out = thread_reply(
            &json!({"thread":"t1","cursor":"c1","wait_ms":999999}),
            &host,
        )
        .unwrap();
        assert_eq!(out["cursor"], "c2");
        assert_eq!(
            seen.borrow()[0],
            json!({"thread":"t1","cursor":"c1","waitMs":15000})
        );
        thread_reply(&json!({"thread":"t1"}), &host).unwrap();
        assert_eq!(
            seen.borrow()[1],
            json!({"thread":"t1","cursor":null,"waitMs":0})
        );
        let e = thread_reply(&json!({}), &host).unwrap_err();
        assert!(e.starts_with("thread_reply.thread is required"), "{e}");
        assert!(thread_reply(&json!({"thread":"t","cursor":5}), &host)
            .unwrap_err()
            .contains("thread_reply.cursor"));
        assert!(thread_reply(&json!({"thread":"t","wait_ms":"soon"}), &host)
            .unwrap_err()
            .contains("thread_reply.wait_ms"));
        assert_eq!(
            seen.borrow().len(),
            2,
            "invalid input never reaches the host"
        );
    }
    #[test]
    fn thread_reply_surfaces_unknown_thread_and_old_hosts_loudly() {
        let unknown = thread_reply(&json!({"thread":"nope"}), &|_| {
            Err("thread_reply.thread: unknown thread \"nope\"".into())
        })
        .unwrap_err();
        assert!(
            unknown.contains("thread_reply.thread") && unknown.contains("nope"),
            "{unknown}"
        );
        let old = thread_reply(&json!({"thread":"t"}), &|_| {
            Err("Unknown host command: thread_reply_state".into())
        })
        .unwrap_err();
        assert!(
            old.contains("too old") && old.contains("Reopen Freddai"),
            "{old}"
        );
    }
    #[test]
    fn call_prewarm_validates_input_then_touches_lease_and_prewarms() {
        let calls = std::cell::RefCell::new(vec![]);
        let touch = || calls.borrow_mut().push("lease");
        let warm = || calls.borrow_mut().push("prewarm");
        assert_eq!(
            call_prewarm(&json!({}), &touch, &warm),
            Ok(json!({"started":true}))
        );
        assert!(call_prewarm(&Value::Null, &touch, &warm).is_ok());
        assert!(call_prewarm(&json!({"thread":"t1"}), &touch, &warm).is_ok());
        assert_eq!(
            *calls.borrow(),
            vec!["lease", "prewarm", "lease", "prewarm", "lease", "prewarm"]
        );
        for bad in [
            json!("x"),
            json!(5),
            json!({"thread":5}),
            json!({"thread":"x".repeat(201)}),
        ] {
            let e = call_prewarm(&bad, &touch, &warm).unwrap_err();
            assert!(e.starts_with("call_prewarm"), "{e}");
        }
        assert_eq!(
            calls.borrow().len(),
            6,
            "invalid input never starts a prewarm"
        );
    }
    #[test]
    fn call_prewarm_returns_without_waiting_for_the_model_load() {
        // The real prewarm on a root with no voice model: the load runs (and fails, loudly, in its own thread) after we return.
        let root =
            std::env::temp_dir().join(format!("freddai-call-prewarm-{}", std::process::id()));
        let started = Instant::now();
        let out = call_prewarm(&json!({}), &|| {}, &|| {
            crate::voice::prewarm_call(&root, "phone")
        })
        .unwrap();
        assert_eq!(out, json!({"started":true}));
        assert!(
            started.elapsed() < Duration::from_millis(250),
            "took {:?}",
            started.elapsed()
        );
    }
    #[test]
    fn call_debug_events_is_an_ungated_known_operation_with_named_validation_errors() {
        assert!(is_ungated_composer_operation(Some("call_debug_events")));
        assert_eq!(
            crate::companion_operations::validate("call_debug_events"),
            Ok(())
        );
        let root = std::env::temp_dir().join(format!("cde-{}-{}", std::process::id(), epoch_ms()));
        std::fs::create_dir_all(&root).unwrap();
        let err = crate::voice::call_debug::ingest_batch(&root, "phone", &json!({"events": []}))
            .unwrap_err();
        assert!(err.contains("call_debug_events.session"), "{err}");
        let _ = std::fs::remove_dir_all(&root);
    }
    #[test]
    fn call_debug_set_is_an_ungated_known_operation() {
        assert!(is_ungated_composer_operation(Some("call_debug_set")));
        assert_eq!(
            crate::companion_operations::validate("call_debug_set"),
            Ok(())
        );
    }
    #[test]
    fn call_prewarm_is_an_ungated_known_operation() {
        assert!(is_ungated_composer_operation(Some("call_prewarm")));
        assert_eq!(
            crate::companion_operations::validate("call_prewarm"),
            Ok(())
        );
    }
    #[test]
    fn reply_plan_keeps_the_former_validation_and_messages() {
        let opts = || message_options(&Value::Null, "r1").unwrap();
        let target = |status: &str, pending: bool, resumable: bool, duplicate: bool| json!({"status":status,"pending":pending,"resumable":resumable,"duplicate":duplicate});
        assert!(matches!(
            reply_plan(&target("idle", false, true, true), opts(), false, None),
            Ok(ReplyPlan::Duplicate)
        ));
        assert_eq!(
            reply_plan(&target("idle", true, true, false), opts(), false, None)
                .err()
                .unwrap(),
            "This thread needs a decision on your Mac before continuing."
        );
        assert_eq!(
            reply_plan(&target("done", false, false, false), opts(), false, None)
                .err()
                .unwrap(),
            "This conversation cannot be resumed. Start a new thread."
        );
        match reply_plan(&target("running", false, false, false), opts(), false, None).unwrap() {
            ReplyPlan::Dispatch { command, options } => {
                assert_eq!(command, "queue_message");
                assert!(options.queue_if_busy && options.auto_dispatch);
            }
            ReplyPlan::Duplicate => panic!("expected a dispatch"),
        }
        match reply_plan(&target("running", false, true, false), opts(), true, None).unwrap() {
            ReplyPlan::Dispatch { command, .. } => assert_eq!(command, "steer_message"),
            ReplyPlan::Duplicate => panic!("expected a dispatch"),
        }
        match reply_plan(&target("done", false, true, false), opts(), false, None).unwrap() {
            ReplyPlan::Dispatch { command, .. } => assert_eq!(command, "launch"),
            ReplyPlan::Duplicate => panic!("expected a dispatch"),
        }
        let mut retry = opts();
        retry.retry_failed = true;
        assert_eq!(
            reply_plan(&target("done", false, true, false), retry, false, None)
                .err()
                .as_deref(),
            Some("Only a failed turn can be retried in place.")
        );
        let mut retry = opts();
        retry.retry_failed = true;
        match reply_plan(&target("failed", false, false, false), retry, false, None).unwrap() {
            ReplyPlan::Dispatch { command, options } => {
                assert!(command == "launch" && !options.queue_if_busy)
            }
            ReplyPlan::Duplicate => panic!("expected a dispatch"),
        }
    }
    #[test]
    fn reply_validates_the_body_before_any_host_call() {
        let root =
            std::env::temp_dir().join(format!("freddai-reply-nohost-{}", std::process::id()));
        assert_eq!(
            reply(&root, &json!({"thread":"t"})).unwrap_err(),
            "Missing prompt"
        );
        assert_eq!(
            reply(&root, &json!({"thread":"t","prompt":"p"})).unwrap_err(),
            "Missing requestId"
        );
        assert_eq!(
            reply(
                &root,
                &json!({"thread":"t","prompt":"x".repeat(64001),"requestId":"r"})
            )
            .unwrap_err(),
            "Message is too long"
        );
    }
    #[test]
    fn external_open_opens_granted_urls_verbatim_and_refuses_the_rest() {
        let root = std::env::temp_dir().join(format!("freddai-ext-open-{}", std::process::id()));
        let opened = std::cell::RefCell::new(Vec::<String>::new());
        let open = |u: &str| {
            opened.borrow_mut().push(u.to_string());
            Ok(())
        };
        let bad = preview_open_external_with(
            &root,
            &json!({"threadId":"t","url":"http://example.com:45871/"}),
            &open,
        );
        assert_eq!(bad.unwrap_err(), "external_open_invalid_url");
        let no_thread =
            preview_open_external_with(&root, &json!({"url":"http://localhost:45871/"}), &open);
        assert_eq!(no_thread.unwrap_err(), "external_open_invalid_url");
        crate::preview_host::grant_port(45871, "test").unwrap();
        let url = "http://0.0.0.0:45871/a?b=1#c";
        assert_eq!(
            preview_open_external_with(&root, &json!({"threadId":"t","url":url}), &open).unwrap(),
            json!({"ok":true})
        );
        assert_eq!(*opened.borrow(), vec![url.to_string()]);
        let failing = |_: &str| Err("no browser".to_string());
        let e = preview_open_external_with(&root, &json!({"threadId":"t","url":url}), &failing)
            .unwrap_err();
        assert_eq!(e, "external_open_failed: no browser");
    }
    #[test]
    fn long_polls_and_uploads_skip_the_global_gate_but_snapshots_do_not() {
        for op in [
            "thread_reply",
            "transcribe",
            "upload",
            "preview_open",
            "client_log",
            "local_speech",
        ] {
            assert!(is_ungated_composer_operation(Some(op)), "{op}");
        }
        for op in ["queue", "thread_history", "voice", "start"] {
            assert!(!is_ungated_composer_operation(Some(op)), "{op}");
        }
        assert!(!is_ungated_composer_operation(None));
        assert_eq!(
            crate::companion_operations::validate("thread_reply"),
            Ok(())
        );
    }
    #[test]
    fn client_log_accepts_named_events_and_rejects_bad_names() {
        assert_eq!(
            client_log(&json!({"event":"manager.first_send.begin","detail":{"project":"p1"}})),
            Ok(Value::Null)
        );
        assert!(client_log(&json!({"event":"has space"})).is_err());
        assert!(client_log(&json!({"event":""})).is_err());
        assert!(client_log(&json!({"detail":"no event"})).is_err());
        assert_eq!(crate::companion_operations::validate("client_log"), Ok(()));
    }
    #[test]
    fn client_diag_accepts_line_batches_and_rejects_bad_shapes() {
        assert_eq!(
            client_diag(
                "DiPhone",
                &json!({"lines":["nav#1 t=1 [commander-diag] main.BLOCKED >1.5s","nav#2 t=2 x"]})
            ),
            Ok(Value::Null)
        );
        assert!(client_diag("DiPhone", &json!({})).is_err());
        assert!(client_diag("DiPhone", &json!({"lines":[1]})).is_err());
        assert!(client_diag("DiPhone", &json!({"lines":vec!["x";201]})).is_err());
    }
    #[test]
    fn client_log_nav_channel_has_its_own_larger_budget() {
        // The nav budget (300/min) is independent of the general one: 250 nav events all pass in one window.
        for i in 0..250 {
            assert_eq!(
                client_log(&json!({"event":"nav","detail":{"seq":i}})),
                Ok(Value::Null),
                "nav event {i}"
            );
        }
        assert_eq!(
            client_log(&json!({"event":"perf.loop","detail":{}})),
            Ok(Value::Null)
        );
    }
}

#[cfg(test)]
mod synced_snapshot_tests {
    use super::*;
    use std::{
        io::{BufRead, BufReader, Write},
        os::unix::net::UnixListener,
        sync::Arc,
    };
    /// A tiny model of the host's `snapshot_since`: sessions with a change revision, messages with a change revision.
    #[derive(Clone)]
    struct Model {
        boot: String,
        revision: u64,
        sessions: Vec<(String, u64, Vec<(String, u64)>)>,
        queue_for: Option<String>,
        requests: Vec<Value>,
        archived: Vec<String>,
        deleted: Vec<String>,
        /// A host from before `phoneSessionIds` existed.
        legacy_host: bool,
        /// Private threads and their owning device (`None` = the Mac).
        private: Vec<(String, Option<String>)>,
    }
    impl Model {
        fn new() -> Self {
            let mut m = Model {
                boot: "boot-1".into(),
                revision: 1,
                sessions: vec![],
                queue_for: None,
                requests: vec![],
                archived: vec!["a1".into()],
                deleted: vec!["d1".into()],
                legacy_host: false,
                private: vec![],
            };
            // `a1` (archived) and `d1` (soft-deleted) stay unchanged and sit around the visible threads.
            for id in ["a1", "t1", "d1", "t2", "t3"] {
                m.sessions
                    .push((id.into(), 1, vec![(format!("{id}-m1"), 1)]));
            }
            m
        }
        fn touch(&mut self, id: &str, new_message: Option<&str>) {
            self.revision += 1;
            let rev = self.revision;
            let s = self.sessions.iter_mut().find(|s| s.0 == id).unwrap();
            s.1 = rev;
            if let Some(m) = new_message {
                s.2.push((m.into(), rev));
            }
        }
        fn set_archived(&mut self, id: &str, on: bool) {
            self.archived.retain(|a| a != id);
            if on {
                self.archived.push(id.into());
            }
            self.touch(id, None);
        }
        fn visible(&self, id: &str) -> bool {
            !self.archived.iter().any(|a| a == id) && !self.deleted.iter().any(|d| d == id)
        }
        fn session(
            &self,
            s: &(String, u64, Vec<(String, u64)>),
            messages: Vec<&(String, u64)>,
            loaded: bool,
        ) -> Value {
            let owner = self.private.iter().find(|p| p.0 == s.0);
            json!({"private":owner.is_some(),"private_owner":owner.and_then(|p| p.1.clone()),"id":s.0,"archived":self.archived.contains(&s.0),"deleted_at":if self.deleted.contains(&s.0) { json!(5) } else { Value::Null },"project":"p","account":"a","title":format!("Thread {}", s.0),"status":"done","updated":s.1,"transcriptLoaded":loaded,"historyBefore":null,
                "messages":messages.iter().map(|m|json!({"id":m.0,"role":"assistant","text":format!("text {}", m.0)})).collect::<Vec<_>>()})
        }
        fn since(&self, params: &Value) -> Value {
            let revision = params["revision"].as_u64().unwrap_or(0);
            let same = params["hostId"].as_str() == Some(self.boot.as_str());
            let open: Vec<&str> = params["openThreads"]
                .as_array()
                .unwrap()
                .iter()
                .filter_map(Value::as_str)
                .collect();
            let have: Option<Vec<&str>> = params["loadedThreads"]
                .as_array()
                .map(|a| a.iter().filter_map(Value::as_str).collect());
            let whole: Vec<&str> = open
                .iter()
                .copied()
                .filter(|id| have.as_ref().is_some_and(|h| !h.contains(id)))
                .collect();
            if same && revision == self.revision && whole.is_empty() {
                return json!({"revision":self.revision,"hostId":self.boot,"unchanged":true});
            }
            let full = !same || revision == 0 || revision > self.revision;
            let mut value = serde_json::to_value(Database::default()).unwrap();
            let mut sessions = vec![];
            let mut message_ids = serde_json::Map::new();
            for s in &self.sessions {
                if !(full || s.1 > revision || whole.contains(&s.0.as_str())) {
                    continue;
                }
                let is_open = open.contains(&s.0.as_str());
                if is_open && !full && !whole.contains(&s.0.as_str()) {
                    message_ids.insert(
                        s.0.clone(),
                        json!(s.2.iter().map(|m| m.0.clone()).collect::<Vec<_>>()),
                    );
                    sessions.push(self.session(
                        s,
                        s.2.iter().filter(|m| m.1 > revision).collect(),
                        true,
                    ));
                } else {
                    sessions.push(self.session(
                        s,
                        if is_open {
                            s.2.iter().collect()
                        } else {
                            vec![]
                        },
                        is_open,
                    ));
                }
            }
            value["sessions"] = json!(sessions);
            if let Some(q) = &self.queue_for {
                value["queues"] = json!([{"session":q,"paused":false,"error":null,"messages":[{"id":"q1","prompt":"later","options":{},"dispatch":null}]}]);
            }
            value["revision"] = json!(self.revision);
            value["hostId"] = json!(self.boot);
            value["full"] = json!(full);
            value["sessionIds"] = json!(self
                .sessions
                .iter()
                .map(|s| s.0.clone())
                .collect::<Vec<_>>());
            if !self.legacy_host {
                value["phoneSessionIds"] = json!(self
                    .sessions
                    .iter()
                    .filter(|s| self.visible(&s.0))
                    .map(|s| s.0.clone())
                    .collect::<Vec<_>>());
            }
            value["desktopProjection"] = json!(true);
            if !self.private.is_empty() {
                value["privateOwners"] = json!(self.private.iter().cloned().collect::<std::collections::BTreeMap<_, _>>());
            }
            if !message_ids.is_empty() {
                value["messageIds"] = Value::Object(message_ids);
            }
            value
        }
    }
    fn serve(tag: &str) -> (PathBuf, Arc<Mutex<Model>>) {
        let root = std::env::temp_dir().join(format!(
            "fr-{tag}-{}",
            &crate::companion_crypto::random()[..12]
        ));
        fs::create_dir_all(&root).unwrap();
        let socket = UnixListener::bind(root.join("host.sock")).unwrap();
        let model = Arc::new(Mutex::new(Model::new()));
        let shared = model.clone();
        std::thread::spawn(move || {
            while let Ok((mut connection, _)) = socket.accept() {
                let mut line = String::new();
                BufReader::new(connection.try_clone().unwrap())
                    .read_line(&mut line)
                    .unwrap();
                let request: Value = serde_json::from_str(&line).unwrap_or(Value::Null);
                let reply = match request["method"].as_str() {
                    Some("snapshot_since") => {
                        let mut m = shared.lock().unwrap();
                        m.requests.push(request["params"].clone());
                        json!({"result":m.since(&request["params"])})
                    }
                    Some("hello") => json!({"result":{"schedule_model_sequence":true}}),
                    other => {
                        json!({"error":format!("Unknown host command: {}", other.unwrap_or("-"))})
                    }
                };
                let _ = writeln!(connection, "{reply}");
            }
        });
        (root, model)
    }
    fn ask(root: &Path, body: Value) -> Value {
        dispatch(root, "/v1/snapshot", body).unwrap()
    }
    fn ids(v: &Value, key: &str) -> Vec<String> {
        v[key]
            .as_array()
            .unwrap()
            .iter()
            .map(|r| r.as_str().or(r["id"].as_str()).unwrap().to_owned())
            .collect()
    }
    /// The phone's merge, as the TS engine does it: unchanged rows keep their previous object, `messageIds` orders merged transcripts.
    fn apply(prev: &Value, delta: &Value) -> Value {
        let mut next = prev.clone();
        for (k, v) in delta.as_object().unwrap() {
            if !["sync", "threads", "threadIds", "messageIds"].contains(&k.as_str()) {
                next[k] = v.clone();
            }
        }
        let fresh: std::collections::HashMap<String, &Value> = delta["threads"]
            .as_array()
            .unwrap()
            .iter()
            .map(|r| (r["id"].as_str().unwrap().to_owned(), r))
            .collect();
        let old: std::collections::HashMap<String, &Value> = prev["threads"]
            .as_array()
            .unwrap()
            .iter()
            .map(|r| (r["id"].as_str().unwrap().to_owned(), r))
            .collect();
        let mut rows = vec![];
        for id in ids(delta, "threadIds") {
            let mut row = fresh
                .get(&id)
                .or(old.get(&id))
                .map(|r| (*r).clone())
                .unwrap();
            if let (Some(order), Some(previous)) =
                (delta["messageIds"][&id].as_array(), old.get(&id))
            {
                if fresh.contains_key(&id) {
                    let mut by_id = std::collections::HashMap::new();
                    for m in previous["messages"]
                        .as_array()
                        .unwrap()
                        .iter()
                        .chain(row["messages"].as_array().unwrap())
                    {
                        by_id.insert(m["id"].as_str().unwrap().to_owned(), m.clone());
                    }
                    row["messages"] = json!(order
                        .iter()
                        .map(|i| by_id[i.as_str().unwrap()].clone())
                        .collect::<Vec<_>>());
                }
            }
            rows.push(row);
        }
        next["threads"] = json!(rows);
        next
    }
    fn cursor(v: &Value) -> Value {
        json!({"revision":v["sync"]["revision"],"hostId":v["sync"]["hostId"],"accountsKey":v["sync"]["accountsKey"]})
    }
    fn request(cursor: &Value, open: &[&str], loaded: &[&str]) -> Value {
        let mut body = cursor.clone();
        body["openThreads"] = json!(open);
        body["loadedThreads"] = json!(loaded);
        body
    }
    fn device() -> crate::companion_pairing::Device {
        crate::companion_pairing::Device {
            id: crate::companion_crypto::random(),
            name: "Synthetic".into(),
            key: crate::companion_crypto::random(),
            mailbox: crate::companion_crypto::random(),
            paired_at: 0,
            push: None,
            cloud_push: None,
            cloud_push_state: None,
        }
    }
    fn with_private(model: &Arc<Mutex<Model>>) {
        let mut m = model.lock().unwrap();
        for (id, owner) in [("pv-own", Some("dev-1")), ("pv-other", Some("dev-2")), ("pv-mac", None)] {
            m.sessions.push((id.into(), 1, vec![(format!("{id}-m1"), 1)]));
            m.private.push((id.into(), owner.map(str::to_owned)));
        }
        m.revision += 1;
    }
    #[test]
    fn a_private_thread_reaches_only_the_device_that_started_it() {
        let (root, model) = serve("sync-private");
        // Nothing private yet: the lists are exactly what they were.
        let plain = ask(&root, json!({"revision":0,"openThreads":[],"deviceId":"dev-1"}));
        assert_eq!(ids(&plain, "threadIds"), ["t1", "t2", "t3"]);
        assert!(plain["threads"].as_array().unwrap().iter().all(|r| r.get("private").is_none()));
        with_private(&model);
        let owner = ask(&root, json!({"revision":0,"openThreads":["pv-own"],"deviceId":"dev-1"}));
        assert_eq!(ids(&owner, "threadIds"), ["t1", "t2", "t3", "pv-own"]);
        let row = owner["threads"].as_array().unwrap().iter().find(|r| r["id"] == "pv-own").unwrap();
        assert_eq!((row["private"].clone(), row["privateOwner"].clone()), (json!(true), json!("dev-1")));
        assert_eq!(row["messagesLoaded"], true);
        for viewer in ["dev-2", "dev-3"] {
            let other = ask(&root, json!({"revision":0,"openThreads":["pv-own","pv-mac"],"deviceId":viewer}));
            let rows = ids(&other, "threads");
            let order = ids(&other, "threadIds");
            for hidden in ["pv-own", "pv-mac"] {
                assert!(!rows.iter().any(|r| r == hidden) && !order.iter().any(|r| r == hidden), "{viewer} saw {hidden}");
            }
            assert_eq!(order.contains(&"pv-other".to_string()), viewer == "dev-2");
        }
        // A delta must not re-add a private thread that did not change.
        let first = ask(&root, json!({"revision":0,"openThreads":[],"deviceId":"dev-3"}));
        model.lock().unwrap().touch("t2", None);
        let mut body = request(&cursor(&first), &[], &[]);
        body["deviceId"] = json!("dev-3");
        let delta = ask(&root, body);
        assert_eq!(delta["sync"]["kind"], "delta");
        assert_eq!(ids(&delta, "threadIds"), ["t1", "t2", "t3"]);
        let _ = fs::remove_dir_all(root);
    }
    #[test]
    fn the_device_id_comes_from_the_session_never_from_the_request_body() {
        let (root, model) = serve("sync-private-spoof");
        with_private(&model);
        let mut intruder = device();
        intruder.id = "dev-2".into();
        // The body claims to be the owner; the authenticated device is not.
        let result = dispatch_for_device(&root, &intruder, "/v1/snapshot", json!({"revision":0,"openThreads":["pv-own"],"deviceId":"dev-1"})).unwrap();
        assert!(!ids(&result, "threadIds").iter().any(|i| i == "pv-own"));
        let mut owner = device();
        owner.id = "dev-1".into();
        let result = dispatch_for_device(&root, &owner, "/v1/snapshot", json!({"revision":0,"openThreads":[],"deviceId":"dev-9"})).unwrap();
        assert!(ids(&result, "threadIds").iter().any(|i| i == "pv-own"));
        let _ = fs::remove_dir_all(root);
    }
    #[test]
    fn private_threads_only_answer_actions_replies_decisions_and_modes_from_their_owner() {
        // The guard every route shares: the owner passes, any other device and a device-less call do not.
        assert!(private_access(false, None, None).is_ok());
        assert!(private_access(true, Some("dev-1"), Some("dev-1")).is_ok());
        for device in [Some("dev-2"), None] {
            assert_eq!(private_access(true, Some("dev-1"), device).unwrap_err(), "Thread unavailable");
        }
        assert!(private_access(true, None, Some("dev-1")).is_err(), "a Mac-owned thread belongs to no phone");
        assert!(private_access(true, None, None).is_err());
        // The phone never chooses the owner: `message_options` takes the private request only.
        let options = message_options(&json!({"private":true,"private_owner":"dev-1"}), "r1").unwrap();
        assert!(options.private && options.private_owner.is_none());
        assert!(!message_options(&json!({}), "r2").unwrap().private);
    }
    #[test]
    fn purge_is_accepted_only_from_the_owner_of_a_private_thread() {
        let (root, model) = serve("sync-private-purge");
        with_private(&model);
        // The fake host answers `snapshot_since` (the thread lookup), `reply_target` is unknown to it.
        let attempt = |device: Option<&str>, thread: &str, action: &str| {
            let mut body = json!({"thread":thread,"action":action});
            if let Some(d) = device {
                body["deviceId"] = json!(d);
            }
            dispatch(&root, "/v1/action", body)
        };
        assert_eq!(attempt(Some("dev-2"), "pv-own", "purge").unwrap_err(), "Thread unavailable");
        assert_eq!(attempt(None, "pv-own", "purge").unwrap_err(), "Thread unavailable");
        assert_eq!(attempt(Some("dev-1"), "pv-mac", "purge").unwrap_err(), "Thread unavailable");
        assert_eq!(attempt(Some("dev-2"), "pv-own", "stop").unwrap_err(), "Thread unavailable");
        assert!(attempt(Some("dev-1"), "pv-own", "delete").unwrap_err().contains("Close a private thread"));
        assert!(attempt(Some("dev-1"), "t1", "purge").unwrap_err().contains("Only a private thread"));
        let _ = fs::remove_dir_all(root);
    }
    #[test]
    fn without_cursor_fields_the_phone_gets_todays_full_snapshot_without_sync() {
        let (root, _) = serve("sync-legacy");
        let result = ask(&root, json!({"scoped":true,"paged":false,"thread":"t1"}));
        assert!(result.get("sync").is_none() && result.get("threadIds").is_none());
        assert_eq!(ids(&result, "threads"), ["t1", "t2", "t3"]);
        let _ = fs::remove_dir_all(root);
    }
    #[test]
    fn server_answers_full_then_unchanged_then_a_delta_with_only_the_changed_thread() {
        let (root, model) = serve("sync-kinds");
        let full = ask(&root, json!({"revision":0,"openThreads":["t1"]}));
        assert_eq!(full["sync"]["kind"], "full");
        assert_eq!(ids(&full, "threads"), ["t1", "t2", "t3"]);
        assert_eq!(full["threads"][0]["messagesLoaded"], true);
        assert_eq!(full["threads"][1]["messagesLoaded"], false);
        let c = cursor(&full);
        let same = ask(&root, request(&c, &["t1"], &["t1"]));
        assert_eq!(same["sync"]["kind"], "unchanged");
        assert!(same.get("threads").is_none());
        assert!(
            same["canReorderProjects"] == true,
            "ambient fields still travel with unchanged"
        );
        model.lock().unwrap().touch("t2", Some("t2-m2"));
        let delta = ask(&root, request(&c, &["t1"], &["t1"]));
        assert_eq!(delta["sync"]["kind"], "delta");
        assert_eq!(ids(&delta, "threads"), ["t2"]);
        assert_eq!(ids(&delta, "threadIds"), ["t1", "t2", "t3"]);
        // A revision from the future, or another boot id, is answered in full.
        let ahead = ask(
            &root,
            json!({"revision":99,"hostId":c["hostId"],"accountsKey":c["accountsKey"],"openThreads":[]}),
        );
        assert_eq!(ahead["sync"]["kind"], "full");
        let other = ask(
            &root,
            json!({"revision":2,"hostId":"old-boot","accountsKey":c["accountsKey"],"openThreads":[]}),
        );
        assert_eq!(other["sync"]["kind"], "full");
        let _ = fs::remove_dir_all(root);
    }
    #[test]
    fn delta_applied_to_the_previous_full_equals_a_fresh_full() {
        let (root, model) = serve("sync-equal");
        model.lock().unwrap().queue_for = Some("t3".into());
        let first = ask(&root, json!({"revision":0,"openThreads":["t1"]}));
        let c = cursor(&first);
        {
            let mut m = model.lock().unwrap();
            m.touch("t1", Some("t1-m2"));
            m.touch("t3", None);
        }
        let delta = ask(&root, request(&c, &["t1"], &["t1"]));
        assert_eq!(delta["sync"]["kind"], "delta");
        assert_eq!(ids(&delta, "threads"), ["t1", "t3"]);
        assert_eq!(delta["messageIds"]["t1"], json!(["t1-m1", "t1-m2"]));
        assert_eq!(
            delta["threads"][0]["messages"].as_array().unwrap().len(),
            1,
            "only the new message travels"
        );
        assert_eq!(
            delta["queueByThread"]["t3"]["queued"], 1,
            "queues travel in full on every non-unchanged reply"
        );
        let fresh = ask(&root, json!({"revision":0,"openThreads":["t1"]}));
        let merged = apply(&first, &delta);
        for key in [
            "threads",
            "projects",
            "schedules",
            "accounts",
            "queueByThread",
            "workspaces",
        ] {
            assert_eq!(
                merged[key], fresh[key],
                "{key} differs between delta-applied and fresh full"
            );
        }
        if let Ok(path) = std::env::var("FREDDAI_RECORD_SYNC_FIXTURE") {
            fs::write(
                path,
                serde_json::to_string_pretty(
                    &json!({"first":first,"delta":delta,"fresh":fresh,"openThreads":["t1"]}),
                )
                .unwrap(),
            )
            .unwrap();
        }
        let _ = fs::remove_dir_all(root);
    }
    /// Delta-applied equals a fresh full, where the host has archived and soft-deleted threads that never change.
    fn assert_delta_equals_fresh(first: &Value, delta: &Value, fresh: &Value) {
        let merged = apply(first, delta);
        assert_eq!(
            ids(delta, "threadIds"),
            ids(fresh, "threads"),
            "threadIds must be exactly the rows a fresh full has"
        );
        for key in [
            "threads",
            "projects",
            "schedules",
            "accounts",
            "queueByThread",
            "workspaces",
        ] {
            assert_eq!(
                merged[key], fresh[key],
                "{key} differs between delta-applied and fresh full"
            );
        }
    }
    #[test]
    fn archived_and_deleted_threads_never_appear_in_thread_ids_and_changes_move_them() {
        let (root, model) = serve("sync-archived");
        let first = ask(&root, json!({"revision":0,"openThreads":[]}));
        assert_eq!(ids(&first, "threadIds"), ["t1", "t2", "t3"]);
        let c = cursor(&first);
        // An unrelated change: the unchanged archived and deleted threads stay out of threadIds.
        model.lock().unwrap().touch("t2", Some("t2-m2"));
        let delta = ask(&root, request(&c, &[], &[]));
        assert_eq!(delta["sync"]["kind"], "delta");
        assert_eq!(ids(&delta, "threadIds"), ["t1", "t2", "t3"]);
        assert_delta_equals_fresh(
            &first,
            &delta,
            &ask(&root, json!({"revision":0,"openThreads":[]})),
        );
        let state = apply(&first, &delta);
        // Archiving t2 drops it from the phone through a delta.
        let c2 = cursor(&delta);
        model.lock().unwrap().set_archived("t2", true);
        let archived = ask(&root, request(&c2, &[], &[]));
        assert_eq!(archived["sync"]["kind"], "delta");
        assert_eq!(ids(&archived, "threadIds"), ["t1", "t3"]);
        assert!(
            ids(&archived, "threads").is_empty(),
            "the archived row itself is not sent"
        );
        assert_delta_equals_fresh(
            &state,
            &archived,
            &ask(&root, json!({"revision":0,"openThreads":[]})),
        );
        // Un-archiving brings t2 back as a full row in that delta, in host order.
        let c3 = cursor(&archived);
        model.lock().unwrap().set_archived("t2", false);
        let back = ask(&root, request(&c3, &[], &[]));
        assert_eq!(ids(&back, "threads"), ["t2"]);
        assert_eq!(ids(&back, "threadIds"), ["t1", "t2", "t3"]);
        let state = apply(&state, &archived);
        assert_delta_equals_fresh(
            &state,
            &back,
            &ask(&root, json!({"revision":0,"openThreads":[]})),
        );
        // Un-archiving a thread that was archived from the start also arrives as a row.
        let c4 = cursor(&back);
        model.lock().unwrap().set_archived("a1", false);
        let state = apply(&state, &back);
        let first_row = ask(&root, request(&c4, &[], &[]));
        assert_eq!(ids(&first_row, "threadIds"), ["a1", "t1", "t2", "t3"]);
        assert_eq!(ids(&first_row, "threads"), ["a1"]);
        assert_delta_equals_fresh(
            &state,
            &first_row,
            &ask(&root, json!({"revision":0,"openThreads":[]})),
        );
        let _ = fs::remove_dir_all(root);
    }
    #[test]
    fn a_host_without_phone_session_ids_is_answered_in_full_never_a_wrong_delta() {
        let (root, model) = serve("sync-legacy-host");
        let first = ask(&root, json!({"revision":0,"openThreads":[]}));
        let c = cursor(&first);
        {
            let mut m = model.lock().unwrap();
            m.legacy_host = true;
            m.touch("t2", Some("t2-m2"));
        }
        let reply = ask(&root, request(&c, &[], &[]));
        assert_eq!(reply["sync"]["kind"], "full");
        assert_eq!(ids(&reply, "threadIds"), ["t1", "t2", "t3"]);
        let _ = fs::remove_dir_all(root);
    }
    #[test]
    fn a_thread_the_phone_does_not_hold_is_sent_whole_and_a_stale_accounts_key_forces_full() {
        let (root, model) = serve("sync-whole");
        let first = ask(&root, json!({"revision":0,"openThreads":[]}));
        let c = cursor(&first);
        model.lock().unwrap().touch("t2", Some("t2-m2"));
        let opened = ask(&root, request(&c, &["t2"], &[]));
        assert_eq!(opened["sync"]["kind"], "delta");
        assert_eq!(
            opened["threads"][0]["messages"].as_array().unwrap().len(),
            2,
            "not held, so every message is sent"
        );
        assert!(opened.get("messageIds").is_none());
        let mut stale = request(&c, &[], &[]);
        stale["accountsKey"] = json!("not-the-key");
        let forced = ask(&root, stale);
        assert_eq!(forced["sync"]["kind"], "full");
        let _ = fs::remove_dir_all(root);
    }
    #[test]
    fn malformed_scope_fails_loudly_naming_the_field() {
        let (root, _) = serve("sync-bad");
        let error = dispatch(
            &root,
            "/v1/snapshot",
            json!({"revision":0,"openThreads":"t1"}),
        )
        .unwrap_err();
        assert!(error.contains("Invalid openThreads"), "{error}");
        let error = dispatch(
            &root,
            "/v1/snapshot",
            json!({"revision":0,"loadedThreads":[1]}),
        )
        .unwrap_err();
        assert!(error.contains("Invalid loadedThreads"), "{error}");
        let _ = fs::remove_dir_all(root);
    }
}
