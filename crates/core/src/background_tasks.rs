//! Background sub-agents and background shell commands (Bash `run_in_background`, Monitor) started by a Claude Code turn.
//!
//! Claude Code answers `result` for the main agent while `Agent` calls made with `run_in_background`
//! keep running, then wakes the main agent with a `<task-notification>` when they finish. The thread is
//! only finished after every such task has reported back and the main agent has answered again.
//!
//! Holding must not be unbounded: Claude Code can lose its background sub-agents silently (no error, no notification).
//! While held, the runtime treats child frames plus sub-agent transcript mtimes as liveness; after a silence it fails the
//! running sub-agent rows and asks the main agent to reconcile, and terminates the process if even that gets no reply.
//!
//! A separate mid-turn freeze detector covers Claude Code freezing before any `result` (or while held): after `FREDDAI_FREEZE_SECS` (default 600) without frames,
//! `process_health` probes the process (CPU time, child processes, ESTABLISHED TCP); if nothing moves between two probes it logs `ev=agent_process.frozen`, captures a `sample` and fails the turn.
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct BackgroundTask {
    pub id: String,
    #[serde(default)]
    pub tool_use_id: Option<String>,
    pub description: String,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub activity: Vec<String>,
    /// Sub-agent type, e.g. `general-purpose`.
    #[serde(default)]
    pub kind: Option<String>,
    /// `running`, `completed`, `failed` or `stopped`.
    pub status: String,
    #[serde(default)]
    pub summary: Option<String>,
    /// Stopped because Freddai/the agent process went away mid-run (not finished, not failed by itself):
    /// the next resume asks the main agent to reconcile its saved identity and results.
    #[serde(default)]
    pub interrupted: bool,
    /// The task that owns this one (a shell command started by a sub-agent): it ends when its parent is stopped.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub parent_task_id: Option<String>,
}

/// Summary on a row the user stopped through `Control::StopTask`.
pub const STOPPED_BY_YOU: &str = "Stopped by you.";

/// Summaries older versions wrote for interruption-stopped rows (they had no `interrupted` flag).
const LEGACY_INTERRUPTED: [&str; 2] = [
    "Freddai closed while this sub-agent was running.",
    "Interrupted by a Freddai update.",
];

impl BackgroundTask {
    fn record_activity(&mut self, text: &str) -> bool {
        let entry: String = text.trim().chars().take(2000).collect();
        if entry.is_empty() || self.activity.last() == Some(&entry) {
            return false;
        }
        if self.activity.len() >= 64 {
            self.activity.remove(0);
        }
        self.activity.push(entry);
        true
    }

    pub fn stopped_by_interruption(&self) -> bool {
        self.status == "stopped"
            && (self.interrupted
                || self
                    .summary
                    .as_deref()
                    .is_some_and(|s| LEGACY_INTERRUPTED.contains(&s)))
    }
}

/// Marks running tasks as stopped by an interruption (host restart, upgrade, thread stop).
pub fn mark_interrupted(tasks: &mut [BackgroundTask], summary: &str) {
    for t in tasks.iter_mut().filter(|t| t.status == "running") {
        t.status = "stopped".into();
        t.interrupted = summary != "Stopped by the user.";
        t.summary = Some(summary.into());
    }
}

/// Claude Code does not restart sub-agents when a session is resumed, so tell the main agent which ones died.
/// Returns a reconciliation request. Keep the marker until the provider observes the child running
/// or finished; constructing a prompt is not evidence of a successful resumption.
pub fn take_resume_preface(tasks: &mut [BackgroundTask]) -> Option<String> {
    let lost: Vec<&mut BackgroundTask> = tasks
        .iter_mut()
        .filter(|t| t.stopped_by_interruption())
        .collect();
    if lost.is_empty() {
        return None;
    }
    let mut text = String::from("Freddai restarted while these background sub-agents were running; they were stopped before finishing:\n");
    for t in lost {
        text.push_str(&format!(
            "- {} ({}, agentId {})\n",
            t.description,
            t.kind.as_deref().unwrap_or("sub-agent"),
            t.id
        ));
    }
    text.push_str("Inspect each child's saved transcript and existing results first. If still unfinished, resume the existing agentId with SendMessage when supported. Do not blindly relaunch the task or repeat external actions whose outcome is uncertain; report uncertainty if its session cannot be reconciled. Then continue with the request below.");
    Some(text)
}

/// Where Claude Code appends a background sub-agent's transcript.
pub(crate) fn subagent_transcript(
    config_home: &Path,
    cwd: &str,
    provider_session: &str,
    task_id: &str,
) -> PathBuf {
    let escaped = crate::project_move::claude_project_key(cwd);
    config_home
        .join("projects")
        .join(escaped)
        .join(provider_session)
        .join("subagents")
        .join(format!("agent-{task_id}.jsonl"))
}

