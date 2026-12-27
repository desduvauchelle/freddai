//! A chief's `freddai_start_task` either returns the id of a thread that exists, or it failed and the chief knows.
//!
//! - [`with_project`]: Master Chief's own project never does the work, so a start without a project goes to the one
//!   project the task names, or is refused before anything is recorded.
//! - [`run`]: a start that failed without leaving a thread behind is retried once, by the host, under a fresh
//!   request_id. An answer without a thread id is a failure, never a success.
//! - [`settle`]: marks the failure in the tool result and remembers it until the same launch starts.
//! - [`on_turn_finished`]: a turn that ends without saying that the start failed gets one host notice about it.
//!
//! December 26, 2026: a start was refused for a reused id, the chief messaged an older thread instead and said the
//! work "has started" without a word about the refusal.
use crate::mcp::{Approval, Context};
use crate::runtime::Runtime;
use serde_json::{json, Value};
use std::{
    collections::HashMap,
    path::PathBuf,
    sync::{LazyLock, Mutex},
};

pub(crate) const TOOL: &str = "freddai_start_task";
pub(crate) const NOTICE_PREFIX: &str = "commander-start-failed-";
const NOT_RUNNING: &str = "No task is running from this call. In this same reply, tell the user that it did not start and why, even if you do something else about it. Say a task is running only after a start returned a thread id.";

#[derive(Clone, Debug)]
struct Failure {
    request_id: Option<String>,
    project: Option<String>,
    title: String,
    launch: String,
    error: String,
}
/// Failed starts of the running turn, per (root, chief thread).
static FAILED: LazyLock<Mutex<HashMap<(PathBuf, String), Vec<Failure>>>> = LazyLock::new(Default::default);

fn failed() -> std::sync::MutexGuard<'static, HashMap<(PathBuf, String), Vec<Failure>>> {
    FAILED.lock().unwrap_or_else(|e| e.into_inner())
}
fn thread_of(value: &Value) -> Option<&str> {
    value["thread"].as_str().filter(|t| !t.is_empty())
}

/// Ends the error of a start that failed on its retry too. The chat card reads it.
const TRIED_TWICE: &str = " (Freddai tried twice; nothing is running)";

/// Runs a chief's start. `exec` is one attempt through the operation envelope. A failed attempt that left no thread
/// behind is repeated once under a fresh request_id.
pub(crate) fn run(
    rt: &Runtime,
    args: Value,
    approval: Option<Approval>,
    exec: impl Fn(Value, Option<Approval>) -> Result<Value, String>,
) -> Result<Value, String> {
    let root = rt.root_dir();
    let fresh = crate::operations::retry_start_id(&args);
    let under = |id: &str| {
        let mut again = args.clone();
        again["request_id"] = json!(id);
        exec(again, approval).and_then(started)
    };
    // The same call sent again after its retry started: that thread, not a second one.
    if let Some(id) = &fresh {
        if crate::operations::started_thread(&root, id)?.is_some() {
            return under(id);
        }
    }
    let error = match exec(args.clone(), approval).and_then(started) {
        Ok(value) => return Ok(value),
        Err(error) => error,
    };
    let Some(fresh) = fresh else { return Err(error) };
    let previous = args["request_id"].as_str().unwrap_or("").trim().to_owned();
    crate::operations::check_start_retry(&root, &args, &error, rt.session_of_request(&previous))?;
    eprintln!("{}", json!({"event":"start_task.retry_with_fresh_request_id","request_id":previous,"fresh":fresh,"error":error}));
    match under(&fresh) {
        Ok(mut value) => {
            value["request_id"] = json!(fresh);
            value["retry"] = json!({"reason":error,"previous_request_id":previous,"request_id":fresh,
                "note":"The first attempt did not start anything; Freddai retried once with a fresh request_id and this thread started. Do not start it again."});
            Ok(value)
        }
        Err(second) if second == error => Err(format!("{second}{TRIED_TWICE}")),
        Err(second) => Err(format!("{second}. First attempt: {error}{TRIED_TWICE}")),
    }
}

