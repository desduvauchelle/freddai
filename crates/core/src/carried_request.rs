//! Pending requests that outlive their agent process (host restart while the thread waited).
//!
//! The request frame stays in `Session::pending` so every list, counter and card treats the thread
//! as needing the user. Freddai's own bookkeeping lives under the frame's `"freddai"` key:
//! `asked_at` (stamped when the card was first shown) and `carried_over` (set when the process died
//! with the card unanswered). A carried-over request is answered by resuming the provider session
//! (`Runtime::respond`). Allow on a carried-over tool approval arms a one-shot, in-memory
//! [`Allowance`] for the resumed turn only; nothing persisted can arm it.
use std::path::{Path, PathBuf};

use serde_json::{json, Value};

const KEY: &str = "freddai";
const LINE_CHARS: usize = 160;

/// When the card was first shown (epoch ms), if stamped.
pub fn asked_at(frame: &Value) -> Option<u64> {
    frame[KEY]["asked_at"].as_u64()
}
/// Stamp `asked_at` once on a newly shown request frame.
pub fn stamp_asked(frame: &mut Value, at: u64) {
    if asked_at(frame).is_some() {
        return;
    }
    if let Some(map) = frame.as_object_mut() {
        let meta = map.entry(KEY).or_insert_with(|| json!({}));
        if let Some(meta) = meta.as_object_mut() {
            meta.insert("asked_at".into(), json!(at));
        }
    }
}
pub fn is_carried(pending: Option<&Value>) -> bool {
    pending.is_some_and(|f| f[KEY]["carried_over"].is_object())
}
/// Flag the request as carried over a restart. `asked_at` is kept (or set to `at` when missing).
pub fn mark_carried(frame: &mut Value, at: u64) {
    stamp_asked(frame, at);
    if let Some(meta) = frame.get_mut(KEY).and_then(Value::as_object_mut) {
        meta.insert("carried_over".into(), json!({"at": at}));
    }
}

/// What a Claude `can_use_tool` request asks for. `None` for any other frame.
pub fn claude_tool(frame: &Value) -> Option<(&str, &Value)> {
    if frame["type"] != "control_request" || frame["request"]["subtype"] != "can_use_tool" {
        return None;
    }
    Some((
        frame["request"]["tool_name"].as_str()?,
        &frame["request"]["input"],
    ))
}
pub fn is_question(tool: &str) -> bool {
    tool == "AskUserQuestion"
}
/// Whether this provider/frame can be resumed and re-asked after a restart. Only Claude: it resumes
/// the exact session with `--resume` and re-emits the same `can_use_tool` request when the tool is
/// retried, so an exact match is possible. Codex and ACP adapters have no equivalent guarantee.
pub fn resumable(provider: &str, frame: &Value) -> bool {
    provider == "claude" && claude_tool(frame).is_some()
}

/// Human label for a request: `Bash: rm -rf build` (one line, clipped).
pub fn label(frame: &Value) -> String {
    if let Some((tool, input)) = claude_tool(frame) {
        let detail = one_line(input);
        return if detail.is_empty() {
            tool.to_string()
        } else {
            format!("{tool}: {detail}")
        };
    }
    let method = frame["method"].as_str().unwrap_or("");
    let detail = one_line(&frame["params"]);
    let name = if method.contains("commandExecution") {
        "Run command"
    } else if method.contains("fileChange") {
        "Change files"
    } else if method.contains("requestUserInput") || method.contains("elicitation") {
        "Answer a question"
    } else if method == "session/request_permission" {
        frame["params"]["toolCall"]["title"]
            .as_str()
            .unwrap_or("Use a tool")
    } else {
        "Use a tool"
    };
    if detail.is_empty() || method == "session/request_permission" {
        name.to_string()
    } else {
        format!("{name}: {detail}")
    }
}
fn clip(text: &str) -> String {
    let flat = text.split_whitespace().collect::<Vec<_>>().join(" ");
    if flat.chars().count() <= LINE_CHARS {
        return flat;
    }
    format!("{}…", flat.chars().take(LINE_CHARS).collect::<String>())
}
/// One-line summary of a tool input: the most telling field, else compact JSON.
pub fn one_line(input: &Value) -> String {
    for key in [
        "command",
        "file_path",
        "path",
        "url",
        "pattern",
        "query",
        "description",
        "prompt",
    ] {
        if let Some(text) = input[key].as_str().filter(|t| !t.trim().is_empty()) {
            return clip(text);
        }
        if let Some(parts) = input[key].as_array() {
            let joined: Vec<&str> = parts.iter().filter_map(Value::as_str).collect();
            if !joined.is_empty() {
                return clip(&joined.join(" "));
            }
        }
    }
    match input {
        Value::Null => String::new(),
        Value::Object(map) if map.is_empty() => String::new(),
        other => clip(&other.to_string()),
    }
}