/// Newest transcript mtime among the given files that exist.
pub(crate) fn newest_mtime(paths: &[PathBuf]) -> Option<std::time::SystemTime> {
    paths
        .iter()
        .filter_map(|p| std::fs::metadata(p).and_then(|m| m.modified()).ok())
        .max()
}

#[derive(Debug, PartialEq)]
pub(crate) enum Settle {
    Finish,
    /// Background tasks are still running: keep the process, the stream and the thread status alive.
    Hold,
}

#[derive(Default)]
pub(crate) struct Tracker {
    tasks: Vec<BackgroundTask>,
    /// tool_use id -> (description, sub-agent type) for every `Agent`/`Task` call seen this turn.
    launches: HashMap<String, (String, Option<String>)>,
    /// tool_use id -> (description, kind) for every Bash `run_in_background`/auto-backgrounded call and `Monitor` call seen this turn.
    shell_launches: HashMap<String, (String, &'static str)>,
    /// Bash tool_use ids launched without `run_in_background` (tracked only if the CLI backgrounds them anyway).
    foreground: std::collections::HashSet<String>,
    /// tool_use id of a `SendMessage` -> the background agent it addresses.
    resumes: HashMap<String, String>,
    result_seen: bool,
    /// Tasks the user asked to stop (`stop_task` sent); their `stopped` outcome reads "Stopped by you.".
    stop_requested: std::collections::HashSet<String>,
    /// Set once the last task reported back after a `result`; the main agent should now be woken.
    wake_since: Option<Instant>,
}

fn terminal(status: &str) -> Option<&'static str> {
    match status {
        "completed" | "complete" | "done" | "success" => Some("completed"),
        "failed" | "error" | "errored" => Some("failed"),
        "stopped" | "killed" | "cancelled" | "canceled" | "interrupted" => Some("stopped"),
        _ => None,
    }
}

fn tag<'a>(text: &'a str, name: &str) -> Option<&'a str> {
    let open = format!("<{name}>");
    let start = text.find(&open)? + open.len();
    let end = text[start..].find(&format!("</{name}>"))? + start;
    Some(text[start..end].trim())
}

fn texts(content: &Value) -> Vec<String> {
    match content {
        Value::String(s) => vec![s.clone()],
        Value::Array(blocks) => blocks
            .iter()
            .flat_map(|b| {
                if b["type"] == "tool_result" {
                    texts(&b["content"])
                } else {
                    b["text"]
                        .as_str()
                        .map(|s| vec![s.to_owned()])
                        .unwrap_or_default()
                }
            })
            .collect(),
        _ => vec![],
    }
}

impl Tracker {
    /// A tracker that already knows the thread's earlier sub-agents, so a resumed turn can flip them back to running.
    pub(crate) fn seeded(tasks: Vec<BackgroundTask>) -> Self {
        Self {
            tasks,
            ..Self::default()
        }
    }
    pub(crate) fn tasks(&self) -> &[BackgroundTask] {
        &self.tasks
    }
    pub(crate) fn pending(&self) -> usize {
        self.tasks.iter().filter(|t| t.status == "running").count()
    }
    pub(crate) fn pending_names(&self) -> Vec<String> {
        self.tasks
            .iter()
            .filter(|t| t.status == "running")
            .map(|t| t.description.clone())
            .collect()
    }

    /// A stopped/failed/completed sub-agent is running again (SendMessage resume or relaunch).
    fn revive(&mut self, id: &str) -> bool {
        let Some(task) = self
            .tasks
            .iter_mut()
            .find(|t| t.id == id && t.status != "running")
        else {
            return false;
        };
        task.status = "running".into();
        task.interrupted = false;
        task.summary = None;
        self.stop_requested.remove(id);
        true
    }

    fn start(
        &mut self,
        id: &str,
        tool_use_id: Option<&str>,
        description: Option<&str>,
        kind: Option<&str>,
    ) -> bool {
        // Same agent id launched/announced by a different tool call than the one that created the row: a resume.
        if self.tasks.iter().any(|t| {
            t.id == id
                && t.status != "running"
                && (tool_use_id.is_none() || t.tool_use_id.as_deref() != tool_use_id)
        }) {
            return self.revive(id);
        }
        if self.tasks.iter().any(|t| {
            t.id == id || (tool_use_id.is_some() && t.tool_use_id.as_deref() == tool_use_id)
        }) {
            return false;
        }
        let launch = tool_use_id.and_then(|t| self.launches.get(t)).cloned();
        let description = description
            .filter(|d| !d.is_empty())
            .map(str::to_owned)
            .or_else(|| launch.as_ref().map(|l| l.0.clone()))
            .or_else(|| {
                tool_use_id
                    .and_then(|t| self.shell_launches.get(t))
                    .map(|l| l.0.clone())
            })
            .unwrap_or_else(|| {
                if kind.is_some_and(|k| k == "bash" || k == "monitor") {
                    "Background command".into()
                } else {
                    "Sub-agent".into()
                }
            });
        let kind = kind.map(str::to_owned).or_else(|| launch.and_then(|l| l.1));
        self.tasks.push(BackgroundTask {
            id: id.into(),
            tool_use_id: tool_use_id.map(str::to_owned),
            description,
            kind,
            status: "running".into(),
            activity: Vec::new(),
            summary: None,
            interrupted: false,
            parent_task_id: None,
        });
        true
    }

