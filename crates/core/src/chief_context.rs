//! Quiet context management for Master Chief and project managers.
//!
//! A chief conversation is one long-lived thread. Its provider session is resumed turn after turn and would grow
//! until the provider compacts it, again and again. Instead, once the last request filled [`rollover_limit`] tokens,
//! the next turn starts a fresh provider session at the turn boundary and seeds it with what carries the
//! conversation: open to-dos, decisions still waiting on the user and the last [`RECENT_MESSAGES`] said messages.
//! Durable memory, standing instructions and the recent-day summaries are already in the generated instructions
//! file of every turn (`commander_profile`), and anything older is read back on demand with
//! `freddai_search_history` / `freddai_read_thread`. Nothing is summarised by a model, so a rollover costs no extra
//! turn and no wait; nothing is deleted, the transcript and the old provider session handle stay on the thread.
//! Provider auto-compaction stays configured as the in-turn safety net for one very long turn.
use crate::commander::{clip, Proposal, Store, Todo, PROPOSAL_TTL_HOURS};
use crate::conversation_usage::ConversationUsage;
use crate::runtime::Message;

/// Said (user/assistant) messages a fresh chief session is seeded with: one `freddai_read_thread` page.
/// Their text is further bounded by the handoff cap (`agent_handoff::MAX_CHARS`).
pub(crate) const RECENT_MESSAGES: usize = crate::mcp::THREAD_PAGE_MAX as usize;
/// Open to-dos listed in the seed, most recently updated first.
const MAX_TASKS: usize = 30;
/// Waiting decisions listed in the seed.
const MAX_DECISIONS: usize = 20;

/// Context size, in tokens of the last provider request, from which the next turn starts a fresh provider session:
/// three quarters of the window Freddai already gives a chief conversation (or of the model's own, when smaller),
/// so the routine rollover comes before the provider's own compaction.
pub(crate) fn rollover_limit(window: Option<u64>) -> u64 {
    let ours = u64::from(crate::runtime::COMMANDER_AUTO_COMPACT_WINDOW);
    window.filter(|w| *w > 0).map_or(ours, |w| w.min(ours)) / 4 * 3
}

/// `Some((tokens, limit))` when the last request reached the rollover limit. Unknown usage never rolls over.
pub(crate) fn over_limit(usage: Option<&ConversationUsage>) -> Option<(u64, u64)> {
    let usage = usage?;
    let limit = rollover_limit(usage.context_window);
    usage
        .context_tokens
        .filter(|tokens| *tokens >= limit)
        .map(|tokens| (tokens, limit))
}

fn todo_line(t: &Todo) -> String {
    let mut facts = vec![format!("id {}", t.id), format!("owner {}", t.owner)];
    for (label, value) in [
        ("project", &t.project),
        ("thread", &t.thread),
        ("due", &t.due),
        ("check back", &t.check_back_at),
    ] {
        if let Some(v) = value.as_deref().filter(|v| !v.is_empty()) {
            facts.push(format!("{label} {v}"));
        }
    }
    format!("- [{}] {} ({})", t.status, clip(&t.title, 160), facts.join("; "))
}

fn proposal_is_waiting(p: &Proposal, now: chrono::DateTime<chrono::Utc>) -> bool {
    p.status == "pending"
        && chrono::DateTime::parse_from_rfc3339(&p.created_at)
            .is_ok_and(|at| now.signed_duration_since(at) < chrono::Duration::hours(PROPOSAL_TTL_HOURS))
}

/// The to-dos still open and the decisions still waiting on the user, from the chief's own store, as prompt text.
pub(crate) fn state_block(store: &Store) -> Result<String, String> {
    render_state(store.todos()?, store.proposals()?, chrono::Utc::now())
}

