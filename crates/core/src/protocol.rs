use crate::runtime::PermissionMode;
use serde_json::{json, Value};

pub(crate) const CONVERSATIONAL_IDENTITY: &str = "When referring to yourself by name in conversation, use the exact name Freddy, in written replies and in spoken call replies. Pronounce Freddy like the given name (FRED-ee). First-person pronouns are fine. Freddai is the app; use existing names for products, projects, roles, and quoted text.";

/// Whose system instructions a turn gets. Only Master Chief is a plain chat; every other thread ends its work with a status card.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum ChatRole {
    Thread,
    /// A project manager or a restricted thread: no file tools, so no file guidance.
    Locked,
    MasterChief,
}
impl ChatRole {
    pub(crate) fn of(project: &crate::runtime::Project) -> Self {
        if project.is_commander() {
            Self::MasterChief
        } else if project.is_manager() {
            Self::Locked
        } else {
            Self::Thread
        }
    }
    /// How this chat reports: the status card, or (Master Chief) plain sentences.
    pub(crate) fn reply_format(self) -> &'static str {
        match self {
            Self::MasterChief => crate::commander::PLAIN_CHAT_INSTRUCTION,
            Self::Locked | Self::Thread => crate::commander::STATUS_CARD_INSTRUCTION,
        }
    }
}

pub(crate) fn conversation_instructions(role: ChatRole) -> String {
    let format = role.reply_format();
    if role == ChatRole::Thread {
        format!("{CONVERSATIONAL_IDENTITY}\n\n{WORKER_FILE_GUIDANCE}\n\n{format}")
    } else {
        format!("{CONVERSATIONAL_IDENTITY}\n\n{format}")
    }
}

