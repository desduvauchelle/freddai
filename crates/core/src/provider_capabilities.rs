//! Capabilities of Freddai's adapters, not promises about every version of a provider CLI.
//! ACP features that vary by installed version are negotiated from initialize/session replies.
//! Account IDs and provider session IDs deliberately do not belong in this registry.
use serde::Serialize;
use serde_json::Value;

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum Protocol {
    CodexAppServer,
    ClaudeStream,
    Acp,
}
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum Steering {
    NativeTurn,
    InterruptThenPrompt,
    /// The Claude Code CLI binary: the message is written to stdin without an interrupt and is delivered at the
    /// next tool boundary of the running turn (or starts a turn at once when idle). Running sub-agents survive.
    QueueIntoTurn,
}
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum Resume {
    ExactSession,
    Negotiated,
}
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum Authentication {
    ProviderManaged,
    CachedSession,
    CachedToken,
    PersonalOauth,
}
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum ModelSelection {
    Native,
    LaunchArgument,
    SessionConfig,
}
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum CommanderRestriction {
    ReadOnlySandbox,
    DeniedTools,
    InstructionsOnly,
}

#[derive(Clone, Copy, Debug, Serialize)]
pub struct ProviderCapabilities {
    pub provider: &'static str,
    pub executable: &'static str,
    pub protocol: Protocol,
    pub resume: Resume,
    pub steering: Steering,
    pub authentication: Authentication,
    pub model_selection: ModelSelection,
    pub commander_restriction: CommanderRestriction,
    /// Tracking by Freddai, not whether the underlying agent can delegate.
    pub tracks_background_children: bool,
    /// Cancellation is supervised process termination; steering has its own protocol handshake.
    pub cancel_process: bool,
    pub one_time_approvals: bool,
    pub bypass_permissions: bool,
    pub fast_mode: bool,
    pub reasoning_efforts: &'static [&'static str],
    #[serde(skip)]
    pub launch_arguments: &'static [&'static str],
}

pub const PROVIDERS: &[&str] = &[
    "codex",
    "claude",
    "gemini",
    "antigravity",
    "grok",
    "opencode",
    "cursor",
    "copilot",
    "ollama",
    "openrouter",
];

/// Local or experimental providers (a small on-device model) may only run when the user explicitly picked them:
/// an `account` argument, the task's own Task routing entry, or the project's fixed account. Never as a default
/// (last selected, first enabled, caller's agent). Add future local/experimental providers here.
pub fn is_local_provider(provider: &str) -> bool {
    matches!(provider, "ollama")
}