fn words(text: &str) -> String {
    let plain: String = text.to_lowercase().chars().map(|c| if c.is_alphanumeric() { c } else { ' ' }).collect();
    format!(" {} ", plain.split_whitespace().collect::<Vec<_>>().join(" "))
}
/// Where Master Chief's start goes when it named no project, or one that never does the work itself (its own, or a
/// manager's). Returns the arguments and, when they changed, a note for the result. An omitted project used to fall
/// back to Master Chief's own one, and the start was then refused as "cannot delegate a task to itself".
pub(crate) fn with_project(rt: &Runtime, mut args: Value, context: &Context) -> Result<(Value, Option<String>), String> {
    let Some(chief) = crate::commander::chief_of_context(rt, context).filter(|c| c.is_commander()) else {
        return Ok((args, None));
    };
    let projects = rt.snapshot().projects;
    let given = args["project"].as_str().map(str::trim).filter(|p| !p.is_empty());
    if let Some(id) = given {
        match projects.iter().find(|p| p.id == id) {
            Some(p) if p.is_manager() => {
                let Some(managed) = projects.iter().find(|m| p.manages.as_deref() == Some(m.id.as_str())) else {
                    return Ok((args, None));
                };
                args["project"] = json!(managed.id);
                let note = format!("That is the manager of {0}, which does not take tasks itself, so this was started in {0}.", managed.name);
                return Ok((args, Some(note)));
            }
            Some(p) if p.id == chief.id => {}
            _ => return Ok((args, None)),
        }
    }
    let named = |text: &str| {
        let text = words(text);
        let hits: Vec<_> = projects
            .iter()
            .filter(|p| !p.is_chief() && p.id != crate::runtime::SCOUT_WORKSPACE_ID)
            .map(|p| (p, words(&p.name)))
            .filter(|(_, name)| name.len() > 4 && text.contains(name.as_str()))
            .collect();
        // "Acme server" is not also a mention of "Acme".
        hits.iter()
            .filter(|(_, name)| !hits.iter().any(|(_, longer)| longer.len() > name.len() && longer.contains(name.as_str())))
            .map(|(p, _)| *p)
            .collect::<Vec<_>>()
    };
    let mut found = named(args["title"].as_str().unwrap_or(""));
    if found.len() != 1 {
        found = named(&format!("{} {}", args["title"].as_str().unwrap_or(""), args["prompt"].as_str().unwrap_or("")));
    }
    if let [only] = found[..] {
        let note = format!("No project was given, so this was started in {0}, the only project the task names. Always pass project.", only.name);
        eprintln!("{}", json!({"event":"start_task.project_from_task","project":only.id,"chief_thread":context.thread}));
        args["project"] = json!(only.id);
        return Ok((args, Some(note)));
    }
    let names: Vec<_> = found.iter().map(|p| format!("{} ({})", p.name, p.id)).collect();
    Err(format!(
        "No project was chosen for this task, so it was not started. Call again with project set to the ID of the project that does the work{}",
        if names.is_empty() { " (freddai_list_projects)".into() } else { format!("; the task names {}", names.join(", ")) }
    ))
}
/// A start that names no thread did not start anything the chief can point to.
fn started(value: Value) -> Result<Value, String> {
    if thread_of(&value).is_some() || value["held"] == true {
        return Ok(value);
    }
    Err(match crate::operations::replay_without_result(&value) {
        Some(_) => "No thread was returned: an earlier attempt with this request_id has no known result, so it was not run again. Check freddai_list_threads for it before starting it with a new request_id".into(),
        None => "The start returned no thread id, so no task is confirmed as running".into(),
    })
}