/// System-level guidance appended for worker (non-commander) threads on Claude and Codex.
pub const WORKER_FILE_GUIDANCE: &str = "When you create or locate a file for the user (images, videos, audio, PDFs, documents), reference it in your reply with Markdown using its absolute path, e.g. `![Hero image](/Users/name/Desktop/hero.png)` or `[Clip](/Users/name/Movies/clip.mov)`. Freddai renders such references inline (with a lightbox/player) on the user's Mac and phone; bare paths or URLs are not rendered. For hosted images use the same Markdown image syntax with the https URL. For a local web preview, do not leave a server running in your own shell (it is stopped when your turn ends); call freddai_share_preview with the start command (bind 127.0.0.1; use `{port}` in it and omit port for the project's stable port), the absolute cwd and the path, and link the returned URL only when the tool returned verified. If it returns an error, fix it or tell the user it failed; never hand over an unverified localhost link. Stop previews you no longer need with freddai_stop_preview.";
/// Chief instructions plus the standing-instructions section, as sent to Codex `developerInstructions` and Claude
/// `--append-system-prompt`. Non-chief threads pass `None` and get exactly `conversation_instructions(ChatRole::Thread)`.
pub(crate) fn instructions_with_standing(role: ChatRole, standing: Option<&str>) -> String {
    match standing {
        Some(s) if !s.is_empty() => format!("{}\n\n{s}", conversation_instructions(role)),
        _ => conversation_instructions(role),
    }
}
/// Sets `developerInstructions` on a built `thread/start` or `thread/resume` request (both accept it).
pub(crate) fn apply_developer_instructions(request: &mut Value, role: ChatRole, standing: Option<&str>) {
    request["params"]["developerInstructions"] = json!(instructions_with_standing(role, standing));
}
pub fn codex_start(cwd: &str, resume: Option<&str>, mode: PermissionMode) -> Value {
    let mut params = json!({"cwd":cwd,"approvalPolicy":"on-request","sandbox":"workspace-write"});
    if mode == PermissionMode::Bypass {
        params["approvalPolicy"] = json!("never");
        params["sandbox"] = json!("danger-full-access");
    }
    let method = if let Some(id) = resume {
        params["threadId"] = json!(id);
        "thread/resume"
    } else {
        "thread/start"
    };
    json!({"id":2,"method":method,"params":params})
}
pub fn user_message(provider: &str, text: &str, session: &str) -> Value {
    if provider == "codex" {
        json!({"id":3,"method":"turn/start","params":{"threadId":session,"input":[{"type":"text","text":text}]}})
    } else {
        json!({"type":"user","session_id":session,"message":{"role":"user","content":text},"parent_tool_use_id":null})
    }
}
// Unknown requests fail closed. Only explicit, one-request decisions are supported.
pub fn approval_response(
    provider: &str,
    frame: &Value,
    allow: bool,
    answers: &Value,
) -> Result<Value, String> {
    let capabilities = crate::provider_capabilities::resolve(provider)?;
    if capabilities.protocol == crate::provider_capabilities::Protocol::Acp {
        return crate::acp::approval(frame, allow);
    }
    if capabilities.protocol == crate::provider_capabilities::Protocol::CodexAppServer {
        let method = frame["method"].as_str().unwrap_or("");
        let result = match method {
            "item/commandExecution/requestApproval" | "item/fileChange/requestApproval" => {
                json!({"decision":if allow {"accept"} else {"decline"}})
            }
            "mcpServer/elicitation/request" => {
                if allow {
                    json!({"action":"accept","content":answers})
                } else {
                    json!({"action":"decline"})
                }
            }
            "item/tool/requestUserInput" => json!({"answers":answers}),
            _ => return Err(format!("Unsupported Codex request: {method}")),
        };
        Ok(json!({"id":frame["id"],"result":result}))
    } else {
        if frame["request"]["subtype"] != "can_use_tool" {
            return Err("Unsupported Claude request".into());
        }
        let mut input = frame["request"]["input"].clone();
        if frame["request"]["tool_name"] == "AskUserQuestion" {
            input["answers"] = answers.clone();
        }
        let decision = if allow {
            json!({"behavior":"allow","updatedInput":input})
        } else {
            json!({"behavior":"deny","message":"User declined this request."})
        };
        Ok(
            json!({"type":"control_response","response":{"subtype":"success","request_id":frame["request_id"],"response":decision}}),
        )
    }
}
/// Full access (Bypass) auto-accepts Codex tool/command/file approvals that Codex still raises
/// despite approvalPolicy "never". Returns a label for logging. Genuine form elicitations
/// (a server asking the user for data) are never auto-answered.
pub fn bypass_auto_approve_tool(
    mode: PermissionMode,
    commander_or_restricted: bool,
    frame: &Value,
) -> Option<String> {
    if mode != PermissionMode::Bypass || commander_or_restricted {
        return None;
    }
    let params = &frame["params"];
    match frame["method"].as_str()? {
        "mcpServer/elicitation/request" => {
            if params["_meta"]["codex_approval_kind"] != "mcp_tool_call" {
                return None;
            }
            let server = params["serverName"].as_str().unwrap_or("mcp");
            let tool = params["_meta"]["tool_name"]
                .as_str()
                .or_else(|| params["_meta"]["tool"].as_str())
                .unwrap_or("tool");
            Some(format!("{server}/{tool}"))
        }
        m @ ("item/commandExecution/requestApproval" | "item/fileChange/requestApproval") => {
            Some(m.to_string())
        }
        _ => None,
    }
}
/// Provider-agnostic Full access guarantee, evaluated against the thread's CURRENT mode when a
/// request arrives. Returns a log label when the host must answer "allow" itself instead of
/// surfacing a card. Genuine questions/plan reviews (`AskUserQuestion`, `ExitPlanMode`, Codex
/// user-input forms) are decisions for the user and are never auto-answered.
pub fn bypass_auto_approve(
    provider: &str,
    mode: PermissionMode,
    commander_or_restricted: bool,
    frame: &Value,
) -> Option<String> {
    if mode != PermissionMode::Bypass || commander_or_restricted {
        return None;
    }
    match crate::provider_capabilities::resolve(provider)
        .ok()?
        .protocol
    {
        crate::provider_capabilities::Protocol::CodexAppServer => {
            bypass_auto_approve_tool(mode, commander_or_restricted, frame)
        }
        crate::provider_capabilities::Protocol::Acp => {
            (frame["method"] == "session/request_permission").then(|| "acp/permission".to_string())
        }
        _ => {
            if frame["type"] != "control_request" || frame["request"]["subtype"] != "can_use_tool" {
                return None;
            }
            let tool = frame["request"]["tool_name"].as_str().unwrap_or("tool");
            (!matches!(tool, "AskUserQuestion" | "ExitPlanMode")).then(|| tool.to_string())
        }
    }
}
/// Only Codex's tool-approval elicitation can grant access to a server. Ordinary
/// elicitations ask for input and must be answered individually.
pub fn codex_mcp_approval_server(frame: &Value) -> Option<&str> {
    let params = &frame["params"];
    if frame["method"] != "mcpServer/elicitation/request"
        || params["_meta"]["codex_approval_kind"] != "mcp_tool_call"
    {
        return None;
    }
    params["serverName"]
        .as_str()
        .filter(|server| !server.trim().is_empty())
}