pub fn resolve(provider: &str) -> Result<ProviderCapabilities, String> {
    let (provider, executable, launch_arguments): (
        &'static str,
        &'static str,
        &'static [&'static str],
    ) = match provider {
        "codex" => ("codex", "codex", &["app-server", "--stdio"]),
        "ollama" => ("ollama", "claude", &[]),
        "openrouter" => ("openrouter", "claude", &[]), // Claude Code against OpenRouter's gateway.
        "claude" => ("claude", "claude", &[]), // Dynamic stream flags remain in runtime::claude_args.
        "gemini" => ("gemini", "gemini", &["--acp"]),
        "antigravity" => ("antigravity", "agy", &["acp"]),
        "grok" => ("grok", "grok", &["agent", "--no-leader"]), // stdio follows optional --model.
        "opencode" => ("opencode", "opencode", &["acp"]),
        "cursor" => ("cursor", "agent", &["acp"]),
        "copilot" => ("copilot", "copilot", &["--acp", "--no-auto-update"]),
        _ => return Err(format!("Unsupported agent: {provider}")),
    };
    let mut c = ProviderCapabilities {
        provider,
        executable,
        protocol: Protocol::Acp,
        resume: Resume::Negotiated,
        steering: Steering::InterruptThenPrompt,
        authentication: Authentication::CachedSession,
        model_selection: ModelSelection::SessionConfig,
        commander_restriction: CommanderRestriction::InstructionsOnly,
        tracks_background_children: false,
        cancel_process: true,
        one_time_approvals: true,
        bypass_permissions: false,
        fast_mode: false,
        reasoning_efforts: &[],
        launch_arguments,
    };
    match provider {
        "codex" => {
            c.protocol = Protocol::CodexAppServer;
            c.resume = Resume::ExactSession;
            c.steering = Steering::NativeTurn;
            c.authentication = Authentication::ProviderManaged;
            c.model_selection = ModelSelection::Native;
            c.commander_restriction = CommanderRestriction::ReadOnlySandbox;
            c.bypass_permissions = true;
            c.fast_mode = true;
            c.reasoning_efforts = &[
                "none", "minimal", "low", "medium", "high", "xhigh", "max", "ultra",
            ];
        }
        "claude" | "ollama" | "openrouter" => {
            c.protocol = Protocol::ClaudeStream;
            c.steering = Steering::QueueIntoTurn;
            c.resume = Resume::ExactSession;
            c.authentication = Authentication::ProviderManaged;
            c.model_selection = ModelSelection::Native;
            c.commander_restriction = CommanderRestriction::DeniedTools;
            c.tracks_background_children = true;
            c.bypass_permissions = true;
            c.fast_mode = true;
            c.reasoning_efforts = &["low", "medium", "high", "xhigh", "max", "ultracode"];
        }
        "gemini" => {
            c.authentication = Authentication::PersonalOauth;
            c.model_selection = ModelSelection::LaunchArgument;
        }
        "grok" => {
            c.authentication = Authentication::CachedToken;
            c.model_selection = ModelSelection::LaunchArgument;
        }
        // agy's ACP modes (default / accept-edits / auto / plan) have no fully permissive one, so Full access is the
        // host answering `session/request_permission` with agy's `allow_once` option (runtime auto_allow).
        "antigravity" => {
            c.bypass_permissions = true;
        }
        _ => {}
    }
    if matches!(provider, "ollama" | "openrouter") {
        c.fast_mode = false;
        c.reasoning_efforts = &[];
    }
    Ok(c)
}

pub fn is_acp(provider: &str) -> bool {
    resolve(provider).is_ok_and(|c| c.protocol == Protocol::Acp)
}