    /// The user asked Claude Code to stop this task: remember it so the outcome is "Stopped by you.", not a failure.
    pub(crate) fn request_stop(&mut self, id: &str) {
        self.stop_requested.insert(id.into());
    }
    /// Claude Code rejected the stop request.
    pub(crate) fn cancel_stop(&mut self, id: &str) {
        self.stop_requested.remove(id);
    }

    fn finish(&mut self, id: &str, status: &str, summary: Option<&str>) -> bool {
        let Some(status) = terminal(status) else {
            return false;
        };
        let Some(task) = self.tasks.iter_mut().find(|t| t.id == id) else {
            return false;
        };
        let by_user = status == "stopped" && self.stop_requested.contains(id);
        if by_user {
            // The user's own stop: never an interruption, never a failure; later notifications keep the same wording.
            let changed = task.status != "stopped"
                || task.summary.as_deref() != Some(STOPPED_BY_YOU)
                || task.interrupted;
            task.status = "stopped".into();
            task.interrupted = false;
            task.summary = Some(STOPPED_BY_YOU.into());
            self.end_children(id);
            return changed;
        }
        if status != "stopped" {
            self.stop_requested.remove(id);
        }
        if task.status == status && summary.is_none() {
            return false;
        }
        task.status = status.into();
        if matches!(status, "completed" | "failed") {
            task.interrupted = false;
        }
        if let Some(s) = summary.filter(|s| !s.is_empty()) {
            task.summary = Some(s.chars().take(300).collect());
        }
        if status == "stopped" {
            self.end_children(id);
        }
        true
    }

    /// A stopped task takes the shell commands it started with it; their own notification may never arrive.
    fn end_children(&mut self, parent: &str) {
        let by_user = self.stop_requested.contains(parent);
        for child in self
            .tasks
            .iter_mut()
            .filter(|t| t.status == "running" && t.parent_task_id.as_deref() == Some(parent))
        {
            child.status = "stopped".into();
            child.interrupted = false;
            child.summary = Some(
                if by_user {
                    STOPPED_BY_YOU
                } else {
                    "Stopped with its parent."
                }
                .into(),
            );
        }
    }

    /// Feed one stream-json frame. Returns true when the task list changed.
    pub(crate) fn observe(&mut self, frame: &Value, now: Instant) -> bool {
        let before = self.pending();
        let mut changed = self.apply(frame);
        let parent = frame["parent_tool_use_id"].as_str();
        if frame["type"] == "assistant" && parent.is_some() {
            if let Some(task) = self
                .tasks
                .iter_mut()
                .find(|t| t.tool_use_id.as_deref() == parent)
            {
                for block in frame["message"]["content"].as_array().into_iter().flatten() {
                    let entry = match block["type"].as_str() {
                        Some("text") => block["text"].as_str().map(str::to_owned),
                        Some("tool_use") => {
                            block["name"].as_str().map(|name| format!("Using {name}"))
                        }
                        _ => None,
                    };
                    if let Some(entry) = entry {
                        changed |= task.record_activity(&entry);
                    }
                }
            }
        }
        if self.result_seen && before > 0 && self.pending() == 0 {
            self.wake_since = Some(now);
        }
        // A new model turn after the wake-up means the main agent is answering.
        if self.result_seen
            && matches!(frame["type"].as_str(), Some("assistant" | "stream_event"))
            && frame["parent_tool_use_id"].is_null()
        {
            self.wake_since = None;
        }
        changed
    }