/// Canonical JSON text: object keys sorted at every level, no whitespace. Two inputs are the same
/// request only when their canonical texts are byte-equal.
pub fn canonical(value: &Value) -> String {
    match value {
        Value::Object(map) => {
            let mut keys: Vec<&String> = map.keys().collect();
            keys.sort();
            let body: Vec<String> = keys
                .into_iter()
                .map(|k| format!("{}:{}", Value::String(k.clone()), canonical(&map[k])))
                .collect();
            format!("{{{}}}", body.join(","))
        }
        Value::Array(items) => format!(
            "[{}]",
            items.iter().map(canonical).collect::<Vec<_>>().join(",")
        ),
        other => other.to_string(),
    }
}

/// The user's Allow on a carried-over tool approval, valid for the first permission request of
/// the resumed turn only. Never serialized.
#[derive(Clone, Debug, PartialEq)]
pub struct Allowance {
    pub tool_name: String,
    /// Canonical JSON of the approved input.
    pub input: String,
}
impl Allowance {
    pub fn from_frame(frame: &Value) -> Option<Self> {
        let (tool, input) = claude_tool(frame)?;
        (!is_question(tool)).then(|| Self {
            tool_name: tool.into(),
            input: canonical(input),
        })
    }
    /// Exact match only: same tool name and canonical-JSON-equal input.
    pub fn matches(&self, frame: &Value) -> bool {
        claude_tool(frame)
            .is_some_and(|(tool, input)| tool == self.tool_name && canonical(input) == self.input)
    }
}
/// Host-internal launch marker for the turn that answers a carried-over request.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct Resume {
    /// The request key the user answered (for logs).
    pub request: String,
    pub allowance: Option<Allowance>,
}

/// Outcome of a permission request seen during the resumed turn.
#[derive(Debug, PartialEq, Eq)]
pub enum Check {
    /// No allowance armed (normal turn, or already consumed).
    None,
    /// Exact match: answer `allow` without showing a card.
    Apply,
    /// The first request differs: show it normally; the allowance is gone.
    Mismatch,
}
/// One-shot allowance held by the turn supervisor. Dropping it unused (turn ended) logs
/// `approval.carried_over_unused reason=turn_ended`.
pub struct OneShot {
    allowance: Option<Allowance>,
    root: PathBuf,
    thread: String,
}
impl OneShot {
    pub fn new(allowance: Option<Allowance>, root: &Path, thread: &str) -> Self {
        Self {
            allowance,
            root: root.to_path_buf(),
            thread: thread.into(),
        }
    }
    pub fn armed(&self) -> bool {
        self.allowance.is_some()
    }
    /// Consume the allowance on the first permission request, whatever it is.
    pub fn check(&mut self, frame: &Value) -> Check {
        let Some(allowance) = self.allowance.take() else {
            return Check::None;
        };
        if allowance.matches(frame) {
            crate::runtime::preferences_log(
                &self.root,
                &format!(
                    "ev=approval.carried_over_applied thread={} tool={} request={}",
                    self.thread, allowance.tool_name, frame["request_id"]
                ),
            );
            Check::Apply
        } else {
            crate::runtime::preferences_log(&self.root, &format!(
                "ev=approval.carried_over_unused thread={} reason=first_request_differs approved_tool={} seen_tool={}",
                self.thread, allowance.tool_name, claude_tool(frame).map(|(t, _)| t).unwrap_or("other")
            ));
            Check::Mismatch
        }
    }
}
impl Drop for OneShot {
    fn drop(&mut self) {
        if let Some(allowance) = self.allowance.take() {
            crate::runtime::preferences_log(
                &self.root,
                &format!(
                    "ev=approval.carried_over_unused thread={} reason=turn_ended approved_tool={}",
                    self.thread, allowance.tool_name
                ),
            );
        }
    }
}