impl ProviderCapabilities {
    /// No guessed auth method and no automatic browser login for cached-session adapters.
    pub fn acp_auth_method(&self) -> Result<&'static str, String> {
        match self.authentication {
            Authentication::CachedToken => Ok("cached_token"),
            Authentication::PersonalOauth => Ok("oauth-personal"),
            _ => Err(format!("{} uses cached CLI access; authentication must not be started by a background turn.", self.provider)),
        }
    }
    pub fn validate_controls(
        &self,
        bypass: bool,
        effort: Option<&str>,
        speed: Option<&str>,
    ) -> Result<(), String> {
        if bypass && !self.bypass_permissions {
            return Err("Bypass permissions is not supported by this provider.".into());
        }
        if effort.is_some_and(|e| !self.reasoning_efforts.contains(&e)) {
            return Err("Unsupported reasoning effort".into());
        }
        if speed
            .filter(|s| !s.is_empty())
            .is_some_and(|s| s != "fast" || !self.fast_mode)
        {
            return Err("Unsupported speed".into());
        }
        Ok(())
    }
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize)]
pub struct AcpCapabilities {
    pub load_session: bool,
    pub image_prompt: bool,
}
impl AcpCapabilities {
    pub fn negotiate(init: &Value) -> Result<Self, String> {
        if init["protocolVersion"] != 1 {
            return Err("This agent does not support ACP v1. Update its CLI.".into());
        }
        Ok(Self {
            load_session: init["agentCapabilities"]["loadSession"] == true,
            image_prompt: init["agentCapabilities"]["promptCapabilities"]["image"] == true,
        })
    }
    pub fn require_resume(&self) -> Result<(), String> {
        if self.load_session {
            Ok(())
        } else {
            Err("This CLI cannot resume ACP sessions. Fork the thread to continue in a new session.".into())
        }
    }
    pub fn validate_prompt(&self, blocks: &[Value]) -> Result<(), String> {
        if !self.image_prompt && blocks.iter().any(|b| b["type"] == "image") {
            Err("This agent version does not accept image attachments.".into())
        } else {
            Ok(())
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    #[test]
    fn unknown_provider_never_inherits_claude_or_acp_permissions() {
        assert!(resolve("unknown").is_err());
        assert!(!is_acp("unknown"));
    }
    #[test]
    fn controls_follow_each_adapters_actual_support() {
        for provider in PROVIDERS {
            let c = resolve(provider).unwrap();
            assert!(c.validate_controls(false, None, None).is_ok());
            assert!(c.validate_controls(false, None, Some("")).is_ok());
            let native = matches!(*provider, "codex" | "claude");
            assert_eq!(
                c.validate_controls(true, Some("high"), Some("fast"))
                    .is_ok(),
                native
            );
            assert!(c.validate_controls(false, Some("invented"), None).is_err());
            assert!(c.validate_controls(false, None, Some("invented")).is_err());
            assert_eq!(
                c.tracks_background_children,
                matches!(*provider, "claude" | "ollama" | "openrouter")
            );
            assert_eq!(c.steering == Steering::NativeTurn, *provider == "codex");
            assert_eq!(
                c.steering == Steering::QueueIntoTurn,
                matches!(*provider, "claude" | "ollama" | "openrouter")
            );
            assert_eq!(
                c.steering == Steering::InterruptThenPrompt,
                !matches!(*provider, "codex" | "claude" | "ollama" | "openrouter")
            );
        }
    }
    #[test]
    fn antigravity_offers_full_access_through_host_auto_approval() {
        let c = resolve("antigravity").unwrap();
        assert!(c.bypass_permissions);
        assert!(c.validate_controls(true, None, None).is_ok());
        // Full access answers agy's own `session/request_permission` with its allow_once option; Ask leaves the frame alone.
        let frame = json!({"jsonrpc":"2.0","id":7,"method":"session/request_permission","params":{"sessionId":"s","toolCall":{"name":"write_file"},
            "options":[{"optionId":"allow","name":"Allow","kind":"allow_once"},{"optionId":"deny","name":"Deny","kind":"reject_once"}]}});
        use crate::runtime::PermissionMode::{Ask, Bypass};
        assert_eq!(
            crate::protocol::bypass_auto_approve("antigravity", Bypass, false, &frame).as_deref(),
            Some("acp/permission")
        );
        assert_eq!(
            crate::protocol::bypass_auto_approve("antigravity", Bypass, true, &frame),
            None
        );
        assert_eq!(
            crate::protocol::bypass_auto_approve("antigravity", Ask, false, &frame),
            None
        );
        let reply =
            crate::protocol::approval_response("antigravity", &frame, true, &json!({})).unwrap();
        assert_eq!(reply["id"], 7);
        assert_eq!(
            reply["result"]["outcome"],
            json!({"outcome":"selected","optionId":"allow"})
        );
    }
    #[test]
    fn cached_adapters_cannot_fall_back_to_personal_oauth() {
        for provider in [
            "antigravity",
            "opencode",
            "cursor",
            "copilot",
            "codex",
            "claude",
        ] {
            assert!(resolve(provider).unwrap().acp_auth_method().is_err());
        }
        assert_eq!(
            resolve("grok").unwrap().acp_auth_method().unwrap(),
            "cached_token"
        );
        assert_eq!(
            resolve("gemini").unwrap().acp_auth_method().unwrap(),
            "oauth-personal"
        );
    }
    #[test]
    fn negotiated_support_is_strict_and_does_not_leak_between_sessions() {
        let capable = AcpCapabilities::negotiate(&json!({"protocolVersion":1,"agentCapabilities":{"loadSession":true,"promptCapabilities":{"image":true}}})).unwrap();
        assert!(capable.require_resume().is_ok());
        assert!(capable.validate_prompt(&[json!({"type":"image"})]).is_ok());
        let limited = AcpCapabilities::negotiate(&json!({"protocolVersion":1,"agentCapabilities":{"loadSession":"true","promptCapabilities":{"image":1}}})).unwrap();
        assert!(limited.require_resume().is_err());
        assert!(limited.validate_prompt(&[json!({"type":"image"})]).is_err());
        assert!(limited
            .validate_prompt(&[json!({"type":"text","text":"hello"})])
            .is_ok());
        for reply in [
            json!({}),
            json!({"protocolVersion":2}),
            json!({"protocolVersion":"1"}),
        ] {
            assert!(AcpCapabilities::negotiate(&reply).is_err());
        }
    }
}