    fn apply(&mut self, frame: &Value) -> bool {
        match frame["type"].as_str() {
            Some("assistant") => {
                for b in frame["message"]["content"].as_array().into_iter().flatten() {
                    if b["type"] == "tool_use" && b["name"] == "SendMessage" {
                        if let (Some(id), Some(to)) = (b["id"].as_str(), b["input"]["to"].as_str())
                        {
                            if self.tasks.iter().any(|t| t.id == to) {
                                self.resumes.insert(id.into(), to.into());
                            }
                        }
                    }
                    if b["type"] == "tool_use"
                        && matches!(b["name"].as_str(), Some("Bash" | "Monitor"))
                    {
                        let monitor = b["name"] == "Monitor";
                        // A plain foreground Bash call is only recorded so an auto-backgrounded one can be recognised from its result.
                        if let Some(id) = b["id"].as_str() {
                            let description = b["input"]["description"]
                                .as_str()
                                .filter(|d| !d.trim().is_empty())
                                .or_else(|| b["input"]["command"].as_str())
                                .unwrap_or("Background command");
                            self.shell_launches.insert(
                                id.into(),
                                (
                                    description.chars().take(120).collect(),
                                    if monitor { "monitor" } else { "bash" },
                                ),
                            );
                            if !monitor && b["input"]["run_in_background"] != true {
                                self.foreground.insert(id.into());
                            }
                        }
                    }
                    if b["type"] == "tool_use"
                        && matches!(b["name"].as_str(), Some("Agent" | "Task"))
                    {
                        if let Some(id) = b["id"].as_str() {
                            self.launches.insert(
                                id.into(),
                                (
                                    b["input"]["description"]
                                        .as_str()
                                        .unwrap_or("Sub-agent")
                                        .into(),
                                    b["input"]["subagent_type"].as_str().map(str::to_owned),
                                ),
                            );
                        }
                    }
                }
                false
            }
            Some("system") => match frame["subtype"].as_str() {
                Some("task_started") => {
                    let tool = frame["tool_use_id"].as_str();
                    let kind = frame["task_type"].as_str();
                    let agent_like = tool.is_some_and(|t| self.launches.contains_key(t))
                        || kind.is_some_and(|k| k.contains("agent"));
                    // Background Bash / Monitor: nothing else wakes the agent when they end, so the turn must wait for them.
                    let shell = tool
                        .and_then(|t| self.shell_launches.get(t))
                        .filter(|_| tool.is_some_and(|t| !self.foreground.contains(t)))
                        .map(|l| l.1)
                        .or_else(|| kind.filter(|k| k.contains("monitor")).map(|_| "monitor"));
                    let started = match frame["task_id"].as_str() {
                        Some(id) if agent_like => {
                            self.start(id, tool, frame["description"].as_str(), None)
                        }
                        Some(id) if shell.is_some() => {
                            self.start(id, tool, frame["description"].as_str(), shell)
                        }
                        _ => false,
                    };
                    if let (Some(id), Some(parent)) =
                        (frame["task_id"].as_str(), frame["parent_task_id"].as_str())
                    {
                        if let Some(task) = self
                            .tasks
                            .iter_mut()
                            .find(|t| t.id == id && t.parent_task_id.is_none())
                        {
                            task.parent_task_id = Some(parent.into());
                        }
                    }
                    started
                }
                Some("task_progress") => {
                    let Some(task) = self.tasks.iter_mut().find(|t| frame["task_id"] == t.id)
                    else {
                        return false;
                    };
                    if matches!(task.kind.as_deref(), Some("bash" | "monitor")) {
                        return false;
                    }
                    frame["summary"]
                        .as_str()
                        .or_else(|| frame["description"].as_str())
                        .is_some_and(|entry| task.record_activity(entry))
                }
                Some("task_notification") => frame["task_id"].as_str().is_some_and(|id| {
                    self.finish(
                        id,
                        frame["status"].as_str().unwrap_or(""),
                        frame["summary"].as_str(),
                    )
                }),
                Some("task_updated") => frame["task_id"].as_str().is_some_and(|id| {
                    self.finish(id, frame["patch"]["status"].as_str().unwrap_or(""), None)
                }),
                _ => false,
            },
            // An `isReplay` frame only echoes what Freddai wrote to stdin; it carries no tool results or notifications.
            Some("user") if frame["isReplay"] == true => false,
            Some("user") => {
                let mut changed = false;
                for b in frame["message"]["content"].as_array().into_iter().flatten() {
                    let Some(tool) = b["tool_use_id"]
                        .as_str()
                        .filter(|_| b["type"] == "tool_result")
                    else {
                        continue;
                    };
                    if let Some(agent) = self.resumes.get(tool).cloned() {
                        // SendMessage to a finished agent answers `{"success":true,"message":"Resuming agent …","resumedAgentId":"<id>"}`.
                        if texts(&b["content"])
                            .iter()
                            .any(|t| t.contains("Resuming agent") || t.contains("resumedAgentId"))
                        {
                            changed |= self.revive(&agent);
                        }
                        continue;
                    }
                    if let Some((description, kind)) = self.shell_launches.get(tool).cloned() {
                        // "Command running in background with ID: <id>. Output is being written to: …" (explicit or auto-backgrounded).
                        for text in texts(&b["content"]) {
                            if let Some(rest) = text.split("running in background with ID:").nth(1)
                            {
                                if let Some(id) = rest
                                    .split_whitespace()
                                    .next()
                                    .map(|i| i.trim_end_matches(['.', ',']))
                                    .filter(|i| !i.is_empty())
                                {
                                    changed |=
                                        self.start(id, Some(tool), Some(&description), Some(kind));
                                }
                            }
                        }
                        continue;
                    }
                    if !self.launches.contains_key(tool) {
                        continue;
                    }
                    for text in texts(&b["content"]) {
                        // "Async agent launched successfully. … agentId: <id> …"
                        if text.contains("Async agent launched") {
                            if let Some(rest) = text.split("agentId:").nth(1) {
                                if let Some(id) = rest.split_whitespace().next() {
                                    changed |= self.start(id, Some(tool), None, None);
                                }
                            }
                        }
                    }
                }
                for text in texts(&frame["message"]["content"]) {
                    if let (Some(id), Some(status)) = (tag(&text, "task-id"), tag(&text, "status"))
                    {
                        changed |= self.finish(id, status, tag(&text, "summary"));
                    }
                }
                changed
            }
            _ => false,
        }
    }