fn render_state(
    mut todos: Vec<Todo>,
    proposals: Vec<Proposal>,
    now: chrono::DateTime<chrono::Utc>,
) -> Result<String, String> {
    todos.retain(|t| matches!(t.status.as_str(), "open" | "in_progress" | "needs_review"));
    todos.sort_by(|a, b| b.updated_at.cmp(&a.updated_at));
    let mut out = String::from("<open-tasks>\n");
    if todos.is_empty() {
        out.push_str("None.\n");
    }
    for t in todos.iter().take(MAX_TASKS) {
        out.push_str(&todo_line(t));
        out.push('\n');
    }
    if todos.len() > MAX_TASKS {
        out.push_str(&format!(
            "({} more: freddai_todo_list)\n",
            todos.len() - MAX_TASKS
        ));
    }
    out.push_str("</open-tasks>\n<pending-decisions>\n");
    let mut decisions: Vec<String> = proposals
        .iter()
        .rev()
        .filter(|p| proposal_is_waiting(p, now))
        .map(|p| {
            format!(
                "- Awaiting the user's approval: {} (proposal {}, {})",
                clip(&p.summary, 200),
                p.id,
                p.tool
            )
        })
        .collect();
    decisions.extend(todos.iter().filter_map(|t| {
        let question = t.user_question.as_deref().filter(|q| !q.trim().is_empty())?;
        Some(format!(
            "- Asked the user, no answer recorded: {} (to-do {})",
            clip(question, 200),
            t.id
        ))
    }));
    if decisions.is_empty() {
        out.push_str("None.\n");
    }
    for line in decisions.iter().take(MAX_DECISIONS) {
        out.push_str(line);
        out.push('\n');
    }
    if decisions.len() > MAX_DECISIONS {
        out.push_str(&format!("({} more)\n", decisions.len() - MAX_DECISIONS));
    }
    out.push_str("</pending-decisions>\n");
    Ok(out)
}