/// Last step of every `freddai_start_task` answer to a chief.
pub(crate) fn settle(
    rt: &Runtime,
    args: &Value,
    context: &Context,
    result: Result<Value, String>,
) -> Result<Value, String> {
    if crate::commander::chief_of_context(rt, context).is_none() {
        return result;
    }
    let text = |key: &str| args[key].as_str().map(str::to_owned);
    let failure = |error: &str| Failure {
        request_id: text("request_id"),
        project: text("project"),
        title: crate::commander::task_title(args, args["prompt"].as_str().unwrap_or("Task")),
        launch: crate::operations::launch_hash(args),
        error: error.to_owned(),
    };
    let key = context.thread.clone().map(|t| (rt.root_dir(), t));
    let mut value = match result {
        Ok(v) if v["ok"] != false => {
            if let (Some(key), Some(_)) = (&key, thread_of(&v)) {
                let now = failure("");
                if let Some(list) = failed().get_mut(key) {
                    list.retain(|f| {
                        f.launch != now.launch
                            && (f.request_id.is_none() || f.request_id != now.request_id)
                            && ((f.project.is_some() && f.project != now.project) || f.title != now.title)
                    });
                }
            }
            return Ok(v);
        }
        Ok(v) => v,
        Err(error) => json!({"ok":false,"error":error}),
    };
    let error = value["error"].as_str().unwrap_or("unknown error").to_owned();
    value["started"] = json!(false);
    value["next_step"] = json!(NOT_RUNNING);
    eprintln!("{}", json!({"event":"start_task.failed","chief_thread":context.thread,"request_id":args["request_id"],"error":error}));
    if let Some(key) = key {
        let now = failure(&error);
        let mut all = failed();
        let list = all.entry(key).or_default();
        list.retain(|f| f.launch != now.launch);
        list.push(now);
    }
    Ok(value)
}

/// True when the reply itself says that something did not start. Anything unclear counts as "not said": the notice
/// then tells the chief to stay silent if it did say so.
fn says_not_started(reply: &str) -> bool {
    let reply = reply.to_lowercase().replace('’', "'");
    ["not start", "n't start", "n't be started", "not be started", "never started", "failed to start", "start failed", "not launch", "n't launch", "failed to launch"]
        .iter()
        .any(|s| reply.contains(s))
}
fn notice(failures: &[Failure]) -> String {
    let rows: String = failures
        .iter()
        .map(|f| format!("\n- {}: {}", f.title, f.error))
        .collect();
    format!("Start notice (not a user message): these tasks did not start in your last turn, and your reply did not clearly say so.{rows}\nNothing is running from those calls. If the work is still needed, check freddai_list_threads that it is not already covered, then start it once more with a fresh request_id, or tell the user in one short sentence that it did not start and why. Correct anything you said about it running. If you already told the user about every one of them, end your turn with no text.")
}
/// A chief's turn ended: a failed start it did not mention comes back to it once.
pub(crate) fn on_turn_finished(rt: &Runtime, sid: &str) {
    let key = (rt.root_dir(), sid.to_owned());
    let Some(failures) = failed().remove(&key).filter(|l| !l.is_empty()) else {
        return;
    };
    let Some(turn) = rt.turn_reply(sid) else { return };
    // One acknowledgement can only stand for one failure.
    let told = failures.len() == 1 && says_not_started(&turn.text);
    // The turn that answered a notice never earns another one: that could go on forever.
    let answered_notice = turn.request.as_deref().is_some_and(|r| r.starts_with(NOTICE_PREFIX));
    if told || turn.stopped_by_user || answered_notice {
        eprintln!("{}", json!({"event":"start_task.notice_skipped","chief_thread":sid,"told":told,"stopped_by_user":turn.stopped_by_user,"answered_notice":answered_notice}));
        return;
    }
    let Some(chief) = rt.chief_projects().into_iter().find(|c| c.id == turn.project) else {
        return;
    };
    let sent = crate::commander_autonomy::send(
        rt,
        &crate::commander::Store::new(&chief.path),
        sid,
        "start_failed",
        json!({"thread":sid,"count":failures.len()}),
        notice(&failures),
        format!("{NOTICE_PREFIX}{}", uuid::Uuid::new_v4()),
        vec![],
        vec![],
    );
    // `send` logged the reason; the failure stays due for the end of the next turn.
    if sent.is_err() {
        failed().entry(key).or_default().extend(failures);
    }
}

#[cfg(test)]
mod tests {
    #[test]
    fn only_a_reply_that_says_it_did_not_start_counts() {
        for yes in ["The reinstall didn’t start: the id was reused.", "It could not be started.", "That task failed to start."] {
            assert!(super::says_not_started(yes), "{yes}");
        }
        // The reply of December 26.
        assert!(!super::says_not_started("Running. The Freddai app reinstall on your new iPhone Duo has started."));
    }
}