    /// The main agent produced a `result`. Hold while any background task is still running.
    pub(crate) fn on_result(&mut self) -> Settle {
        self.result_seen = true;
        if self.pending() > 0 {
            Settle::Hold
        } else {
            Settle::Finish
        }
    }

    /// A `result` was seen and background tasks are still running.
    pub(crate) fn holding(&self) -> bool {
        self.result_seen && self.pending() > 0
    }

    /// Running sub-agents (not shell/monitor tasks, which may legitimately stay silent for hours): `(id, description, kind)`.
    pub(crate) fn pending_agents(&self) -> Vec<(String, String, String)> {
        self.tasks
            .iter()
            .filter(|t| {
                t.status == "running" && !matches!(t.kind.as_deref(), Some("bash" | "monitor"))
            })
            .map(|t| {
                (
                    t.id.clone(),
                    t.description.clone(),
                    t.kind.clone().unwrap_or_else(|| "agent".into()),
                )
            })
            .collect()
    }

    /// Mark the given running sub-agents failed. A later genuine notification still updates them via `finish`.
    pub(crate) fn fail_ids(&mut self, ids: &[String], summary: &str) -> usize {
        let mut n = 0;
        for t in self
            .tasks
            .iter_mut()
            .filter(|t| t.status == "running" && ids.contains(&t.id))
        {
            t.status = "failed".into();
            t.interrupted = false;
            t.summary = Some(summary.into());
            n += 1;
        }
        n
    }

    /// All tasks reported back but the main agent never produced its follow-up `result`.
    pub(crate) fn wake_overdue(&self, grace: Duration, now: Instant) -> bool {
        self.wake_since
            .is_some_and(|t| now.duration_since(t) > grace)
    }

