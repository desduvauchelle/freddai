//! Bridge for a background host that predates "Master Chief messages never wait for a reserve".
//!
//! An installed update only reaches a busy host through its idle handshake, which can take hours. Until then the old
//! host still parks the owner's own message to Master Chief as `usage_wait`. The desktop app (which is already the new
//! build) reads the stored queues here, read-only, and sends each such message with the host's own "Send now"
//! (`queue_action interrupt`): the same queue entry, so it is delivered once. Used only while the host is an old build.
use crate::runtime::ThreadQueue;
use serde_json::Value;
use std::path::Path;

/// `(thread, message)` of every message the owner sent to Master Chief or a manager, and every follow-up the chief
/// sent to a thread, that sits in a queue paused for usage on a thread with no turn running. Reads `workspace.db` read-only; never writes.
pub fn held(root: &Path) -> Result<Vec<(String, String)>, String> {
    let db = rusqlite::Connection::open_with_flags(
        root.join("workspace.db"),
        rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY | rusqlite::OpenFlags::SQLITE_OPEN_NO_MUTEX,
    )
    .map_err(|e| format!("open workspace.db: {e}"))?;
    let kv = |key: &str| -> Result<Value, String> {
        let text: String = db
            .query_row("select value from kv where key = ?1", [key], |r| r.get(0))
            .map_err(|e| format!("read {key}: {e}"))?;
        serde_json::from_str(&text).map_err(|e| format!("parse {key}: {e}"))
    };
    let queues: Vec<ThreadQueue> = serde_json::from_value(kv("queues")?).map_err(|e| format!("parse queues: {e}"))?;
    let waiting: Vec<&ThreadQueue> = queues
        .iter()
        .filter(|q| q.paused && q.pause_reason.as_deref() == Some(crate::runtime::USAGE_WAIT) && !q.messages.is_empty())
        .collect();
    if waiting.is_empty() {
        return Ok(vec![]);
    }
    let projects = kv("projects")?;
    let chief = |project: &str| {
        projects.as_array().is_some_and(|all| {
            all.iter().any(|p| {
                p["id"] == project
                    && matches!(p["kind"].as_str(), Some(crate::commander::KIND | crate::commander::MANAGER_KIND))
            })
        })
    };
    let mut out = vec![];
    for q in waiting {
        let body: Option<String> = db
            .query_row("select body from sessions where id = ?1", [&q.session], |r| r.get(0))
            .ok();
        let Some(session) = body.and_then(|b| serde_json::from_str::<Value>(&b).ok()) else { continue };
        let idle = !matches!(session["status"].as_str(), Some("running" | "starting" | "waiting" | "archived"));
        if !idle || session["archived"] == true || !session["deleted_at"].is_null() {
            continue;
        }
        let chief = chief(session["project"].as_str().unwrap_or(""));
        // The owner's own message to a chief thread, or a follow-up the chief sent to any thread (`freddai_send_message`).
        // In queue order, and only the first: the host sends the rest as each turn ends.
        // A finished-threads notice to a chief held for a reserve only (never one waiting for a real limit): reviewing
        // work the owner asked for must not sit in the chat as "Waiting for usage" (12 hours on Dec 23 to 24).
        let reserve_only = q.error.as_deref().is_some_and(|e| e.contains("below its reserve") && !e.contains("used up"));
        let owners = q.messages.iter().find(|m| {
            (chief && crate::runtime::sent_by_user(&m.options) && !m.prompt.trim_start().starts_with('/'))
                || (m.options.host_composed && m.id.starts_with(crate::commander::SEND_KEY_PREFIX))
        });
        // The owner's words go before a notice, wherever they stand in the queue.
        let notice = || {
            q.messages.iter().find(|m| {
                chief && reserve_only && m.options.host_composed && !m.options.scheduled && m.id.starts_with("commander-wake-batch-")
            })
        };
        if let Some(m) = owners.or_else(notice) {
            out.push((q.session.clone(), m.id.clone()));
        }
    }
    Ok(out)
}

