use crate::runtime::PermissionMode;
use serde_json::{json, Value};

pub(crate) const CONVERSATIONAL_IDENTITY: &str = "When referring to yourself by name in conversation, use the exact name Freddy, in written replies and in spoken call replies. Pronounce Freddy like the given name (FRED-ee). First-person pronouns are fine. Freddai is the app; use existing names for products, projects, roles, and quoted text.";

pub(crate) fn conversation_instructions(commander: bool) -> String {
    if commander {
        CONVERSATIONAL_IDENTITY.into()
    } else {
        format!("{CONVERSATIONAL_IDENTITY}\n\n{WORKER_FILE_GUIDANCE}")
    }
}

/// System-level guidance appended for worker (non-commander) threads on Claude and Codex.
pub const WORKER_FILE_GUIDANCE: &str = "When you create or locate a file for the user (images, videos, audio, PDFs, documents), reference it in your reply with Markdown using its absolute path, e.g. `![Hero image](/Users/name/Desktop/hero.png)` or `[Clip](/Users/name/Movies/clip.mov)`. Freddai renders such references inline (with a lightbox/player) on the user's Mac and phone; bare paths or URLs are not rendered. For hosted images use the same Markdown image syntax with the https URL. Before handing off a localhost preview for a server you started, call freddai_share_preview with its port, path, exact restart command and absolute working directory. Then link the returned URL so the user can reopen it after the turn ends.";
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