    /// The process ended while tasks were pending. Returns how many tasks were marked.
    pub(crate) fn fail_pending(&mut self, status: &str, summary: &str) -> usize {
        let mut n = 0;
        for t in self.tasks.iter_mut().filter(|t| t.status == "running") {
            t.status = status.into();
            t.interrupted = status == "stopped" && summary != "Stopped by the user.";
            t.summary = Some(summary.into());
            n += 1;
        }
        n
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn subagent_transcript_path_escapes_the_working_directory() {
        let p = subagent_transcript(
            Path::new("/h/.claude"),
            "/Users/denisduvauchelle/Documents/code/recursive-engine",
            "sess-1",
            "a1b2",
        );
        assert_eq!(p, PathBuf::from("/h/.claude/projects/-Users-denisduvauchelle-Documents-code-recursive-engine/sess-1/subagents/agent-a1b2.jsonl"));
    }

    fn launch(t: &mut Tracker, tool: &str, agent: &str) {
        let now = Instant::now();
        t.observe(&json!({"type":"assistant","message":{"id":"m","content":[{"type":"tool_use","id":tool,"name":"Agent","input":{"description":"Show subagents","subagent_type":"general-purpose","run_in_background":true}}]}}), now);
        t.observe(&json!({"type":"user","message":{"content":[{"type":"tool_result","tool_use_id":tool,"content":[{"type":"text","text":format!("Async agent launched successfully.\nagentId: {agent} (internal ID)")}]}]}}), now);
    }
    fn notify(t: &mut Tracker, agent: &str, status: &str) {
        t.observe(&json!({"type":"system","subtype":"task_notification","task_id":agent,"status":status,"summary":"done"}), Instant::now());
    }

    #[test]
    fn child_output_stays_with_the_matching_launch() {
        let mut tracker = Tracker::default();
        launch(&mut tracker, "tool-a", "a");
        launch(&mut tracker, "tool-b", "b");
        tracker.observe(&json!({"type":"assistant","parent_tool_use_id":"tool-b","message":{"content":[{"type":"text","text":"Inspecting files"},{"type":"tool_use","name":"Read"}]}}), Instant::now());
        assert!(tracker.tasks()[0].activity.is_empty());
        assert_eq!(
            tracker.tasks()[1].activity,
            ["Inspecting files", "Using Read"]
        );
    }

    #[test]
    fn pending_background_agent_keeps_the_turn_open_until_it_reports_and_the_main_agent_answers() {
        let mut t = Tracker::default();
        launch(&mut t, "toolu_1", "a1");
        assert_eq!(t.tasks()[0].description, "Show subagents");
        assert_eq!(t.tasks()[0].kind.as_deref(), Some("general-purpose"));
        assert_eq!(t.on_result(), Settle::Hold); // first result with a running task is not terminal
        notify(&mut t, "a1", "completed");
        assert_eq!(t.pending(), 0);
        assert!(!t.wake_overdue(Duration::from_secs(60), Instant::now()));
        assert!(t.wake_overdue(
            Duration::from_secs(60),
            Instant::now() + Duration::from_secs(61)
        ));
        t.observe(
            &json!({"type":"assistant","message":{"id":"m2","content":[]}}),
            Instant::now(),
        );
        assert!(!t.wake_overdue(
            Duration::from_secs(60),
            Instant::now() + Duration::from_secs(600)
        ));
        assert_eq!(t.on_result(), Settle::Finish);
        assert_eq!(t.tasks()[0].status, "completed");
    }

    #[test]
    fn system_task_events_and_text_notifications_are_equivalent_and_idempotent() {
        let mut t = Tracker::default();
        let now = Instant::now();
        t.observe(&json!({"type":"assistant","message":{"content":[{"type":"tool_use","id":"tu","name":"Task","input":{"description":"Scan","subagent_type":"Explore"}}]}}), now);
        assert!(t.observe(&json!({"type":"system","subtype":"task_started","task_id":"x","tool_use_id":"tu","description":"Scan repo","task_type":"local_agent"}), now));
        assert!(!t.observe(
            &json!({"type":"system","subtype":"task_started","task_id":"x","tool_use_id":"tu"}),
            now
        ));
        // A task with no known background launch (e.g. a foreground command) is not tracked.
        assert!(!t.observe(&json!({"type":"system","subtype":"task_started","task_id":"sh","task_type":"local_bash"}), now));
        assert_eq!(t.tasks().len(), 1);
        assert_eq!(t.tasks()[0].description, "Scan repo");
        assert!(t.observe(&json!({"type":"user","message":{"role":"user","content":"<task-notification>\n<task-id>x</task-id>\n<status>failed</status>\n<summary>Boom</summary>\n</task-notification>"}}), now));
        assert_eq!(
            (
                t.tasks()[0].status.as_str(),
                t.tasks()[0].summary.as_deref()
            ),
            ("failed", Some("Boom"))
        );
        assert_eq!(t.on_result(), Settle::Finish);
        let mut u = Tracker::default();
        u.observe(&json!({"type":"system","subtype":"task_started","task_id":"y","task_type":"local_agent","description":"D"}), now);
        assert!(u.observe(&json!({"type":"system","subtype":"task_updated","task_id":"y","patch":{"status":"killed"}}), now));
        assert_eq!(u.tasks()[0].status, "stopped");
    }

    fn bash_launch(t: &mut Tracker, tool: &str, background: bool) {
        t.observe(&json!({"type":"assistant","message":{"id":"m","content":[{"type":"tool_use","id":tool,"name":"Bash","input":{"command":"until ! pgrep job; do sleep 5; done","description":"Wait for the audit run","run_in_background":background}}]}}), Instant::now());
    }

    #[test]
    fn background_bash_holds_the_turn_until_its_notification() {
        let now = Instant::now();
        let mut t = Tracker::default();
        bash_launch(&mut t, "tb", true);
        assert!(t.observe(&json!({"type":"system","subtype":"task_started","task_id":"ba3","tool_use_id":"tb","task_type":"local_bash","description":"Wait for the audit run"}), now));
        // The tool_result announcing the same id is idempotent.
        assert!(!t.observe(&json!({"type":"user","message":{"content":[{"type":"tool_result","tool_use_id":"tb","content":"Command running in background with ID: ba3. Output is being written to: /tmp/x.output."}]}}), now));
        assert_eq!(t.tasks().len(), 1);
        assert_eq!(t.tasks()[0].kind.as_deref(), Some("bash"));
        assert_eq!(t.pending_names(), vec!["Wait for the audit run"]);
        assert_eq!(t.on_result(), Settle::Hold);
        assert!(t.observe(&json!({"type":"system","subtype":"task_notification","task_id":"ba3","status":"completed","summary":"done"}), now));
        assert_eq!(t.pending(), 0);
        // The agent answers the wake-up, then the turn finishes normally.
        t.observe(
            &json!({"type":"assistant","message":{"id":"m2","content":[]}}),
            now,
        );
        assert_eq!(t.on_result(), Settle::Finish);
    }

    #[test]
    fn background_bash_is_tracked_from_its_tool_result_alone_and_released_by_task_updated() {
        let now = Instant::now();
        let mut t = Tracker::default();
        // Auto-backgrounded: the call was not marked run_in_background, only the result says so.
        bash_launch(&mut t, "tb", false);
        assert!(!t.observe(&json!({"type":"system","subtype":"task_started","task_id":"b1","tool_use_id":"tb","task_type":"local_bash"}), now));
        assert!(t.observe(&json!({"type":"user","message":{"content":[{"type":"tool_result","tool_use_id":"tb","content":[{"type":"text","text":"Command running in background with ID: b1. Output is being written to: /tmp/b1.output."}]}]}}), now));
        assert_eq!(t.on_result(), Settle::Hold);
        assert!(t.observe(&json!({"type":"system","subtype":"task_updated","task_id":"b1","patch":{"status":"killed"}}), now));
        assert_eq!(t.tasks()[0].status, "stopped");
        assert_eq!(t.pending(), 0);
        // A foreground command that simply finished never holds the turn.
        let mut u = Tracker::default();
        bash_launch(&mut u, "tf", false);
        u.observe(&json!({"type":"user","message":{"content":[{"type":"tool_result","tool_use_id":"tf","content":"ok"}]}}), now);
        assert_eq!(u.on_result(), Settle::Finish);
    }

    #[test]
    fn monitor_task_holds_the_turn_and_ignores_non_terminal_events() {
        let now = Instant::now();
        let mut t = Tracker::default();
        t.observe(&json!({"type":"assistant","message":{"content":[{"type":"tool_use","id":"tm","name":"Monitor","input":{"description":"Watch deploy","command":"tail -f log"}}]}}), now);
        assert!(t.observe(&json!({"type":"system","subtype":"task_started","task_id":"m1","tool_use_id":"tm","task_type":"monitor"}), now));
        assert_eq!(t.tasks()[0].description, "Watch deploy");
        assert!(!t.observe(&json!({"type":"user","message":{"role":"user","content":"<task-notification>\n<task-id>m1</task-id>\n<summary>line</summary>\n</task-notification>"}}), now));
        assert_eq!(t.on_result(), Settle::Hold);
    }

    #[test]
    fn process_exit_with_pending_tasks_marks_them_failed() {
        let mut t = Tracker::default();
        launch(&mut t, "toolu_1", "a1");
        launch(&mut t, "toolu_2", "a2");
        notify(&mut t, "a2", "completed");
        assert_eq!(t.pending_names(), vec!["Show subagents"]);
        assert_eq!(t.fail_pending("failed", "Agent process ended"), 1);
        assert_eq!(t.pending(), 0);
        assert_eq!(
            (t.tasks()[0].status.as_str(), t.tasks()[1].status.as_str()),
            ("failed", "completed")
        );
    }

    fn task(id: &str, status: &str, interrupted: bool) -> BackgroundTask {
        BackgroundTask {
            id: id.into(),
            tool_use_id: None,
            description: format!("Task {id}"),
            kind: Some("general-purpose".into()),
            status: status.into(),
            activity: Vec::new(),
            summary: None,
            interrupted,
            parent_task_id: None,
        }
    }

    #[test]
    fn resume_preface_retains_child_identity_until_observed_recovery() {
        let mut tasks = vec![
            task("a1", "stopped", true),
            task("a2", "completed", false),
            task("a3", "failed", false),
            task("a4", "stopped", false),
            task("a5", "running", false),
        ];
        let mut legacy = task("a6", "stopped", false);
        legacy.summary = Some("Freddai closed while this sub-agent was running.".into());
        tasks.push(legacy);
        let text = take_resume_preface(&mut tasks).unwrap();
        assert!(
            text.contains("Task a1 (general-purpose, agentId a1)")
                && text.contains("agentId a6")
                && text.contains("SendMessage")
        );
        for other in ["a2", "a3", "a4", "a5"] {
            assert!(
                !text.contains(&format!("agentId {other}")),
                "{other} leaked into {text}"
            );
        }
        assert_eq!(
            take_resume_preface(&mut tasks).as_deref(),
            Some(text.as_str())
        );
        let mut done = vec![task("x", "completed", false)];
        assert!(take_resume_preface(&mut done).is_none());
    }

    #[test]
    fn send_message_resume_or_relaunch_turns_a_stopped_row_back_into_a_held_running_task() {
        let now = Instant::now();
        let mut t = Tracker::seeded(vec![
            task("a1", "stopped", true),
            task("a2", "stopped", true),
        ]);
        // The injected "stopped" notification for an already-stopped row changes nothing material.
        notify(&mut t, "a1", "stopped");
        assert_eq!(t.on_result(), Settle::Finish);
        let mut t = Tracker::seeded(vec![
            task("a1", "stopped", true),
            task("a2", "stopped", true),
        ]);
        t.observe(&json!({"type":"assistant","message":{"content":[{"type":"tool_use","id":"sm1","name":"SendMessage","input":{"to":"a1","message":"resume"}}]}}), now);
        assert!(t.observe(&json!({"type":"user","message":{"content":[{"type":"tool_result","tool_use_id":"sm1","content":[{"type":"text","text":"{\"success\":true,\"message\":\"Resuming agent a1\",\"resumedAgentId\":\"a1\"}"}]}]}}), now));
        assert_eq!(t.pending_names(), vec!["Task a1"]);
        assert_eq!(t.on_result(), Settle::Hold);
        notify(&mut t, "a1", "completed");
        assert_eq!(t.pending(), 0);
        // A relaunch announced with the same agent id by a new Agent call revives the other row.
        launch(&mut t, "toolu_9", "a2");
        assert_eq!(
            t.tasks().iter().find(|x| x.id == "a2").unwrap().status,
            "running"
        );
        assert_eq!(t.tasks().len(), 2);
        // A failed SendMessage does not revive anything.
        let mut u = Tracker::seeded(vec![task("a1", "stopped", true)]);
        u.observe(&json!({"type":"assistant","message":{"content":[{"type":"tool_use","id":"sm","name":"SendMessage","input":{"to":"a1"}}]}}), now);
        assert!(!u.observe(&json!({"type":"user","message":{"content":[{"type":"tool_result","tool_use_id":"sm","content":"no such agent","is_error":true}]}}), now));
        assert_eq!(u.pending(), 0);
    }
    #[test]
    fn user_stop_ends_the_row_as_stopped_by_you_and_releases_the_hold() {
        let now = Instant::now();
        let mut t = Tracker::default();
        t.observe(&json!({"type":"system","subtype":"task_started","task_id":"a","task_type":"local_agent","description":"Research"}), now);
        t.observe(&json!({"type":"system","subtype":"task_started","task_id":"b","task_type":"local_agent","description":"Other"}), now);
        assert_eq!(t.on_result(), Settle::Hold);
        t.request_stop("a");
        // Claude Code: task_updated killed, then the notification carrying the description as summary.
        assert!(t.observe(&json!({"type":"system","subtype":"task_updated","task_id":"a","patch":{"status":"killed"}}), now));
        assert!(!t.observe(&json!({"type":"system","subtype":"task_notification","task_id":"a","status":"stopped","summary":"Research"}), now), "second event for the same stop is not a change");
        let a = &t.tasks()[0];
        assert_eq!(
            (a.status.as_str(), a.summary.as_deref(), a.interrupted),
            ("stopped", Some(STOPPED_BY_YOU), false)
        );
        assert!(
            !a.stopped_by_interruption(),
            "a user stop is never reconciled on resume"
        );
        assert_eq!(
            t.tasks()[1].status,
            "running",
            "only the requested row stops"
        );
        assert!(t.holding());
        assert!(t.observe(&json!({"type":"system","subtype":"task_notification","task_id":"b","status":"stopped","summary":"Other"}), now));
        assert_eq!(
            t.tasks()[1].summary.as_deref(),
            Some("Other"),
            "a stop nobody asked for keeps the CLI's text"
        );
        assert!(!t.holding());
    }

    #[test]
    fn stopping_an_agent_ends_its_child_shell_rows_and_replays_are_inert() {
        let now = Instant::now();
        let mut t = Tracker::default();
        t.observe(&json!({"type":"system","subtype":"task_started","task_id":"a","task_type":"local_agent","description":"Research"}), now);
        bash_launch(&mut t, "tb", true);
        t.observe(&json!({"type":"system","subtype":"task_started","task_id":"b1","tool_use_id":"tb","task_type":"local_bash","parent_task_id":"a","owned_by_subagent":true}), now);
        assert_eq!(t.tasks()[1].parent_task_id.as_deref(), Some("a"));
        assert_eq!(t.pending(), 2);
        // An echoed stdin message (`--replay-user-messages`) never counts as a notification or tool result.
        assert!(!t.observe(&json!({"type":"user","isReplay":true,"message":{"content":"<task-notification><task-id>a</task-id><status>completed</status></task-notification>"}}), now));
        assert_eq!(t.pending(), 2);
        t.request_stop("a");
        t.observe(&json!({"type":"system","subtype":"task_updated","task_id":"a","patch":{"status":"killed"}}), now);
        assert_eq!(t.pending(), 0, "no phantom running child rows");
        assert_eq!(t.tasks()[1].status, "stopped");
        assert_eq!(t.tasks()[1].summary.as_deref(), Some(STOPPED_BY_YOU));
    }
}