/// Prompt that resumes a carried-over tool approval the user just allowed.
pub fn allow_prompt(frame: &Value) -> String {
    format!(
        "Freddai restarted while you were waiting for permission to use {}. That action did NOT run. \
The user has now approved it. Carry on from where you left off: request that exact tool call again \
and it will be allowed once.",
        label(frame)
    )
}
/// Prompt that resumes a carried-over AskUserQuestion with the user's answers.
pub fn answers_prompt(frame: &Value, answers: &Value) -> String {
    let mut lines = vec![
        "Freddai restarted while you were waiting for the user's answers to your questions (AskUserQuestion). \
The question tool call did NOT complete. The user has now answered:"
            .to_string(),
    ];
    let questions = claude_tool(frame)
        .and_then(|(_, input)| input["questions"].as_array().cloned())
        .unwrap_or_default();
    let mut answered = std::collections::HashSet::new();
    for q in &questions {
        let text = q["question"].as_str().unwrap_or("");
        let key = q["id"].as_str().unwrap_or(text);
        let answer = answers[key]
            .as_str()
            .or_else(|| answers[text].as_str())
            .unwrap_or("(no answer)");
        answered.insert(key.to_string());
        answered.insert(text.to_string());
        lines.push(format!("- {text}\n  Answer: {answer}"));
    }
    if let Some(map) = answers.as_object() {
        for (key, value) in map.iter().filter(|(k, _)| !answered.contains(k.as_str())) {
            lines.push(format!(
                "- {key}\n  Answer: {}",
                value
                    .as_str()
                    .map(str::to_string)
                    .unwrap_or_else(|| value.to_string())
            ));
        }
    }
    lines.push(
        "Carry on from there using these answers; do not ask the same questions again.".into(),
    );
    lines.join("\n")
}

#[cfg(test)]
mod tests {
    use super::*;
    fn frame(tool: &str, input: Value) -> Value {
        json!({"type":"control_request","request_id":"r1","request":{"subtype":"can_use_tool","tool_name":tool,"input":input}})
    }
    #[test]
    fn canonical_json_ignores_key_order_but_nothing_else() {
        let a = json!({"b":1,"a":{"y":[1,2],"x":"s"}});
        let b: Value = serde_json::from_str(r#"{"a":{"x":"s","y":[1,2]},"b":1}"#).unwrap();
        assert_eq!(canonical(&a), canonical(&b));
        assert_ne!(canonical(&json!({"a":1})), canonical(&json!({"a":1.0})));
        assert_ne!(
            canonical(&json!({"a":[1,2]})),
            canonical(&json!({"a":[2,1]}))
        );
        assert_ne!(canonical(&json!({"a":"x"})), canonical(&json!({"a":"x "})));
    }
    #[test]
    fn allowance_matches_exactly_and_never_for_questions() {
        let approved = frame(
            "Bash",
            json!({"command":"rm -rf build","description":"Clean"}),
        );
        let allowance = Allowance::from_frame(&approved).unwrap();
        assert!(allowance.matches(&frame(
            "Bash",
            json!({"description":"Clean","command":"rm -rf build"})
        )));
        assert!(!allowance.matches(&frame("Bash", json!({"command":"rm -rf build"}))));
        assert!(!allowance.matches(&frame(
            "Bash",
            json!({"command":"rm -rf build ","description":"Clean"})
        )));
        assert!(!allowance.matches(&frame(
            "Shell",
            json!({"command":"rm -rf build","description":"Clean"})
        )));
        assert!(
            Allowance::from_frame(&frame("AskUserQuestion", json!({"questions":[]}))).is_none()
        );
        assert!(Allowance::from_frame(
            &json!({"id":4,"method":"item/commandExecution/requestApproval"})
        )
        .is_none());
    }
    #[test]
    fn one_shot_is_consumed_by_the_first_request_even_on_mismatch() {
        let root = std::env::temp_dir().join(format!("carried-{}", std::process::id()));
        let approved = frame("Bash", json!({"command":"ls"}));
        let mut shot = OneShot::new(Allowance::from_frame(&approved), &root, "t");
        assert_eq!(
            shot.check(&frame("Bash", json!({"command":"pwd"}))),
            Check::Mismatch
        );
        assert_eq!(
            shot.check(&approved),
            Check::None,
            "gone after the first request"
        );
        let mut shot = OneShot::new(Allowance::from_frame(&approved), &root, "t");
        assert_eq!(shot.check(&approved), Check::Apply);
        assert_eq!(shot.check(&approved), Check::None, "one-shot");
        let _ = std::fs::remove_dir_all(root);
    }
    #[test]
    fn markers_and_prompts() {
        let mut f = frame("Bash", json!({"command":"cargo test"}));
        assert!(!is_carried(Some(&f)));
        stamp_asked(&mut f, 5);
        stamp_asked(&mut f, 9);
        assert_eq!(asked_at(&f), Some(5));
        mark_carried(&mut f, 10);
        assert!(is_carried(Some(&f)));
        assert_eq!(asked_at(&f), Some(5));
        let prompt = allow_prompt(&f);
        assert!(
            prompt.contains("Bash: cargo test")
                && prompt.contains("did NOT run")
                && prompt.contains("approved")
        );
        let q = frame(
            "AskUserQuestion",
            json!({"questions":[{"question":"Which DB?","options":[{"label":"SQLite"}]}]}),
        );
        let prompt = answers_prompt(&q, &json!({"Which DB?":"SQLite"}));
        assert!(prompt.contains("Which DB?") && prompt.contains("Answer: SQLite"));
    }
}