/// True once the running host says it sends Master Chief messages directly itself (`hello.chief_direct`). A host only
/// ever gets newer, so a "yes" is remembered for the life of this process.
pub fn host_is_current(root: &Path) -> bool {
    static CURRENT: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);
    use std::sync::atomic::Ordering::SeqCst;
    if CURRENT.load(SeqCst) {
        return true;
    }
    let current = crate::host::call(root, "hello", serde_json::json!({})).is_ok_and(|r| r["chief_direct"] == true);
    if current {
        CURRENT.store(true, SeqCst);
    }
    current
}
/// Whether `thread` belongs to Master Chief or a project manager (stored state, read-only).
pub fn chief_thread(root: &Path, thread: &str) -> bool {
    let Ok(db) = rusqlite::Connection::open_with_flags(
        root.join("workspace.db"),
        rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY | rusqlite::OpenFlags::SQLITE_OPEN_NO_MUTEX,
    ) else {
        return false;
    };
    let text = |sql: &str, arg: &str| db.query_row(sql, [arg], |r| r.get::<_, String>(0)).ok();
    let project = text("select body from sessions where id = ?1", thread)
        .and_then(|b| serde_json::from_str::<Value>(&b).ok())
        .and_then(|s| s["project"].as_str().map(str::to_owned));
    let projects = text("select value from kv where key = ?1", "projects").and_then(|v| serde_json::from_str::<Value>(&v).ok());
    match (project, projects) {
        (Some(project), Some(Value::Array(all))) => all.iter().any(|p| {
            p["id"] == project.as_str() && matches!(p["kind"].as_str(), Some(crate::commander::KIND | crate::commander::MANAGER_KIND))
        }),
        _ => false,
    }
}
/// What an old-build host is asked instead of `command` for the owner's own message to an existing Master Chief
/// thread, or `None` to send it unchanged. The old host would run its queue/steer/interrupt classifier on a busy
/// thread and park the message for a usage reserve on an idle one; asked this way it does neither:
/// - busy (`queue_message`): `steer_message`, straight into the running turn;
/// - always: `agent_manual`, the flag the host's own Resume / Send now sets, so the thread's agent runs it whatever
///   its reserve says. A real limit still fails at the provider.
pub fn old_host_request(command: &str, params: &Value, chief_thread: bool) -> Option<(&'static str, Value)> {
    let options = &params["options"];
    let own_message = chief_thread
        && matches!(command, "queue_message" | "launch")
        && (command != "launch" || params["existing"].is_string())
        && params["prompt"].as_str().is_some_and(|p| !p.trim().is_empty() && !p.trim_start().starts_with('/'))
        && options["agent"].is_null()
        && [ "call_model_override", "retry_failed", "host_composed", "scheduled", "whatsapp_message" ].iter().all(|k| options[*k] != true);
    if !own_message {
        return None;
    }
    let mut params = params.clone();
    if !params["options"].is_object() {
        params["options"] = serde_json::json!({});
    }
    params["options"]["agent_manual"] = Value::Bool(true);
    if command == "queue_message" {
        params["options"]["auto_dispatch"] = Value::Bool(false);
        Some(("steer_message", params))
    } else {
        Some(("launch", params))
    }
}
/// Sends `command` the old-host way when that applies (see `old_host_request`); `None` when the caller should send
/// it as usual (a current host, another thread, another kind of message).
pub fn send_if_old_host(root: &Path, command: &str, params: &Value) -> Option<Result<Value, String>> {
    // Cheapest checks first; the host is only asked for its build when the message qualifies.
    let thread = params["session"].as_str().or(params["existing"].as_str())?;
    let (asked, request) = old_host_request(command, params, true)?;
    if !chief_thread(root, thread) || host_is_current(root) {
        return None;
    }
    let result = crate::host::call(root, asked, request.clone());
    let result = match result {
        // The turn could not be steered (it is not a timeout, which may still deliver): queue it, without the classifier.
        Err(error) if asked == "steer_message" && !error.contains("timed out") => {
            eprintln!("{}", serde_json::json!({"event": "chief_old_host.steer_fell_back", "thread": thread, "error": error}));
            crate::host::call(root, "queue_message", request)
        }
        other => other,
    };
    eprintln!("{}", serde_json::json!({"event": "chief_old_host.sent", "thread": thread, "command": command, "asked": asked, "ok": result.is_ok()}));
    Some(result)
}
/// The notice an old-build host does not send itself: the owner approved a held call, `reply` (the answer to
/// `commander_proposal_respond`) says it failed, and the conversation that asked must hear why. `(thread, request)`
/// for `queue_message`, or `None` when nothing failed or nobody asked.
fn failed_approval_request(reply: &Value) -> Option<(String, Value)> {
    let p: crate::commander::Proposal = serde_json::from_value(reply.clone()).ok()?;
    if p.status != "failed" {
        return None;
    }
    let thread = p.caller_thread.clone()?;
    let fix = (p.tool == "freddai_save_schedule")
        .then(|| crate::mcp::schedule_limit_error(&p.arguments))
        .flatten();
    let request = serde_json::json!({
        "session": thread,
        "prompt": crate::commander_autonomy::failed_approval_message(&p, fix.as_deref()),
        "options": {"request_id": crate::commander_autonomy::failed_approval_id(&p.id), "host_composed": true},
    });
    Some((thread, request))
}
/// Call with every `command` answer: queues the failure notice when the running host predates it. The request id is
/// the proposal's, so the host keeps at most one.
pub fn notify_failed_approval_if_old_host(root: &Path, command: &str, reply: &Result<Value, String>) {
    let ("commander_proposal_respond", Ok(reply)) = (command, reply) else { return };
    let Some((thread, request)) = failed_approval_request(reply) else { return };
    match crate::host::call(root, "hello", serde_json::json!({})) {
        Ok(hello) if hello["approval_failure_notices"] != true => {}
        _ => return,
    }
    let result = crate::host::call(root, "queue_message", request);
    eprintln!("{}", serde_json::json!({"event": "chief_old_host.approval_failure_notice", "thread": thread, "proposal": reply["id"], "error": result.err()}));
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    fn store(queues: Value, sessions: &[Value]) -> std::path::PathBuf {
        let root = std::env::temp_dir().join(format!("freddai-hold-release-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&root).unwrap();
        let db = rusqlite::Connection::open(root.join("workspace.db")).unwrap();
        db.execute_batch("create table kv(key text primary key, value text not null); create table sessions(id text primary key, body text not null);").unwrap();
        let projects = json!([{"id": "mc", "kind": "commander", "name": "Master Chief", "path": "/tmp"}, {"id": "work", "name": "Work", "path": "/tmp"}]);
        for (k, v) in [("queues", queues), ("projects", projects)] {
            db.execute("insert into kv values (?1, ?2)", [k, &v.to_string()]).unwrap();
        }
        for s in sessions {
            db.execute("insert into sessions values (?1, ?2)", [s["id"].as_str().unwrap(), &s.to_string()]).unwrap();
        }
        root
    }
    fn queue(session: &str, reason: &str, messages: Value) -> Value {
        json!({"session": session, "paused": true, "pause_reason": reason, "error": "Waiting for usage: every allowed agent is below its reserve", "messages": messages})
    }
    #[test]
    fn the_owners_message_a_follow_up_and_a_reserve_held_finished_notice_are_released() {
        let own = json!({"id": "phone:1", "prompt": "Town polish", "options": {"request_id": "phone:1"}});
        let wake = json!({"id": "commander-wake-batch-1", "prompt": "Thread finished", "options": {"request_id": "commander-wake-batch-1", "host_composed": true}});
        let root = store(
            json!([
                queue("chief", "usage_wait", json!([wake.clone(), own.clone(), {"id": "phone:2", "prompt": "And then", "options": {"request_id": "phone:2"}}])),
                queue("chief-busy", "usage_wait", json!([own.clone()])),
                queue("chief-paused-by-user", "user_pause", json!([own.clone()])),
                queue("chief-wake-only", "usage_wait", json!([wake.clone()])),
                json!({"session": "chief-wake-used-up", "paused": true, "pause_reason": "usage_wait", "error": "Waiting for usage: LC is used up until it resets in 3h", "messages": [wake.clone()]}),
                queue("project-wake", "usage_wait", json!([wake])),
                queue("project-thread", "usage_wait", json!([own])),
                queue("project-follow-up", "usage_wait", json!([{"id": "cmdsend-repair", "prompt": "Urgent repair", "options": {"request_id": "cmdsend-repair", "host_composed": true}}])),
            ]),
            &[
                json!({"id": "chief", "project": "mc", "status": "done"}),
                json!({"id": "chief-busy", "project": "mc", "status": "running"}),
                json!({"id": "chief-paused-by-user", "project": "mc", "status": "done"}),
                json!({"id": "chief-wake-only", "project": "mc", "status": "done"}),
                json!({"id": "chief-wake-used-up", "project": "mc", "status": "done"}),
                json!({"id": "project-wake", "project": "work", "status": "done"}),
                json!({"id": "project-thread", "project": "work", "status": "done"}),
                json!({"id": "project-follow-up", "project": "work", "status": "done"}),
            ],
        );
        assert_eq!(
            held(&root).unwrap(),
            vec![
                // The owner's message goes before the notice queued ahead of it.
                ("chief".to_string(), "phone:1".to_string()),
                ("chief-wake-only".to_string(), "commander-wake-batch-1".to_string()),
                ("project-follow-up".to_string(), "cmdsend-repair".to_string()),
            ]
        );
        assert!(chief_thread(&root, "chief") && !chief_thread(&root, "project-thread") && !chief_thread(&root, "missing"));
        let _ = std::fs::remove_dir_all(root);
    }
    /// A stand-in host of the given build: answers one connection per expected method, returns the requests it saw.
    #[cfg(unix)]
    fn fake_host(root: &Path, hello: Value, calls: usize) -> std::thread::JoinHandle<Vec<Value>> {
        use std::io::{BufRead, BufReader, Write};
        let listener = std::os::unix::net::UnixListener::bind(root.join("host.sock")).unwrap();
        std::thread::spawn(move || {
            (0..calls)
                .map(|_| {
                    let (mut stream, _) = listener.accept().unwrap();
                    let mut line = String::new();
                    BufReader::new(&stream).read_line(&mut line).unwrap();
                    let request: Value = serde_json::from_str(&line).unwrap();
                    let result = if request["method"] == "hello" { hello.clone() } else { Value::Null };
                    writeln!(stream, "{}", json!({"result": result})).unwrap();
                    request
                })
                .collect()
        })
    }
    #[cfg(unix)]
    #[test]
    fn an_old_host_is_told_to_report_a_failed_approval_and_a_current_one_is_not() {
        let end = (chrono::Utc::now() + chrono::Duration::hours(2)).to_rfc3339();
        let reply = |status: &str, thread: Value| {
            Ok(json!({"id":"40de","tool":"freddai_save_schedule","summary":"Sprint","status":status,"created_at":"2026-12-24T16:59:26Z","caller_thread":thread,
                "error":"Choose a valid end date (YYYY-MM-DD)","arguments":{"name":"Sprint","cron":"*/10 * * * *","timezone":"UTC","prompt":"Check","enabled":true,"end_date":end}}))
        };
        let run = |hello: Value, calls: usize, command: &str, reply: Result<Value, String>| {
            // Socket paths are short-limited: not the long store() names.
            let root = std::env::temp_dir().join(format!("fr-{}", &uuid::Uuid::new_v4().to_string()[..8]));
            std::fs::create_dir_all(&root).unwrap();
            let host = fake_host(&root, hello, calls);
            notify_failed_approval_if_old_host(&root, command, &reply);
            let seen = host.join().unwrap();
            let _ = std::fs::remove_dir_all(root);
            seen
        };
        let failed = || reply("failed", json!("chief"));
        let seen = run(json!({"chief_direct":true}), 2, "commander_proposal_respond", failed());
        assert_eq!(seen[1]["method"], "queue_message");
        let p = &seen[1]["params"];
        assert_eq!((&p["session"], &p["options"]["request_id"], &p["options"]["host_composed"]), (&json!("chief"), &json!("commander-approval-failed-40de"), &json!(true)));
        assert!(p["prompt"].as_str().unwrap().contains("Suggested arguments: {"), "{p}");
        // The current host reports it itself; nothing else is even asked about.
        assert_eq!(run(json!({"approval_failure_notices":true}), 1, "commander_proposal_respond", failed()).len(), 1);
        for (command, reply) in [("commander_proposal_respond", reply("approved", json!("chief"))), ("commander_proposal_respond", reply("declined", json!("chief"))), ("commander_proposal_respond", reply("failed", Value::Null)), ("commander_proposal_respond", Err("gone".into())), ("commander_proposals", failed())] {
            assert!(run(json!({}), 0, command, reply).is_empty());
        }
    }
    #[test]
    fn nothing_waiting_reads_nothing_else() {
        let root = store(json!([]), &[]);
        assert!(held(&root).unwrap().is_empty());
        let _ = std::fs::remove_dir_all(root);
    }
    #[test]
    fn an_old_host_is_asked_to_steer_or_run_the_owners_chief_message_without_classifier_or_reserve() {
        let busy = json!({"session": "chief", "prompt": "Just say hello back", "options": {"request_id": "phone:1", "auto_dispatch": true, "queue_if_busy": true}});
        let (asked, request) = old_host_request("queue_message", &busy, true).unwrap();
        assert_eq!(asked, "steer_message");
        assert_eq!((&request["options"]["agent_manual"], &request["options"]["auto_dispatch"], &request["options"]["request_id"]), (&json!(true), &json!(false), &json!("phone:1")));
        let idle = json!({"existing": "chief", "project": "mc", "prompt": "Hello", "options": {"request_id": "phone:2"}});
        let (asked, request) = old_host_request("launch", &idle, true).unwrap();
        assert_eq!((asked, &request["options"]["agent_manual"]), ("launch", &json!(true)));
        // Left alone: other threads, a new conversation, commands, a picked agent, call-model turns, retries, host messages.
        assert!(old_host_request("queue_message", &busy, false).is_none());
        assert!(old_host_request("launch", &json!({"project": "mc", "prompt": "New", "options": {}}), true).is_none());
        for (key, value) in [("agent", json!("other")), ("call_model_override", json!(true)), ("retry_failed", json!(true)), ("host_composed", json!(true))] {
            let mut p = busy.clone();
            p["options"][key] = value;
            assert!(old_host_request("queue_message", &p, true).is_none(), "{key}");
        }
        let mut command = busy.clone();
        command["prompt"] = json!("/compact");
        assert!(old_host_request("queue_message", &command, true).is_none());
        assert!(old_host_request("steer_message", &busy, true).is_none());
    }
}
