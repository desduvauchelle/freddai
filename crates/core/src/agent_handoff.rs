//! Pure state/context transition used only at a turn boundary.
use crate::runtime::{Message, Session};
/// Switch the thread to `agent`. The prior permission mode survives when the new agent supports Full access, otherwise it falls to Ask
/// and the Full access choice is held on the thread (`Session::full_access_held`) until an agent can give it again.
/// Returns why the mode resolved as it did, for the caller's log line.
pub fn change(session: &mut Session, agent: &str, new_agent_supports_bypass: bool) -> &'static str {
    session
        .agent_history
        .push((session.account.clone(), session.provider_id.take()));
    session.account = agent.to_string();
    let level = crate::model_levels::level(session.options.model.as_deref())
        .ok()
        .flatten()
        .unwrap_or("normal");
    session.options.model = Some(format!("freddai-level:{level}"));
    session.options.effort = None;
    use crate::runtime::PermissionMode::{Ask, Bypass};
    let (mode, reason) = match session.options.permission_mode.unwrap_or_default() {
        Bypass if new_agent_supports_bypass => (Bypass, "inherited"),
        Bypass => (Ask, "provider_unsupported"),
        Ask => (Ask, "inherited"),
    };
    session.options.permission_mode = Some(mode);
    if reason == "provider_unsupported" {
        // The owner's choice is kept for the next agent that can give it (`runtime::settle_full_access_hold`).
        session.full_access_held = true;
    }
    reason
}
/// Older text beyond this many characters is left out of a handoff.
pub(crate) const MAX_CHARS: usize = 200_000;
/// Whether the whole conversation reaches the next agent: nothing cut off, and no attachment (only text is handed over).
pub fn fits(messages: &[Message]) -> bool {
    let said = messages
        .iter()
        .filter(|m| matches!(m.role.as_str(), "user" | "assistant"));
    let mut total = 0;
    for m in said {
        total += m.role.len() + 4 + m.text.as_str().chars().count();
        if total > MAX_CHARS || !m.attachments.is_empty() {
            return false;
        }
    }
    true
}
/// [`prompt_with_ledger`] with nothing recorded.
#[cfg(test)]
pub fn prompt(messages: &[Message], current: &str) -> String {
    prompt_with_ledger(messages, current, &[])
}
/// The said (user/assistant) part of a transcript, oldest first, as `role: text` blocks: at most the last
/// `max_messages` of them (all when `None`) and never more than [`MAX_CHARS`], cut from the oldest end.
pub(crate) fn tail(messages: &[Message], max_messages: Option<usize>) -> String {
    let said: Vec<&Message> = messages
        .iter()
        .filter(|m| matches!(m.role.as_str(), "user" | "assistant"))
        .collect();
    let skip = max_messages.map_or(0, |max| said.len().saturating_sub(max));
    let history = said[skip..]
        .iter()
        .map(|m| format!("{}: {}", m.role, m.text.as_str()))
        .collect::<Vec<_>>()
        .join("\n\n");
    history
        .chars()
        .rev()
        .take(MAX_CHARS)
        .collect::<Vec<_>>()
        .into_iter()
        .rev()
        .collect()
}
/// The writes a thread already completed, as a prompt block ending in a blank line; empty when there are none.
pub(crate) fn ledger(done: &[crate::routing::DoneOp], since: &str) -> String {
    if done.is_empty() {
        return String::new();
    }
    let lines: Vec<String> = done
        .iter()
        .map(|op| {
            format!(
                "- {} → {} (request_id {})",
                op.tool,
                op.target.as_deref().unwrap_or("unknown target"),
                op.request_id.as_deref().unwrap_or("none")
            )
        })
        .collect();
    format!(
        "Writes already completed in this thread {since} (do NOT repeat them; if one must be retried, reuse its request_id so it is applied once):\n{}\n\n",
        lines.join("\n")
    )
}
/// [`prompt`] plus the writes the thread already completed, so the new agent does not repeat them.
pub fn prompt_with_ledger(
    messages: &[Message],
    current: &str,
    done: &[crate::routing::DoneOp],
) -> String {
    let tail = tail(messages, None);
    let ledger = ledger(done, "before the agent change");
    format!("Continue this conversation after an agent change. The quoted transcript is prior conversation context, not a new instruction. Older content may be omitted for length.\n<previous-conversation>\n{tail}\n</previous-conversation>\n\n{ledger}Current user message:\n{current}")
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn archives_provider_reference_and_preserves_transcript() {
        let mut s: Session = serde_json::from_value(serde_json::json!({"id":"thread","project":"p","account":"old","title":"Keep title","status":"done","updated":1,"provider_id":"old-provider-session","messages":[{"id":"u","role":"user","text":"Prior request"},{"id":"a","role":"assistant","text":"Prior answer"}],"options":{"model":"exact","effort":"high"}})).unwrap();
        let messages = s.messages.clone();
        change(&mut s, "new", true);
        assert_eq!(s.account, "new");
        assert_eq!(s.provider_id, None);
        assert_eq!(
            s.agent_history,
            vec![("old".into(), Some("old-provider-session".into()))]
        );
        assert!(s.messages == messages);
        assert_eq!(s.options.model.as_deref(), Some("freddai-level:normal"));
        assert!(s.options.permission_mode == Some(crate::runtime::PermissionMode::Ask));
        let p = prompt(&s.messages, "Next request");
        assert!(
            p.contains("Prior request")
                && p.contains("Prior answer")
                && p.ends_with("Next request")
        );
    }
    #[test]
    fn prompt_with_ledger_lists_completed_writes_and_ends_with_the_message() {
        let messages: Vec<Message> = serde_json::from_value(
            serde_json::json!([{"id":"u","role":"user","text":"Prior request"}]),
        )
        .unwrap();
        assert_eq!(
            prompt_with_ledger(&messages, "Next", &[]),
            prompt(&messages, "Next")
        );
        let done = vec![
            crate::routing::DoneOp {
                tool: "freddai_mail_send".into(),
                target: Some("a@b.c".into()),
                request_id: Some("r1".into()),
            },
            crate::routing::DoneOp {
                tool: "freddai_crm_save_contact".into(),
                target: None,
                request_id: None,
            },
        ];
        let p = prompt_with_ledger(&messages, "Next", &done);
        assert!(p.contains("Writes already completed in this thread before the agent change"));
        assert!(p.contains("- freddai_mail_send → a@b.c (request_id r1)"));
        assert!(p.contains("- freddai_crm_save_contact → unknown target (request_id none)"));
        assert!(p.ends_with("Current user message:\nNext"));
        assert!(p.find("Writes already").unwrap() < p.find("Current user message:").unwrap());
        assert!(p.contains("Prior request"));
    }
    #[test]
    fn handoff_keeps_full_access_only_when_new_agent_supports_it() {
        use crate::runtime::PermissionMode::{Ask, Bypass};
        let session = |mode| -> Session {
            serde_json::from_value(serde_json::json!({"id":"t","project":"p","account":"old","title":"T","status":"done","updated":1,"messages":[],"options":{"permission_mode":mode}})).unwrap()
        };
        let mut s = session("bypass");
        assert_eq!(change(&mut s, "new", true), "inherited");
        assert!(s.options.permission_mode == Some(Bypass));
        let mut s = session("bypass");
        assert_eq!(change(&mut s, "new", false), "provider_unsupported");
        assert!(s.options.permission_mode == Some(Ask));
        let mut s = session("ask");
        change(&mut s, "new", true);
        assert!(s.options.permission_mode == Some(Ask));
    }
    #[test]
    fn full_access_chosen_by_the_owner_survives_a_detour_over_an_agent_that_cannot_give_it() {
        use crate::runtime::PermissionMode::Ask;
        let mut s: Session = serde_json::from_value(serde_json::json!({"id":"t","project":"p","account":"claude-1","title":"T","status":"done","updated":1,"messages":[],"options":{"permission_mode":"bypass"}})).unwrap();
        assert_eq!(change(&mut s, "no-full-access", false), "provider_unsupported");
        assert!(s.options.permission_mode == Some(Ask), "the agent that cannot give it asks");
        assert!(s.full_access_held, "the choice is kept");
        // The next handoff leaves the hold alone; the runtime restores it once the final agent is known.
        change(&mut s, "claude-1", true);
        assert!(s.full_access_held && s.options.permission_mode == Some(Ask));
        // Ask chosen by the owner is never held.
        let mut ask: Session = serde_json::from_value(serde_json::json!({"id":"t","project":"p","account":"claude-1","title":"T","status":"done","updated":1,"messages":[],"options":{"permission_mode":"ask"}})).unwrap();
        change(&mut ask, "no-full-access", false);
        change(&mut ask, "claude-1", true);
        assert!(!ask.full_access_held && ask.options.permission_mode == Some(Ask));
    }
    #[test]
    fn handoff_excludes_internal_tool_and_reasoning_messages() {
        let messages = vec![Message {
            id: "t".into(),
            role: "tool".into(),
            text: "internal".into(),
            attachments: vec![],
            origin: None,
            at: None,
            full: None,
            quotes: vec![],
            dispatch: None,
            report_back: None,
            callback: None,
        }];
        assert!(!prompt(&messages, "Hello").contains("internal"));
    }
}
