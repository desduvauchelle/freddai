//! Auto-dispatch of a message sent into a thread whose turn is already running: a small model decides
//! whether it should wait (`queue`), be injected into the running turn (`steer`) or replace it (`interrupt`).
//! The runtime persists the message as a queue entry first; this module only classifies.
use std::process::Command;
use std::time::Duration;

use serde_json::Value;

const TIMEOUT: Duration = Duration::from_secs(20);
/// Alias understood by the Claude CLI; always the small, fast model.
const MODEL: &str = "haiku";
const EFFORT: &str = "low";
pub(crate) const CONTEXT_CHARS: usize = 1500;
const REASON_CHARS: usize = 160;

pub(crate) const CHOICES: [&str; 3] = ["queue", "steer", "interrupt"];

/// What the classifier sees. Every field is already truncated by `clip_head`/`clip_tail`.
#[derive(Clone, Debug, Default)]
pub struct DispatchInput {
    /// The user message(s) that started the running turn.
    pub running_request: String,
    /// The latest assistant text of the running turn.
    pub latest_assistant: String,
    /// Name of the tool the agent is running right now, when known.
    pub running_tool: Option<String>,
    /// The message to dispatch.
    pub new_message: String,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Decision {
    pub choice: String,
    pub reason: String,
}

pub(crate) fn clip_head(text: &str, max: usize) -> String {
    let text = text.trim();
    if text.chars().count() <= max {
        return text.to_owned();
    }
    let mut out: String = text.chars().take(max).collect();
    out.push_str(" [...]");
    out
}

pub(crate) fn clip_tail(text: &str, max: usize) -> String {
    let text = text.trim();
    let count = text.chars().count();
    if count <= max {
        return text.to_owned();
    }
    let tail: String = text.chars().skip(count - max).collect();
    format!("[...] {tail}")
}

pub(crate) fn prompt(input: &DispatchInput) -> String {
    let tool = input
        .running_tool
        .as_deref()
        .map(|t| format!("Tool running right now: {t}\n"))
        .unwrap_or_default();
    format!(
        "You route a new chat message sent to an AI coding agent that is busy with a task.\n\
Pick exactly one:\n\
- interrupt: the user says stop, cancel, wait or no; says the current work is wrong or no longer wanted; swaps the core subject or target of the task for a different one (e.g. \"compare against X instead of Y\"), which makes the work done so far wasted; or gives an urgent replacement task.\n\
- steer: the message ADDS to or narrows the current task (an extra detail, a filter, a constraint) so the work done so far stays useful, or answers something the agent is doing.\n\
- queue: it is a separate request that can wait until the current work finishes: an unrelated question, or a different deliverable to do afterwards (\"when you're done, ...\", \"then ...\"), even if it mentions the same topic. It does not change how the current task is done.\n\
If it is related to the current task but unclear, choose steer. If it is unrelated and unclear, choose queue.\n\
\n\
Reply with ONLY one JSON object, no other text: {{\"choice\":\"queue|steer|interrupt\",\"reason\":\"<= 12 words\"}}\n\
\n\
The message that started the running task:\n<request>\n{}\n</request>\n\
\n\
The agent's latest text:\n<agent>\n{}\n</agent>\n\
{tool}\n\
The new message:\n<new_message>\n{}\n</new_message>\n",
        input.running_request, input.latest_assistant, input.new_message
    )
}

/// Tolerant parse: takes the first `{` .. last `}` of the output, so prose or code fences around the JSON are fine.
pub(crate) fn parse(raw: &str) -> Result<Decision, String> {
    let (start, end) = match (raw.find('{'), raw.rfind('}')) {
        (Some(s), Some(e)) if e > s => (s, e),
        _ => {
            return Err(format!(
                "classifier returned no JSON object: {}",
                clip_head(raw, 200)
            ))
        }
    };
    let value: Value = serde_json::from_str(&raw[start..=end]).map_err(|e| {
        format!(
            "classifier returned unparsable JSON ({e}): {}",
            clip_head(raw, 200)
        )
    })?;
    let choice = value["choice"]
        .as_str()
        .map(|c| c.trim().to_lowercase())
        .unwrap_or_default();
    if !CHOICES.contains(&choice.as_str()) {
        return Err(format!(
            "classifier returned an unknown choice {choice:?}: {}",
            clip_head(raw, 200)
        ));
    }
    let reason = value["reason"]
        .as_str()
        .map(|r| clip_head(r, REASON_CHARS))
        .unwrap_or_default();
    Ok(Decision { choice, reason })
}

/// One tool-free `claude -p` call on the small model. `cmd` is the account's real CLI command.
pub(crate) fn classify(cmd: Command, cwd: &str, input: &DispatchInput) -> Result<Decision, String> {
    let raw = crate::day_summary::side_claude(
        cmd,
        cwd,
        &prompt(input),
        TIMEOUT,
        Some(MODEL),
        Some(EFFORT),
    )?;
    parse(&raw)
}

#[cfg(test)]
pub(crate) mod testing {
    use super::*;
    use std::path::{Path, PathBuf};
    use std::sync::{Arc, Mutex};
    pub type Decider = Arc<dyn Fn(&DispatchInput) -> Result<Decision, String> + Send + Sync>;
    static OVERRIDES: Mutex<Vec<(PathBuf, Decider)>> = Mutex::new(Vec::new());
    /// Replace the classifier for the runtime rooted at `root` (so tests never spawn claude).
    pub fn set(root: &Path, decider: Decider) {
        let mut o = OVERRIDES.lock().unwrap();
        o.retain(|(r, _)| r != root);
        o.push((root.to_path_buf(), decider));
    }
    pub fn get(root: &Path) -> Option<Decider> {
        OVERRIDES
            .lock()
            .unwrap()
            .iter()
            .find(|(r, _)| r == root)
            .map(|(_, d)| d.clone())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn parses_plain_fenced_and_wrapped_json() {
        let d = parse(r#"{"choice":"steer","reason":"adds a constraint"}"#).unwrap();
        assert_eq!(
            (d.choice.as_str(), d.reason.as_str()),
            ("steer", "adds a constraint")
        );
        let d = parse("```json\n{\"choice\":\"Interrupt\",\"reason\":\"user said stop\"}\n```")
            .unwrap();
        assert_eq!(d.choice, "interrupt");
        let d = parse("Sure! {\"choice\":\"queue\"} done").unwrap();
        assert_eq!((d.choice.as_str(), d.reason.as_str()), ("queue", ""));
    }
    #[test]
    fn rejects_garbage_loudly() {
        assert!(parse("no json here").unwrap_err().contains("no JSON"));
        assert!(parse("{\"choice\":\"maybe\"}")
            .unwrap_err()
            .contains("unknown choice"));
        assert!(parse("{choice: steer}").unwrap_err().contains("unparsable"));
    }
    #[test]
    fn clips_head_and_tail() {
        assert_eq!(clip_head("abcdef", 3), "abc [...]");
        assert_eq!(clip_tail("abcdef", 3), "[...] def");
        assert_eq!(clip_head("abc", 3), "abc");
    }
    #[test]
    fn prompt_carries_all_inputs() {
        let p = prompt(&DispatchInput {
            running_request: "build X".into(),
            latest_assistant: "working".into(),
            running_tool: Some("Bash".into()),
            new_message: "stop".into(),
        });
        for needle in [
            "build X",
            "working",
            "Tool running right now: Bash",
            "stop",
            "interrupt",
            "steer",
            "queue",
        ] {
            assert!(p.contains(needle), "{needle}");
        }
    }

    /// Real-model check (costs a few Haiku calls): `cargo test -p freddai-core --lib real_classifier -- --ignored --nocapture`.
    /// Uses the plain `claude` binary on PATH, like `command()` minus the account env.
    #[test]
    #[ignore]
    fn real_classifier_matches_expected_choices() {
        let cases = [
            ("stop, actually don't do that", "interrupt"),
            ("also include pricing for each", "steer"),
            (
                "when you're done, draft an email to Sarah about Friday",
                "queue",
            ),
            (
                "no wait, compare against Jira instead of Linear",
                "interrupt",
            ),
            ("focus on ones with a free tier", "steer"),
            ("what's the weather tomorrow", "queue"),
        ];
        let cwd = std::env::temp_dir().to_string_lossy().into_owned();
        let mut wrong = Vec::new();
        for (message, expected) in cases {
            let input = DispatchInput {
                running_request:
                    "research the top 5 competitors to Linear and write a comparison table".into(),
                latest_assistant: "searching the web for project management tools…".into(),
                running_tool: None,
                new_message: message.into(),
            };
            let started = std::time::Instant::now();
            let result = classify(Command::new("claude"), &cwd, &input);
            let ms = started.elapsed().as_millis();
            match &result {
                Ok(d) => println!(
                    "{message:?} => {} ({:?}) expected={expected} ms={ms}",
                    d.choice, d.reason
                ),
                Err(e) => println!("{message:?} => ERROR {e} ms={ms}"),
            }
            if result.map(|d| d.choice).as_deref() != Ok(expected) {
                wrong.push(message);
            }
        }
        assert!(wrong.is_empty(), "misclassified: {wrong:?}");
    }
}