pub fn codex_mcp_session_scope(frame: &Value) -> bool {
    let persist = &frame["params"]["_meta"]["persist"];
    persist == "session"
        || persist
            .as_array()
            .is_some_and(|modes| modes.iter().any(|mode| mode == "session"))
}

/// Stable key for "this kind of request" in a per-thread session allowlist. `None` means the
/// request is a decision only the user can make (questions, plan reviews, forms) and can never be
/// pre-approved. Shell commands are one kind per thread; Claude tools are keyed by tool name.
pub fn approval_kind(provider: &str, frame: &Value) -> Option<String> {
    match crate::provider_capabilities::resolve(provider)
        .ok()?
        .protocol
    {
        crate::provider_capabilities::Protocol::CodexAppServer => match frame["method"].as_str()? {
            "item/commandExecution/requestApproval" => Some("codex:command".into()),
            "item/fileChange/requestApproval" => Some("codex:file_change".into()),
            "mcpServer/elicitation/request" => codex_mcp_approval_server(frame)
                .filter(|_| codex_mcp_session_scope(frame))
                .map(|server| format!("codex:mcp:{server}")),
            _ => None,
        },
        crate::provider_capabilities::Protocol::Acp => {
            (frame["method"] == "session/request_permission").then(|| "acp:permission".to_string())
        }
        _ => {
            if frame["type"] != "control_request" || frame["request"]["subtype"] != "can_use_tool" {
                return None;
            }
            let tool = frame["request"]["tool_name"].as_str().unwrap_or("tool");
            (!matches!(tool, "AskUserQuestion" | "ExitPlanMode"))
                .then(|| format!("claude:tool:{tool}"))
        }
    }
}
/// Freddai's own MCP tools a scheduled Ask run may use without a card: read-only lookups and board saves. Anything
/// that sends, starts work, changes schedules, runs a board action or touches mail/CRM/vault/browser stays gated.
pub const SCHEDULE_SCOPE_MCP_TOOLS: &[&str] = &[
    "freddai_context",
    "freddai_list_projects",
    "freddai_list_threads",
    "freddai_read_thread",
    "freddai_search_history",
    "freddai_list_schedules",
    "freddai_list_agents",
    "freddai_list_boards",
    "freddai_get_board",
    "freddai_create_board",
    "freddai_update_board",
    "freddai_board_data",
    "freddai_list_previews",
    "freddai_procedure_search",
];
/// Lexically normalise an absolute path (no filesystem access). `None` for a relative path or one whose `..` escapes the root.
fn lexical_absolute(path: &str) -> Option<std::path::PathBuf> {
    use std::path::{Component, Path, PathBuf};
    let path = Path::new(path);
    if !path.is_absolute() {
        return None;
    }
    let mut out = PathBuf::new();
    for part in path.components() {
        match part {
            Component::Prefix(_) | Component::RootDir => out.push(part.as_os_str()),
            Component::CurDir => {}
            Component::ParentDir => {
                if !out.pop() || out.as_os_str().is_empty() {
                    return None;
                }
            }
            Component::Normal(name) => out.push(name),
        }
    }
    Some(out)
}
/// Whether a Claude `can_use_tool` request is inside a scheduled Ask run's scope and needs no approval:
/// an allowlisted Freddai MCP tool, or a file edit strictly inside the run's working directory (never `.git`).
/// Pure: `cwd` is the folder the CLI was launched in; an empty or relative `cwd` allows nothing.
pub fn schedule_scope_allows(tool_name: &str, input: &Value, cwd: &str) -> bool {
    if let Some(name) = tool_name.strip_prefix("mcp__freddai__") {
        if !SCHEDULE_SCOPE_MCP_TOOLS.contains(&name) {
            return false;
        }
        // Board saves that create or change a refresh (a cron or run instructions) start agent runs: owner-only.
        if matches!(name, "freddai_create_board" | "freddai_update_board")
            && ["refresh_cron", "refresh_instructions", "refresh_project", "refresh_timezone"]
                .iter()
                .any(|k| !input[*k].is_null())
        {
            return false;
        }
        return true;
    }
    let field = match tool_name {
        "Write" | "Edit" | "MultiEdit" => "file_path",
        "NotebookEdit" => "notebook_path",
        _ => return false,
    };
    let Some(root) = lexical_absolute(cwd.trim()).filter(|r| r.components().count() > 1) else {
        return false;
    };
    let Some(target) = input[field].as_str().and_then(lexical_absolute) else {
        return false;
    };
    target != root
        && target.starts_with(&root)
        && !target
            .components()
            .any(|c| c.as_os_str() == std::ffi::OsStr::new(".git"))
}
/// Send the provider's native session-scoped approval. Freddai also remembers supported
/// approvals for subsequent matching requests, including different tools on the same Codex MCP server.
pub fn approval_response_session(provider: &str, frame: &Value) -> Result<Value, String> {
    let capabilities = crate::provider_capabilities::resolve(provider)?;
    if approval_kind(provider, frame).is_none() {
        return Err("The provider does not offer session approval for this request.".into());
    }
    let mut reply = approval_response(provider, frame, true, &json!({}))?;
    match capabilities.protocol {
        crate::provider_capabilities::Protocol::CodexAppServer => {
            if matches!(
                frame["method"].as_str(),
                Some("item/commandExecution/requestApproval" | "item/fileChange/requestApproval")
            ) {
                reply["result"]["decision"] = json!("acceptForSession");
            } else if frame["method"] == "mcpServer/elicitation/request" {
                reply["result"]["content"] = Value::Null;
                reply["result"]["_meta"] = json!({"persist":"session"});
            }
        }
        crate::provider_capabilities::Protocol::Acp => {
            let option = frame["params"]["options"]
                .as_array()
                .and_then(|opts| opts.iter().find(|o| o["kind"] == "allow_always"))
                .and_then(|o| o["optionId"].as_str());
            if let Some(id) = option {
                reply["result"]["outcome"] = json!({"outcome":"selected","optionId":id});
            }
        }
        _ => {
            if let Some(tool) = frame["request"]["tool_name"].as_str() {
                reply["response"]["response"]["updatedPermissions"] = json!([
                    {"type":"addRules","rules":[{"toolName":tool}],"behavior":"allow","destination":"session"}
                ]);
            }
        }
    }
    Ok(reply)
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn live_bypass_auto_approves_claude_tools_but_not_questions() {
        let bash = json!({"type":"control_request","request_id":"r","request":{"subtype":"can_use_tool","tool_name":"Bash","input":{}}});
        assert_eq!(
            bypass_auto_approve("claude", PermissionMode::Bypass, false, &bash).as_deref(),
            Some("Bash")
        );
        assert!(bypass_auto_approve("claude", PermissionMode::Ask, false, &bash).is_none());
        assert!(bypass_auto_approve("claude", PermissionMode::Bypass, true, &bash).is_none());
        for q in ["AskUserQuestion", "ExitPlanMode"] {
            let f = json!({"type":"control_request","request_id":"r","request":{"subtype":"can_use_tool","tool_name":q,"input":{}}});
            assert!(
                bypass_auto_approve("claude", PermissionMode::Bypass, false, &f).is_none(),
                "{q}"
            );
        }
    }
    #[test]
    fn live_bypass_auto_approves_codex_commands_but_not_user_input() {
        let cmd = json!({"id":9,"method":"item/commandExecution/requestApproval","params":{"command":"ls"}});
        assert!(bypass_auto_approve("codex", PermissionMode::Bypass, false, &cmd).is_some());
        assert!(bypass_auto_approve("codex", PermissionMode::Ask, false, &cmd).is_none());
        let input = json!({"id":10,"method":"item/tool/requestUserInput","params":{}});
        assert!(bypass_auto_approve("codex", PermissionMode::Bypass, false, &input).is_none());
    }
    fn mcp_frame(kind: Option<&str>) -> Value {
        let mut meta = json!({"tool_name":"computer_windows"});
        if let Some(k) = kind {
            meta["codex_approval_kind"] = json!(k);
        }
        json!({"id":7,"method":"mcpServer/elicitation/request","params":{"serverName":"freddai_computer","_meta":meta}})
    }
    #[test]
    fn bypass_auto_accepts_mcp_tool_call() {
        let l = bypass_auto_approve_tool(
            PermissionMode::Bypass,
            false,
            &mcp_frame(Some("mcp_tool_call")),
        );
        assert_eq!(l.as_deref(), Some("freddai_computer/computer_windows"));
    }
    #[test]
    fn ask_mode_never_auto_accepts() {
        assert!(bypass_auto_approve_tool(
            PermissionMode::Ask,
            false,
            &mcp_frame(Some("mcp_tool_call"))
        )
        .is_none());
    }
    #[test]
    fn bypass_commander_or_restricted_not_auto_accepted() {
        assert!(bypass_auto_approve_tool(
            PermissionMode::Bypass,
            true,
            &mcp_frame(Some("mcp_tool_call"))
        )
        .is_none());
    }
    #[test]
    fn bypass_form_elicitation_not_auto_accepted() {
        assert!(
            bypass_auto_approve_tool(PermissionMode::Bypass, false, &mcp_frame(None)).is_none()
        );
    }
    #[test]
    fn bypass_auto_accepts_command_and_file_approvals() {
        for m in [
            "item/commandExecution/requestApproval",
            "item/fileChange/requestApproval",
        ] {
            let f = json!({"id":1,"method":m,"params":{}});
            assert!(bypass_auto_approve_tool(PermissionMode::Bypass, false, &f).is_some());
        }
    }
    #[test]
    fn developer_instructions_carry_standing_section_on_start_and_resume_for_chiefs_only() {
        let standing = "## The owner's standing instructions (highest priority)\nPREF-MARK";
        for resume in [None, Some("existing")] {
            let mut chief = codex_start("/project", resume, PermissionMode::Ask);
            apply_developer_instructions(&mut chief, ChatRole::MasterChief, Some(standing));
            let text = chief["params"]["developerInstructions"].as_str().unwrap();
            assert!(text.starts_with(CONVERSATIONAL_IDENTITY) && text.ends_with("PREF-MARK"), "{resume:?}");
            assert_eq!(chief["method"], if resume.is_some() { "thread/resume" } else { "thread/start" });
            let mut worker = codex_start("/project", resume, PermissionMode::Ask);
            apply_developer_instructions(&mut worker, ChatRole::Thread, None);
            assert_eq!(worker["params"]["developerInstructions"], json!(conversation_instructions(ChatRole::Thread)));
        }
    }
    #[test]
    fn status_card_rules_reach_every_thread_once_and_master_chief_never() {
        let card = crate::commander::STATUS_CARD_INSTRUCTION;
        let plain = crate::commander::PLAIN_CHAT_INSTRUCTION;
        for (role, cards) in [(ChatRole::Thread, 1), (ChatRole::Locked, 1), (ChatRole::MasterChief, 0)] {
            let acp = crate::acp::conversation_prompt("s", vec![], role);
            let mut codex = codex_start("/project", Some("t"), PermissionMode::Ask);
            apply_developer_instructions(&mut codex, role, Some("PREF"));
            for text in [
                conversation_instructions(role),
                instructions_with_standing(role, Some("PREF")),
                codex["params"]["developerInstructions"].as_str().unwrap().to_owned(),
                acp["prompt"][0]["text"].as_str().unwrap().to_owned(),
            ] {
                assert_eq!(text.matches(card).count(), cards, "{role:?}");
                assert_eq!(text.matches(plain).count(), 1 - cards, "{role:?}");
            }
        }
        assert!(plain.contains("Never end your own replies with a status card"));
        // A user-started thread: Codex developerInstructions and the Claude flag value each carry it once.
        let mut worker = codex_start("/project", None, PermissionMode::Ask);
        apply_developer_instructions(&mut worker, ChatRole::Thread, None);
        assert_eq!(worker["params"]["developerInstructions"].as_str().unwrap().matches(card).count(), 1);
        assert_eq!(instructions_with_standing(ChatRole::Thread, Some("PREF")).matches(card).count(), 1);
    }
    #[test]
    fn resume_stays_on_exact_session() {
        let v = codex_start("/project", Some("thread-a"), PermissionMode::Ask);
        assert_eq!(v["method"], "thread/resume");
        assert_eq!(v["params"]["threadId"], "thread-a");
        assert_eq!(v["params"]["sandbox"], "workspace-write");
    }
    #[test]
    fn bypass_applies_on_start_and_exact_resume() {
        for resume in [None, Some("existing")] {
            let v = codex_start("/project", resume, PermissionMode::Bypass);
            assert_eq!(v["params"]["approvalPolicy"], "never");
            assert_eq!(v["params"]["sandbox"], "danger-full-access");
            if resume.is_some() {
                assert_eq!(v["params"]["threadId"], "existing");
            }
        }
    }
    #[test]
    fn permission_modes_are_explicit_and_legacy_options_stay_unchanged() {
        use crate::runtime::LaunchOptions;
        let legacy: LaunchOptions = serde_json::from_value(json!({})).unwrap();
        assert_eq!(legacy.permission_mode, None);
        assert_eq!(
            legacy.permission_mode.unwrap_or_default().claude_mode(),
            "default"
        );
        let bypass: LaunchOptions =
            serde_json::from_value(json!({"permission_mode":"bypass"})).unwrap();
        assert_eq!(
            bypass.permission_mode.unwrap().claude_mode(),
            "bypassPermissions"
        );
        assert!(
            serde_json::from_value::<LaunchOptions>(json!({"permission_mode":"anything"})).is_err()
        );
    }
    #[test]
    fn unknown_approval_is_not_allowed() {
        assert!(approval_response(
            "codex",
            &json!({"id":4,"method":"newPermission"}),
            true,
            &json!({})
        )
        .is_err());
    }
    #[test]
    fn unknown_provider_cannot_accept_a_claude_shaped_approval() {
        let frame = json!({"request_id":"r","request":{"subtype":"can_use_tool","input":{}}});
        assert!(approval_response("unknown", &frame, true, &json!({}))
            .unwrap_err()
            .contains("Unsupported agent"));
    }
    #[test]
    fn every_acp_adapter_uses_only_the_offered_one_time_approval() {
        for provider in crate::provider_capabilities::PROVIDERS
            .iter()
            .filter(|p| crate::provider_capabilities::is_acp(p))
        {
            let frame = json!({"id":7,"method":"session/request_permission","params":{"options":[{"kind":"allow_once","optionId":"one"},{"kind":"allow_always","optionId":"all"}]}});
            let reply = approval_response(provider, &frame, true, &json!({})).unwrap();
            assert_eq!(reply["result"]["outcome"]["optionId"], "one");
        }
    }
    #[test]
    fn denial_is_scoped_to_request() {
        let r = approval_response(
            "codex",
            &json!({"id":42,"method":"item/fileChange/requestApproval"}),
            false,
            &json!({}),
        )
        .unwrap();
        assert_eq!(r, json!({"id":42,"result":{"decision":"decline"}}));
    }
    #[test]
    fn mcp_elicitation_reaches_pending_and_returns_scoped_decisions() {
        let frame = json!({"id":"mcp-42","method":"mcpServer/elicitation/request",
            "params":{"serverName":"Freddai","mode":"form","message":"Approve task?",
                "requestedSchema":{"type":"object","properties":{}}}});
        let denied = approval_response("codex", &frame, false, &json!({})).unwrap();
        assert_eq!(denied, json!({"id":"mcp-42","result":{"action":"decline"}}));
        let accepted = approval_response("codex", &frame, true, &json!({"approved":true})).unwrap();
        assert_eq!(
            accepted,
            json!({"id":"mcp-42","result":{"action":"accept","content":{"approved":true}}})
        );
    }
    #[test]
    fn claude_preserves_tool_input() {
        let r=approval_response("claude",&json!({"request_id":"r","request":{"subtype":"can_use_tool","input":{"file_path":"/x"}}}),true,&json!({})).unwrap();
        assert_eq!(r["response"]["response"]["updatedInput"]["file_path"], "/x");
    }
    #[test]
    fn session_scope_uses_native_provider_decisions() {
        let cmd = json!({"id":7,"method":"item/commandExecution/requestApproval","params":{"command":"ls"}});
        assert_eq!(
            approval_response_session("codex", &cmd).unwrap(),
            json!({"id":7,"result":{"decision":"acceptForSession"}})
        );
        let claude = json!({"type":"control_request","request_id":"r","request":{"subtype":"can_use_tool","tool_name":"Bash","input":{"command":"ls"}}});
        let r = approval_response_session("claude", &claude).unwrap();
        assert_eq!(r["response"]["response"]["behavior"], "allow");
        assert_eq!(r["response"]["response"]["updatedInput"]["command"], "ls");
        let perm = &r["response"]["response"]["updatedPermissions"][0];
        assert_eq!(
            (
                perm["type"].as_str(),
                perm["destination"].as_str(),
                perm["behavior"].as_str()
            ),
            (Some("addRules"), Some("session"), Some("allow"))
        );
        assert_eq!(perm["rules"][0]["toolName"], "Bash");
    }
    #[test]
    fn mcp_session_scope_requires_codex_to_offer_it() {
        let mut frame = mcp_frame(Some("mcp_tool_call"));
        for disabled in [Value::Null, json!("always"), json!(["always"])] {
            frame["params"]["_meta"]["persist"] = disabled;
            assert!(approval_kind("codex", &frame).is_none());
            assert!(approval_response_session("codex", &frame).is_err());
            assert!(approval_response("codex", &frame, true, &json!({})).is_ok());
        }
        for enabled in [json!("session"), json!(["session", "always"])] {
            frame["params"]["_meta"]["persist"] = enabled;
            assert_eq!(
                approval_kind("codex", &frame).as_deref(),
                Some("codex:mcp:freddai_computer")
            );
            assert_eq!(
                approval_response_session("codex", &frame).unwrap()["result"],
                json!({"action":"accept","content":null,"_meta":{"persist":"session"}})
            );
        }
    }
    #[test]
    fn schedule_scope_allows_only_listed_tools_and_edits_inside_the_project() {
        let none = json!({});
        for name in SCHEDULE_SCOPE_MCP_TOOLS {
            assert!(schedule_scope_allows(&format!("mcp__freddai__{name}"), &none, ""), "{name}");
        }
        for tool in [
            "mcp__freddai__freddai_mail_send",
            "mcp__freddai__freddai_start_task",
            "mcp__freddai__freddai_save_schedule",
            "mcp__freddai__freddai_schedule_action",
            "mcp__freddai__freddai_board_action",
            "mcp__other__freddai_context",
            "Bash",
        ] {
            assert!(!schedule_scope_allows(tool, &json!({"command":"ls"}), "/p"), "{tool}");
        }
        // A board saved with a refresh cron or run instructions starts agent runs.
        assert!(!schedule_scope_allows(
            "mcp__freddai__freddai_create_board",
            &json!({"refresh_cron":"0 * * * *"}),
            ""
        ));
        assert!(schedule_scope_allows(
            "mcp__freddai__freddai_update_board",
            &json!({"html":"<p>x</p>","refresh_cron":null}),
            ""
        ));
        let cwd = "/Users/x/proj";
        let edit = |tool: &str, path: &str, cwd: &str| {
            let field = if tool == "NotebookEdit" { "notebook_path" } else { "file_path" };
            schedule_scope_allows(tool, &json!({field:path}), cwd)
        };
        for tool in ["Write", "Edit", "MultiEdit", "NotebookEdit"] {
            assert!(edit(tool, "/Users/x/proj/a/b.md", cwd), "{tool}");
        }
        assert!(edit("Write", "/Users/x/proj/./a/../b.md", cwd));
        assert!(edit("Write", "/Users/x/proj/a.md", "/Users/x/proj/"));
        assert!(!edit("Write", "/etc/x", cwd));
        assert!(!edit("Write", "/Users/x/proj/../x", cwd));
        assert!(!edit("Write", "/Users/x/proj/a/../../x", cwd));
        assert!(!edit("Write", "/Users/x/proj-other/a", cwd));
        assert!(!edit("Write", "/Users/x/proj", cwd));
        assert!(!edit("Write", "/Users/x/proj/.git/config", cwd));
        assert!(!edit("Edit", "/Users/x/proj/sub/.git/hooks/pre-commit", cwd));
        assert!(!edit("Write", "a/b.md", cwd));
        assert!(!edit("Write", "/Users/x/proj/a.md", ""));
        assert!(!edit("Write", "/Users/x/proj/a.md", "   "));
        assert!(!edit("Write", "/a.md", "/"));
        assert!(!schedule_scope_allows("Write", &json!({}), cwd));
        assert!(!schedule_scope_allows("Read", &json!({"file_path":"/Users/x/proj/a"}), cwd));
    }
    #[test]
    fn approval_kind_groups_requests_and_excludes_questions() {
        let a = json!({"id":1,"method":"item/commandExecution/requestApproval","params":{"command":"a"}});
        let b = json!({"id":2,"method":"item/commandExecution/requestApproval","params":{"command":"b"}});
        assert_eq!(approval_kind("codex", &a), approval_kind("codex", &b));
        assert_ne!(
            approval_kind("codex", &a),
            approval_kind(
                "codex",
                &json!({"id":3,"method":"item/fileChange/requestApproval"})
            )
        );
        assert!(approval_kind(
            "codex",
            &json!({"id":4,"method":"item/tool/requestUserInput"})
        )
        .is_none());
        let ask = json!({"type":"control_request","request_id":"r","request":{"subtype":"can_use_tool","tool_name":"AskUserQuestion","input":{}}});
        assert!(approval_kind("claude", &ask).is_none());
    }
}