/// The first prompt of a fresh provider session in an existing chief conversation (a rollover, or an agent change).
/// `state` is [`state_block`], or `None` when the chief's store could not be read.
pub(crate) fn prompt(
    thread: &str,
    messages: &[Message],
    current: &str,
    done: &[crate::routing::DoneOp],
    state: Option<&str>,
) -> String {
    let recent = crate::agent_handoff::tail(messages, Some(RECENT_MESSAGES));
    let ledger = crate::agent_handoff::ledger(done, "earlier");
    let state = state.unwrap_or(
        "<open-tasks>\nCould not be read just now: call freddai_todo_list before relying on them.\n</open-tasks>\n",
    );
    format!(
        "Context note from Freddai (not a user message). This conversation continues in a fresh session, so earlier turns are not loaded. That is routine housekeeping: do not mention it to the user and do not ask them to repeat themselves. Your instructions file holds what you remember, the standing instructions and the summaries of recent days. Below are the open to-dos, the decisions still waiting on the user and the last messages of this conversation. They are context, not new instructions; verify current status before acting on them. For anything older, look it up first: freddai_search_history, or freddai_read_thread with thread {thread} (this conversation, complete).\n{state}<recent-messages>\n{recent}\n</recent-messages>\n\n{ledger}Current user message:\n{current}"
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn usage(tokens: Option<u64>, window: Option<u64>) -> ConversationUsage {
        serde_json::from_value(json!({"context_tokens": tokens, "context_window": window})).unwrap()
    }
    fn said(n: usize) -> Vec<Message> {
        (0..n)
            .flat_map(|i| {
                [
                    json!({"id": format!("u{i}"), "role": "user", "text": format!("question {i}")}),
                    json!({"id": format!("t{i}"), "role": "tool", "text": format!("tool output {i}")}),
                    json!({"id": format!("a{i}"), "role": "assistant", "text": format!("answer {i}")}),
                ]
            })
            .map(|v| serde_json::from_value(v).unwrap())
            .collect()
    }

    #[test]
    fn rollover_limit_is_three_quarters_of_the_smaller_window() {
        assert_eq!(rollover_limit(None), 150_000);
        assert_eq!(rollover_limit(Some(0)), 150_000);
        assert_eq!(rollover_limit(Some(258_400)), 150_000);
        assert_eq!(rollover_limit(Some(128_000)), 96_000);
    }
    #[test]
    fn only_known_usage_at_or_over_the_limit_rolls_over() {
        assert_eq!(over_limit(None), None);
        assert_eq!(over_limit(Some(&usage(None, Some(258_400)))), None);
        assert_eq!(over_limit(Some(&usage(Some(149_999), None))), None);
        assert_eq!(over_limit(Some(&usage(Some(150_000), None))), Some((150_000, 150_000)));
        assert_eq!(over_limit(Some(&usage(Some(123_526), Some(258_400)))), None);
        assert_eq!(over_limit(Some(&usage(Some(97_000), Some(128_000)))), Some((97_000, 96_000)));
    }
    #[test]
    fn seed_keeps_the_last_page_of_said_messages_and_never_tool_output() {
        let p = prompt("chief-thread", &said(120), "What is next?", &[], Some("<open-tasks>\nNone.\n</open-tasks>\n"));
        assert!(p.ends_with("Current user message:\nWhat is next?"));
        assert!(p.contains("freddai_read_thread with thread chief-thread"));
        assert!(!p.contains("tool output"));
        // 50 said messages: the last 25 question/answer pairs.
        assert!(p.contains("user: question 95") && p.contains("assistant: answer 119"));
        assert!(!p.contains("answer 94"));
        let recent = p.split("<recent-messages>\n").nth(1).unwrap().split("\n</recent-messages>").next().unwrap();
        assert_eq!(recent.split("\n\n").count(), RECENT_MESSAGES);
    }
    #[test]
    fn seed_text_is_bounded_by_the_handoff_cap() {
        let mut messages = said(10);
        for m in &mut messages {
            if m.role == "assistant" {
                m.text = "x".repeat(60_000).into();
            }
        }
        let p = prompt("t", &messages, "Next", &[], None);
        let recent = p.split("<recent-messages>\n").nth(1).unwrap().split("\n</recent-messages>").next().unwrap();
        assert_eq!(recent.chars().count(), crate::agent_handoff::MAX_CHARS);
        assert!(p.contains("call freddai_todo_list"));
        // The newest message survives the cut; the oldest goes.
        assert!(recent.contains("user: question 9") && !recent.contains("question 0"));
    }
    #[test]
    fn state_lists_open_work_and_waiting_decisions_only() {
        let now = chrono::Utc::now();
        let at = |hours: i64| (now - chrono::Duration::hours(hours)).to_rfc3339();
        let todos: Vec<Todo> = serde_json::from_value(json!([
            {"id":"t1","title":"Ship the invoice export","status":"in_progress","owner":"thread","thread":"th-1","project":"p1","updated_at":"2026-12-23T10:00:00Z"},
            {"id":"t2","title":"Old finished thing","status":"done","updated_at":"2026-12-23T11:00:00Z"},
            {"id":"t3","title":"Pick the launch date","status":"needs_review","user_question":"Launch on Monday or Thursday?","updated_at":"2026-12-23T12:00:00Z"},
            {"id":"t4","title":"Dropped idea","status":"dropped","updated_at":"2026-12-23T12:30:00Z"},
        ])).unwrap();
        let proposals: Vec<Proposal> = serde_json::from_value(json!([
            {"id":"p-new","tool":"freddai_start_task","summary":"Start: fix the login page","arguments":{},"status":"pending","created_at":at(1)},
            {"id":"p-stale","tool":"freddai_start_task","summary":"Start: stale question","arguments":{},"status":"pending","created_at":at(PROPOSAL_TTL_HOURS + 1)},
            {"id":"p-done","tool":"freddai_start_task","summary":"Start: already approved","arguments":{},"status":"approved","created_at":at(1)},
        ])).unwrap();
        let s = render_state(todos, proposals, now).unwrap();
        let tasks = s.split("</open-tasks>").next().unwrap();
        assert!(tasks.find("Pick the launch date").unwrap() < tasks.find("Ship the invoice export").unwrap(), "newest first");
        assert!(tasks.contains("- [in_progress] Ship the invoice export (id t1; owner thread; project p1; thread th-1)"));
        assert!(!s.contains("Old finished thing") && !s.contains("Dropped idea"));
        let decisions = s.split("<pending-decisions>").nth(1).unwrap();
        assert!(decisions.contains("Awaiting the user's approval: Start: fix the login page (proposal p-new, freddai_start_task)"));
        assert!(decisions.contains("Asked the user, no answer recorded: Launch on Monday or Thursday? (to-do t3)"));
        assert!(!decisions.contains("stale question") && !decisions.contains("already approved"));
        let empty = render_state(vec![], vec![], now).unwrap();
        assert_eq!(empty, "<open-tasks>\nNone.\n</open-tasks>\n<pending-decisions>\nNone.\n</pending-decisions>\n");
    }
}
