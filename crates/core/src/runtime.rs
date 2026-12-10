use crate::protocol;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
#[cfg(unix)]
use std::os::unix::{fs::PermissionsExt, process::CommandExt};
use std::{
    collections::{HashMap, HashSet},
    fs,
    io::{BufRead, BufReader, Write},
    path::{Path, PathBuf},
    process::{Command, Stdio},
    sync::{
        atomic::{AtomicBool, AtomicU64, Ordering},
        mpsc, Arc, Mutex, MutexGuard, Weak,
    },
    time::{Duration, SystemTime, UNIX_EPOCH},
};

type Result<T> = std::result::Result<T, String>;
pub(crate) fn is_claude_provider(provider: &str) -> bool {
    crate::provider_capabilities::resolve(provider)
        .is_ok_and(|c| c.protocol == crate::provider_capabilities::Protocol::ClaudeStream)
}
/// Full access never auto-answers restricted threads, nor Master Chief on a non-Claude provider (read-only sandbox).
fn bypass_blocked(provider: &str, chief: bool, restricted: bool) -> bool {
    restricted || (chief && !is_claude_provider(provider))
}
/// Claude CLI flags for a turn. Commander threads cannot edit files or run shell commands.
/// `--disallowedTools` for Commander and restricted Claude runs. Restricted runs also lose the outbound-network and sub-agent tools; Commander's own list is unchanged.
pub(crate) fn claude_disallowed_tools(restricted: bool) -> String {
    if restricted {
        format!(
            "{},WebFetch,WebSearch,Task",
            crate::commander::CLAUDE_DISALLOWED_TOOLS
        )
    } else {
        crate::commander::CLAUDE_DISALLOWED_TOOLS.into()
    }
}
/// A saved schedule with no stored mode (legacy record) runs in Full access when its provider supports it, matching schedules made by hand.
/// An explicit stored mode, a scoped-permission or restricted run, a Master Chief project, or a reused thread (which keeps its own mode) is left alone.
pub(crate) fn schedule_fire_mode(
    options: &LaunchOptions,
    new_thread: bool,
    chief_project: bool,
    provider: &str,
) -> Option<(PermissionMode, &'static str)> {
    if options.permission_mode.is_some()
        || options.schedule_permission_only
        || options.restricted
        || chief_project
        || !new_thread
    {
        return None;
    }
    Some(
        if crate::provider_capabilities::resolve(provider).is_ok_and(|c| c.bypass_permissions) {
            (PermissionMode::Bypass, "legacy_default")
        } else {
            (PermissionMode::Ask, "provider_unsupported")
        },
    )
}
/// The mode a turn actually runs in. A Scout skill or chat thread never runs in Full access, whatever was saved on it.
pub(crate) fn effective_permission_mode(s: &Session) -> PermissionMode {
    match s.options.permission_mode.unwrap_or_default() {
        PermissionMode::Bypass if crate::scout_safeguard::is_guarded(s) => PermissionMode::Ask,
        mode => mode,
    }
}
/// Token window Freddai gives the Claude CLI for Master Chief (`CLAUDE_CODE_AUTO_COMPACT_WINDOW`).
/// Master Chief is one long-lived conversation, so its context is capped to keep it fast and so the user never
/// manages context. The CLI clamps this to smaller model windows; native auto-compaction then fires around
/// 167k tokens (window minus the output reserve and buffer).
pub(crate) const COMMANDER_AUTO_COMPACT_WINDOW: u32 = 200_000;
/// Env switches that turn the CLI's auto-compaction off; cleared so an inherited env cannot disable it for Master Chief.
const AUTO_COMPACT_DISABLE_ENV: [&str; 2] = ["DISABLE_AUTO_COMPACT", "DISABLE_COMPACT"];

/// Env to set and remove on a launched child for context auto-compaction. Only Master Chief on a Claude-CLI
/// backed provider gets any; everything else is untouched.
pub(crate) fn commander_compaction_env(
    claude_stream: bool,
    commander: bool,
) -> (Vec<(&'static str, String)>, Vec<&'static str>) {
    if claude_stream && commander {
        (
            vec![(
                "CLAUDE_CODE_AUTO_COMPACT_WINDOW",
                COMMANDER_AUTO_COMPACT_WINDOW.to_string(),
            )],
            AUTO_COMPACT_DISABLE_ENV.to_vec(),
        )
    } else {
        (Vec::new(), Vec::new())
    }
}
/// Applies `commander_compaction_env` to a command; true when Master Chief's compaction env was applied.
pub(crate) fn apply_commander_compaction(
    cmd: &mut Command,
    claude_stream: bool,
    commander: bool,
) -> bool {
    let (set, remove) = commander_compaction_env(claude_stream, commander);
    for key in remove {
        cmd.env_remove(key);
    }
    for (key, value) in &set {
        cmd.env(key, value);
    }
    !set.is_empty()
}

pub(crate) fn claude_args(s: &Session, commander: bool) -> Vec<String> {
    let mut args: Vec<String> = [
        "-p",
        "--verbose",
        "--input-format",
        "stream-json",
        "--output-format",
        "stream-json",
        "--include-partial-messages",
        // Steering writes a message mid-turn without interrupting; the CLI echoes it back (`isReplay`, same uuid)
        // at the moment it actually consumes it, which is how the worker tells "queued" from "delivered".
        "--replay-user-messages",
        "--permission-prompt-tool",
        "stdio",
        "--permission-mode",
    ]
    .iter()
    .map(|a| a.to_string())
    .collect();
    let guarded = crate::scout_safeguard::is_guarded(s);
    args.push(effective_permission_mode(s).claude_mode().into());
    if let Some(model) = &s.options.model {
        args.extend(["--model".into(), model.clone()]);
    }
    if let Some(effort) = &s.options.effort {
        args.extend(["--effort".into(), effort.clone()]);
    }
    if s.options.speed.as_deref() == Some("fast") {
        args.extend(["--fast-mode".into(), "on".into()]);
    }
    if let Some(resume) = &s.provider_id {
        args.extend(["--resume".into(), resume.clone()]);
    }
    args.extend([
        "--append-system-prompt".into(),
        protocol::conversation_instructions(commander),
    ]);
    if guarded {
        // No sub-agents and no computer control. Everything else asks: Freddai answers only the narrow reads itself.
        args.extend([
            "--disallowedTools".into(),
            "Task,mcp__freddai_computer".into(),
        ]);
    }
    if commander {
        args.extend([
            "--disallowedTools".into(),
            claude_disallowed_tools(s.options.restricted),
            // Freddai's own MCP tools run without a prompt; outward ones are held by the action gate.
            "--allowedTools".into(),
            "mcp__freddai".into(),
        ]);
    }
    args
}
/// Codex `serviceTier` for fast launches (`priority`); standard speed sends nothing.
fn apply_codex_speed(v: &mut Value, speed: Option<&str>) {
    if speed == Some("fast") {
        v["params"]["serviceTier"] = json!("priority");
    }
}
fn id() -> String {
    uuid::Uuid::new_v4().to_string()
}
fn now() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64
}
#[derive(Clone, Serialize, Deserialize)]
pub struct Account {
    pub id: String,
    pub name: String,
    pub provider: String,
    pub color: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub config_home: Option<PathBuf>,
    #[serde(default)]
    pub claude_default_config: bool,
}
/// Marker/script path written when an independent Claude account is added or signed in through Freddai.
fn signin_marker(root: &Path, account_id: &str) -> PathBuf {
    root.join(format!("signin-{account_id}.command"))
}
/// True for an independent Claude account that never went through Freddai's own sign-in (an older
/// version copied the Terminal login into it). Informational only; such accounts run unchanged.
pub fn has_imported_claude_login(root: &Path, account: &Account) -> bool {
    account.provider == "claude"
        && account.config_home.is_none()
        && !signin_marker(root, &account.id).exists()
}
/// Account list as the UI receives it: `imported_login: true` is added only for flagged accounts.
fn accounts_value(root: &Path, accounts: &[Account]) -> Value {
    Value::Array(
        accounts
            .iter()
            .map(|a| {
                let mut v = json!(a);
                if has_imported_claude_login(root, a) {
                    v["imported_login"] = json!(true);
                }
                v
            })
            .collect(),
    )
}
/// A manager's chosen look. `style` is `letter`, `pixel` or `soft`; the rest are validated by `ManagerAvatar::validate`.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct ManagerAvatar {
    pub style: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub fur: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub shape: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub color: Option<String>,
}
impl ManagerAvatar {
    pub const FURS: [&'static str; 5] = ["rust", "golden", "ash", "cocoa", "midnight"];
    pub const SHAPES: [&'static str; 8] = [
        "pip", "cloud", "pebble", "shaggy", "oval", "triangle", "bloom", "blob",
    ];
    pub const COLORS: [&'static str; 6] = ["sky", "sage", "lilac", "peach", "butter", "rose"];
    /// Err names the offending field and its allowed values.
    pub fn validate(&self) -> Result<()> {
        fn check(field: &str, value: &Option<String>, allowed: &[&str]) -> Result<()> {
            match value {
                Some(v) if !allowed.contains(&v.as_str()) => Err(format!(
                    "Invalid avatar {field} \"{v}\"; expected one of {}",
                    allowed.join(", ")
                )),
                _ => Ok(()),
            }
        }
        if !["letter", "pixel", "soft"].contains(&self.style.as_str()) {
            return Err(format!(
                "Invalid avatar style \"{}\"; expected one of letter, pixel, soft",
                self.style
            ));
        }
        check("fur", &self.fur, &Self::FURS)?;
        check("shape", &self.shape, &Self::SHAPES)?;
        check("color", &self.color, &Self::COLORS)
    }
}
#[derive(Clone, Serialize, Deserialize)]
pub struct Project {
    pub id: String,
    pub name: String,
    pub path: String,
    pub color: String,
    pub policy: String,
    pub account: Option<String>,
    pub last: Option<String>,
    /// `Some("commander")` for the built-in Master Chief project, `Some("manager")` for a project manager.
    #[serde(default)]
    pub kind: Option<String>,
    /// For a manager (`kind == "manager"`): the id of the one project it manages. Host-owned.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub manages: Option<String>,
    /// Short paragraph: what the project is, who it is for, its current goal.
    #[serde(default)]
    pub objective: Option<String>,
    /// Avatar look of this project's manager (`ManagerAvatar`). Absent = the letter circle. Set only through `project_manager_avatar_set`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub manager_avatar: Option<ManagerAvatar>,
    /// Manually hidden from dashboard cards and the Virtual Office.
    #[serde(default)]
    pub dashboard_hidden: bool,
    /// Manually pinned to the top of the dashboard.
    #[serde(default)]
    pub dashboard_pinned: bool,
    /// Project-level model: a concrete model ID or `"latest"` (resolved at launch).
    #[serde(default)]
    pub model: Option<String>,
    /// Custom prompt for the "Commit & push" button; `None` means use the app default.
    #[serde(default)]
    pub ship_prompt: Option<String>,
    /// The project's long-running dev server, started/stopped from the project menu.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub dev_server: Option<DevServer>,
    /// Lowercase addresses of connected Google accounts whose new mail may suggest a follow-up task here.
    #[serde(default)]
    pub email_accounts: Vec<String>,
    /// Human-readable problems from moving this project's folder. Only ever set on the value returned by a
    /// save; never stored (cleared before the record is kept) and omitted from JSON when empty.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub move_warnings: Vec<String>,
    /// Client-supplied only: the folder the editor opened with, sent when it changes `path`. A folder change
    /// is applied only when this still matches the stored path (stale-editor protection). Never stored.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub move_from: Option<String>,
}
/// A project's dev server: `command` runs detached in `cwd` (None = the project folder) and listens on `port`.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct DevServer {
    pub command: String,
    #[serde(default)]
    pub cwd: Option<String>,
    pub port: u16,
    /// Start page path; None means "/".
    #[serde(default)]
    pub path: Option<String>,
}
impl DevServer {
    /// Same rules as `freddai_share_preview`; errors name the failing field.
    pub fn validate(&self) -> Result<()> {
        let field =
            |name: &str, e: String| format!("project_server_invalid: dev_server.{name}: {e}");
        crate::preview_grants::check_port(self.port as u64).map_err(|e| field("port", e))?;
        crate::preview_grants::check_command(&self.command).map_err(|e| field("command", e))?;
        if let Some(cwd) = &self.cwd {
            crate::preview_grants::check_cwd(Path::new(cwd)).map_err(|e| field("cwd", e))?;
        }
        if let Some(path) = &self.path {
            crate::preview_grants::check_path(path).map_err(|e| field("path", e))?;
        }
        Ok(())
    }
    /// The directory the command runs in.
    pub fn cwd_or<'a>(&'a self, project_path: &'a str) -> &'a str {
        self.cwd.as_deref().unwrap_or(project_path)
    }
}
impl Project {
    pub fn is_commander(&self) -> bool {
        self.kind.as_deref() == Some(crate::commander::KIND)
    }
    /// A project manager: a hidden commander-like project bound to one managed project.
    pub fn is_manager(&self) -> bool {
        self.kind.as_deref() == Some(crate::commander::MANAGER_KIND)
    }
    /// Master Chief or a project manager: gets the commander restrictions and tools.
    pub fn is_chief(&self) -> bool {
        self.is_commander() || self.is_manager()
    }
    /// Scout's internal workspace project: an implementation detail that no project list or picker may show.
    pub fn is_scout_workspace(&self) -> bool {
        self.id == SCOUT_WORKSPACE_ID
    }
}
/// Who started a thread: the user, the Commander project, or a schedule.
#[derive(Clone, Serialize, Deserialize, Debug, PartialEq, Eq)]
pub struct Origin {
    pub kind: String,
    #[serde(default)]
    pub thread: Option<String>,
}
#[derive(Clone, Copy, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "snake_case")]
pub enum NewThreadPolicy {
    #[serde(alias = "default")]
    LastSelected,
    Project,
}
#[derive(Clone, Serialize, Deserialize)]
pub struct Workspace {
    pub id: String,
    pub name: String,
    pub color: String,
    #[serde(default)]
    pub projects: Vec<String>,
    /// Like `Project::email_accounts`; every non-chief project listed here inherits them.
    #[serde(default)]
    pub email_accounts: Vec<String>,
}
/// Trim, lowercase, dedupe (keeping first-seen order) and drop empty addresses.
pub fn normalize_email_accounts(list: &[String]) -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    for e in list {
        let e = e.trim().to_lowercase();
        if !e.is_empty() && !out.contains(&e) {
            out.push(e);
        }
    }
    out
}
/// Workspaces as a patch value for `preferences_patch`: an entry whose raw (client) JSON had no
/// `email_accounts` key is sent without one, so an older client cannot clear the stored list.
pub fn workspaces_patch_value(raw: &Value, typed: &[Workspace]) -> Value {
    let raw = raw.as_array().cloned().unwrap_or_default();
    Value::Array(
        typed
            .iter()
            .enumerate()
            .map(|(n, w)| {
                let mut v = json!(w);
                if !raw
                    .get(n)
                    .and_then(Value::as_object)
                    .is_some_and(|o| o.contains_key("email_accounts"))
                {
                    if let Some(o) = v.as_object_mut() {
                        o.remove("email_accounts");
                    }
                }
                v
            })
            .collect(),
    )
}
#[derive(Clone, Serialize, Deserialize, Default)]
pub struct Preferences {
    #[serde(default)]
    pub model_configuration: crate::model_levels::Configuration,
    /// Per-category agent/difficulty preferences for delegated tasks, plus the Master Chief level (`chief`).
    #[serde(default)]
    pub task_routing: crate::model_levels::TaskRouting,
    #[serde(default)]
    pub workspaces: Vec<Workspace>,
    #[serde(default)]
    pub new_thread_policy: Option<NewThreadPolicy>,
    #[serde(default)]
    pub last_selected: Option<String>,
    #[serde(default)]
    pub last: Option<String>,
    #[serde(default)]
    pub use_worktree: bool,
}
#[derive(Clone, Copy, Serialize, Deserialize, Default, Debug, PartialEq)]
#[serde(rename_all = "snake_case")]
pub enum PermissionMode {
    #[default]
    Ask,
    Bypass,
}
impl PermissionMode {
    pub fn claude_mode(self) -> &'static str {
        match self {
            Self::Ask => "default",
            Self::Bypass => "bypassPermissions",
        }
    }
}
/// `Origin.kind` of threads that exist only to be read by the host (Show and tell analysis).
pub const HIDDEN_ANALYSIS: &str = "show-and-tell-analysis";
/// `Origin.kind` that analysis threads had before the feature was renamed from "Bug walk"; threads saved by an older build stay hidden.
pub const LEGACY_HIDDEN_ANALYSIS: &str = "bug-walk-analysis";
/// True for either the current or the legacy hidden-analysis origin kind.
pub fn is_hidden_analysis_kind(kind: &str) -> bool {
    kind == HIDDEN_ANALYSIS || kind == LEGACY_HIDDEN_ANALYSIS
}
pub(crate) fn is_hidden(s: &Session) -> bool {
    s.origin
        .as_ref()
        .is_some_and(|o| is_hidden_analysis_kind(&o.kind))
}
/// Threads created by the former in-app Scout feature (now a separate app) stay hidden from thread lists so old automation runs don't flood them.
pub(crate) fn is_legacy_scout_origin(kind: &str) -> bool {
    matches!(kind, "scout_run" | "scout_skill")
}
/// Threads created by the former in-app Scout feature (now a separate app) stay hidden from thread lists so old automation runs don't flood them.
pub(crate) fn is_legacy_scout_thread(s: &Session) -> bool {
    s.origin
        .as_ref()
        .is_some_and(|o| is_legacy_scout_origin(&o.kind))
}
#[derive(Clone, Serialize, Deserialize, Default)]
pub struct LaunchOptions {
    /// A composer reply may wait for a turn that started after the UI snapshot.
    #[serde(default)]
    pub queue_if_busy: bool,
    #[serde(default)]
    pub agent: Option<String>,
    #[serde(default)]
    pub permission_mode: Option<PermissionMode>,
    /// Commander-approved Full Access applies only to this scheduled turn. Provider requests still reach the user.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub schedule_permission_only: bool,
    #[serde(default)]
    pub worktree: bool,
    #[serde(default)]
    pub model: Option<String>,
    #[serde(default)]
    pub effort: Option<String>,
    /// Per-launch speed: `"fast"` (Claude `--fast-mode on`, Codex `priority` tier) or absent.
    #[serde(default)]
    pub speed: Option<String>,
    #[serde(default)]
    pub attachments: Vec<String>,
    #[serde(default)]
    pub request_id: Option<String>,
    #[serde(default)]
    pub scheduled: bool,
    #[serde(default)]
    pub update_agent_controls: bool,
    /// Host-internal; never accepted from a client or persisted with the options.
    #[serde(skip)]
    pub origin: Option<Origin>,
    /// Apply the same provider restrictions as Commander (read-only sandbox / denied edit+shell
    /// tools). Set only by the host or a persisted record; also read back by `operation_policy`
    /// so a restricted thread fails closed before its run is registered.
    /// Deliberately persisted (not `serde(skip)`): a restart must not release a restricted thread.
    #[serde(default)]
    pub restricted: bool,
    /// The prompt was composed by the host or an agent, not typed by the owner (wakes, delegated tasks).
    #[serde(default)]
    pub host_composed: bool,
    /// Host-internal: this launch answers a carried-over request (`Runtime::respond`). Never
    /// accepted from a client, never persisted (a queue or restart can never arm its allowance).
    #[serde(skip)]
    pub carried: Option<crate::carried_request::Resume>,
    /// The quote the user attached to the message being sent. Per message: never kept as a session default.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub quote: Option<Quote>,
    /// Host-internal: quotes the agent's reply in the resulting turn should carry. Never accepted from a phone.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub reply_quotes: Vec<Quote>,
}
impl LaunchOptions {
    /// A user-sent reply that explicitly chose Full access releases a restricted thread.
    /// `update_agent_controls` is only set by the desktop/phone composers (never by host launchers
    /// such as schedules or MCP, which use `Default`), and host-composed/scheduled/
    /// origin-carrying/restricted launches are excluded as a second guard. Returns true when lifted.
    fn lift_restriction_for_user_full_access(&mut self, next: &Self) -> bool {
        let user_reply = next.update_agent_controls
            && !next.scheduled
            && !next.host_composed
            && next.origin.is_none()
            && !next.restricted;
        if user_reply && next.permission_mode == Some(PermissionMode::Bypass) && self.restricted {
            self.restricted = false;
            return true;
        }
        false
    }
    fn update_controls(&mut self, next: &Self) {
        if let Some(mode) = next.permission_mode {
            self.permission_mode = Some(mode);
        }
        if next.update_agent_controls && !next.scheduled {
            self.model = next.model.clone();
            self.effort = next.effort.clone();
            self.speed = next.speed.clone();
        }
    }
}
#[derive(Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct Message {
    pub id: String,
    pub role: String,
    pub text: crate::message_text::MessageText,
    #[serde(default)]
    pub attachments: Vec<crate::attachments::Attachment>,
    /// Who composed a `user` message: `"user"` (typed in the UI, companion or satellite) or `"host"`
    /// (wake cards, schedules, triggers, heartbeat). `None` on records from before this
    /// field; see `message_is_owner`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub origin: Option<String>,
    /// Creation time in epoch milliseconds (same unit as `Session.updated`). `None` on records from
    /// before this field; `vanity_stats` infers it from execution attempts where it can.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub at: Option<u64>,
    /// Set when `text` is only a preview of a large tool output whose full text is stored separately
    /// (`workspace_store::tool_outputs`) and fetched on demand (`Runtime::tool_text`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub full: Option<crate::workspace_store::FullOutput>,
    /// References to earlier messages of the same thread (the user's quote, or the agent's auto-quotes).
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub quotes: Vec<Quote>,
}
/// A structured reference to another message of the same thread. `id` is the quoted `Message.id`,
/// `author` its role (`"user"` or `"assistant"`) and `excerpt` plain text of at most `QUOTE_EXCERPT_CHARS`.
#[derive(Clone, Debug, Default, Serialize, Deserialize, PartialEq, Eq)]
pub struct Quote {
    pub id: String,
    #[serde(default)]
    pub author: String,
    #[serde(default)]
    pub excerpt: String,
}
pub const QUOTE_EXCERPT_CHARS: usize = 280;
/// Longest quoted text the provider receives (resolved from the real message when it is loaded).
pub const QUOTE_PROMPT_CHARS: usize = 1000;
const QUOTE_ID_MAX_BYTES: usize = 200;
#[cfg(test)]
const FREEZE_SESSION: &str = "bg-freeze";
/// Plain-text excerpt: whitespace runs collapsed, trimmed, cut on a char boundary at `max` chars with a trailing ellipsis.
pub fn quote_excerpt(text: &str, max: usize) -> String {
    let flat = text.split_whitespace().collect::<Vec<_>>().join(" ");
    if flat.chars().count() <= max {
        return flat;
    }
    let mut cut: String = flat.chars().take(max).collect();
    cut.truncate(cut.trim_end().len());
    cut.push('\u{2026}');
    cut
}
fn quote_author(role: &str) -> String {
    if role == "user" { "user" } else { "assistant" }.into()
}
impl Quote {
    /// The quote that references `message`.
    pub fn of(message: &Message) -> Quote {
        Quote {
            id: message.id.clone(),
            author: quote_author(&message.role),
            excerpt: quote_excerpt(&message.text, QUOTE_EXCERPT_CHARS),
        }
    }
}
/// Author and excerpt (at most `max` chars) for `quote`: taken from the real message when the session has it,
/// otherwise the client's claim, sanitized the same way.
fn quote_parts(session: &Session, quote: &Quote, max: usize) -> (String, String) {
    match session.messages.iter().find(|m| m.id == quote.id) {
        Some(m) => (quote_author(&m.role), quote_excerpt(&m.text, max)),
        None => (
            quote_author(&quote.author),
            quote_excerpt(&quote.excerpt, max),
        ),
    }
}
/// Normalizes a client quote against the transcript (see `quote_parts`). Validity is `quote_valid`.
pub fn resolve_quote(session: &Session, quote: &Quote) -> Quote {
    let (author, excerpt) = quote_parts(session, quote, QUOTE_EXCERPT_CHARS);
    Quote {
        id: quote.id.clone(),
        author,
        excerpt,
    }
}
fn quote_valid(quote: &Quote) -> bool {
    !quote.id.trim().is_empty() && quote.id.len() <= QUOTE_ID_MAX_BYTES
}
/// The stored `quotes` of a user message sent with `quote`. An invalid quote is dropped with a `quote_dropped` log line.
fn attach_quote(root: &Path, session: &Session, quote: Option<&Quote>) -> Vec<Quote> {
    let Some(quote) = quote else { return vec![] };
    if !quote_valid(quote) {
        let reason = if quote.id.trim().is_empty() {
            "empty_id"
        } else {
            "id_too_long"
        };
        preferences_log(
            root,
            &format!(
                "ev=quote_dropped level=warn thread={} reason={reason} id_bytes={}",
                session.id,
                quote.id.len()
            ),
        );
        return vec![];
    }
    vec![resolve_quote(session, quote)]
}
/// What the provider receives for a user message that carries a quote. The stored transcript text stays what the user typed.
fn with_quote_preface(session: &Session, quote: Option<&Quote>, prompt: &str) -> String {
    let Some(quote) = quote.filter(|q| quote_valid(q)) else {
        return prompt.to_owned();
    };
    let (author, excerpt) = quote_parts(session, quote, QUOTE_PROMPT_CHARS);
    let who = if author == "user" {
        "the user"
    } else {
        "the assistant"
    };
    format!("[The user is replying to this earlier message from {who}: \"{excerpt}\"]\n\n{prompt}")
}
/// Most quotes one agent reply carries (`Session::pending_reply_quotes`).
pub const MAX_REPLY_QUOTES: usize = 4;
/// Adds `quote` unless it is invalid, already listed (by id) or the list is full. Returns whether it was added.
fn push_reply_quote(list: &mut Vec<Quote>, quote: Quote) -> bool {
    if !quote_valid(&quote)
        || list.len() >= MAX_REPLY_QUOTES
        || list.iter().any(|q| q.id == quote.id)
    {
        return false;
    }
    list.push(quote);
    true
}
/// Whitespace-collapsed, lowercase form used to match `freddai_quote_reply`'s `contains`.
fn quote_match_text(text: &str) -> String {
    text.split_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
        .to_lowercase()
}
/// `quotes` as the reply quotes of `session`: valid, deduplicated, capped, resolved against the real transcript.
fn normalize_reply_quotes(session: &Session, quotes: &[Quote]) -> Vec<Quote> {
    let mut out = Vec::new();
    for q in quotes {
        push_reply_quote(&mut out, resolve_quote(session, q));
    }
    out
}
pub const ORIGIN_USER: &str = "user";
pub const ORIGIN_HOST: &str = "host";
/// Request/message id prefixes of messages the host composes itself.
pub const HOST_ID_PREFIXES: [&str; 5] = [
    "commander-",
    "gtrigger-",
    "schedule-",
    "heartbeat",
    "scout-",
];
/// Id and folder name of the internal project Scout threads run in.
pub const SCOUT_WORKSPACE_ID: &str = "scout-workspace";
const SCOUT_WORKSPACE_DIR: &str = "scout-v6/scout-workspace";
/// True when a `user`-role message was typed by the owner. Records without `origin` fall back to
/// the id prefix check.
pub fn message_is_owner(role: &str, id: &str, origin: Option<&str>) -> bool {
    role == "user"
        && match origin {
            Some(o) => o == ORIGIN_USER,
            None => !HOST_ID_PREFIXES.iter().any(|p| id.starts_with(p)),
        }
}
fn launch_origin(options: &LaunchOptions) -> &'static str {
    let host = options.host_composed
        || options.scheduled
        || options.restricted
        || options.origin.is_some()
        || options
            .request_id
            .as_deref()
            .is_some_and(|id| HOST_ID_PREFIXES.iter().any(|p| id.starts_with(p)));
    if host {
        ORIGIN_HOST
    } else {
        ORIGIN_USER
    }
}
/// What a finished turn of a Commander-watched thread means for Commander.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum WatchOutcome {
    /// The thread is not watched.
    NotWatched,
    /// The turn was not Commander's (an earlier user turn); keep watching.
    Ignore,
    /// Commander's message finished (or the thread failed): wake Commander.
    Deliver,
    /// The user stopped the thread: no wake.
    Dropped,
}
/// Light, owned view of a thread for modules that must not hold the database lock.
#[derive(Clone, Debug)]
pub struct SessionBrief {
    pub id: String,
    pub project: String,
    pub title: String,
    pub status: String,
    pub origin: Option<Origin>,
    /// Commander messaged this thread and is still owed a wake for it (see `Session::commander_watch`).
    pub commander_watch: bool,
    /// Chief project ids that messaged this thread (see `Session::commander_watchers`).
    pub commander_watchers: Vec<String>,
    pub updated: u64,
    /// Not archived or deleted.
    pub live: bool,
}
#[derive(Clone, Serialize, Deserialize)]
pub struct Session {
    /// Creation time in epoch milliseconds. `None` on threads from before this field.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub created_at: Option<u64>,
    /// Append-only turn receipts; provider-owned tool execution is not replayed by this ledger.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub executions: Vec<crate::execution::Attempt>,
    #[serde(default)]
    pub agent_history: Vec<(String, Option<String>)>,
    #[serde(default)]
    pub pinned: bool,
    #[serde(default)]
    pub archived: bool,
    #[serde(default)]
    pub deleted_at: Option<u64>,
    #[serde(default)]
    pub execution_project: Option<String>,
    #[serde(default)]
    pub usage: Option<crate::conversation_usage::ConversationUsage>,
    /// Highest `updated` value the user has seen on any paired device. Shared by desktop and phone; never moves backwards.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub read_at: Option<u64>,
    pub id: String,
    pub project: String,
    pub account: String,
    pub title: String,
    #[serde(default)]
    pub title_manual: Option<bool>,
    /// Origin remains after manual replies or deletion of the routine.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub schedule_id: Option<String>,
    /// Who started this thread (`user`, `commander`, `schedule`). Null for threads that predate origins.
    #[serde(default)]
    pub origin: Option<Origin>,
    pub status: String,
    pub updated: u64,
    #[serde(default)]
    pub last_user_message_at: Option<u64>,
    /// Dispatch time of the current turn; independent of streaming updates and queued messages.
    #[serde(default)]
    pub turn_started_at: Option<u64>,
    pub provider_id: Option<String>,
    /// Stored as separate rows in `workspace.db`; omitted only from the thread row itself.
    /// Empty while the transcript is not loaded (`messages_loaded == false`): load it through
    /// `Inner::load_transcript` before reading or changing it.
    #[serde(default, skip_serializing_if = "crate::workspace_store::omit_messages")]
    pub messages: Vec<Message>,
    /// False for threads read from storage until their transcript is loaded on demand.
    /// Never serialized; a thread built in memory or parsed from JSON carries its transcript.
    #[serde(skip, default = "crate::workspace_store::yes")]
    pub messages_loaded: bool,
    /// Counts and short lines from the transcript, stored on the thread row so lists and
    /// notifications never need the transcript. Refreshed from loaded messages on every write.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub summary: Option<crate::workspace_store::ThreadSummary>,
    pub pending: Option<Value>,
    pub error: Option<String>,
    /// A failure the user dismissed ("consider it done"). The thread is `done` and `error` is empty, so every
    /// failed/attention indicator clears by its normal derivation; this keeps the text for a muted transcript line.
    /// Cleared as soon as the thread leaves `done` (next turn), so a later failure flags normally.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub dismissed_error: Option<String>,
    #[serde(default)]
    pub working_dir: Option<String>,
    #[serde(default)]
    pub options: LaunchOptions,
    #[serde(default)]
    pub requests: Vec<String>,
    /// Background sub-agents launched by this thread's turns (Claude Code).
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub tasks: Vec<crate::background_tasks::BackgroundTask>,
    /// Commander sent this thread a message (`freddai_send_message`) and is owed a wake when that work
    /// finishes, fails or needs the user. Separate from `origin` (who started the thread, which holds
    /// and approvals read). Cleared by `commander_watch_release` once the wake was delivered and no
    /// Commander message is outstanding.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub commander_watch: bool,
    /// Ids of Commander messages sent into this thread whose turn has not finished yet.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub commander_pending: Vec<String>,
    /// Chief projects (Master Chief or managers) that sent a message into this thread and are owed its wake.
    /// Empty on a watch recorded before managers existed: that watch belongs to Master Chief.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub commander_watchers: Vec<String>,
    /// Quotes the agent's next reply in this thread carries (see `Runtime::finish_turn`): the request a delegation
    /// answers, the original request behind a wake, or a message the agent chose with `freddai_quote_reply`.
    /// Applied to the last assistant text of the turn and cleared when that turn ends. At most `MAX_REPLY_QUOTES`.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub pending_reply_quotes: Vec<Quote>,
}
static QUEUE_LOCK: Mutex<()> = Mutex::new(());
#[derive(Clone, Serialize, Deserialize)]
pub struct QueuedMessage {
    pub id: String,
    pub prompt: String,
    pub options: LaunchOptions,
}
#[derive(Clone, Serialize, Deserialize)]
pub struct ThreadQueue {
    pub session: String,
    pub paused: bool,
    /// Why the queue is paused: `user_stop`, `user_pause`, `thread_action`, `launch_error`,
    /// `turn_failed`, `host_restart` or `carried_request` (a request carried over a restart is still
    /// unanswered; cleared when the user allows it). Only `host_restart` is cleared automatically on startup.
    /// Absent in workspaces written before this field existed.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pause_reason: Option<String>,
    pub error: Option<String>,
    pub messages: Vec<QueuedMessage>,
}
impl ThreadQueue {
    fn pause(&mut self, root: &Path, reason: &str) {
        if self.paused && self.pause_reason.as_deref() == Some(reason) {
            return;
        }
        // A user-intent pause is never downgraded to a host-restart pause.
        if self.paused
            && reason == "host_restart"
            && self
                .pause_reason
                .as_deref()
                .is_some_and(|r| r != "host_restart")
        {
            return;
        }
        self.paused = true;
        self.pause_reason = Some(reason.into());
        preferences_log(
            root,
            &format!(
                "ev=queue.pause thread={} reason={reason} len={}",
                self.session,
                self.messages.len()
            ),
        );
    }
    fn resume(&mut self, root: &Path, reason: &str) {
        if !self.paused {
            return;
        }
        self.paused = false;
        self.pause_reason = None;
        preferences_log(
            root,
            &format!(
                "ev=queue.resume thread={} reason={reason} len={}",
                self.session,
                self.messages.len()
            ),
        );
    }
}
#[derive(Clone, Serialize, Deserialize, Default)]
pub struct Database {
    #[serde(default)]
    pub queues: Vec<ThreadQueue>,
    pub accounts: Vec<Account>,
    pub projects: Vec<Project>,
    pub sessions: Vec<Session>,
    pub preferences: Preferences,
    #[serde(default)]
    pub schedules: Vec<crate::schedules::Schedule>,
}
/// Wakes in-host waiters (`Runtime::wait_for_change`) whenever `Inner.revision` moves. Has its own lock, so waiting
/// never touches the runtime mutex; `publish` is one short lock + notify, cheap enough for the per-token path.
struct Changes {
    revision: Mutex<u64>,
    changed: std::sync::Condvar,
}
impl Changes {
    fn publish(&self, revision: u64) {
        let mut seen = self.revision.lock().unwrap_or_else(|e| e.into_inner());
        if revision > *seen {
            *seen = revision;
            self.changed.notify_all();
        }
    }
}
struct Inner {
    root: PathBuf,
    /// Shared with `Store`; published on every `revision` bump.
    changes: Arc<Changes>,
    db: Database,
    running: HashMap<String, mpsc::Sender<Control>>,
    shutting_down: bool,
    /// Non-persisted change counter. Starts at 1 so a client revision of 0 always means "unknown".
    revision: u64,
    /// Every session counts as changed at this revision (set by wide, non-session-specific mutations).
    floor: u64,
    /// Revision at which each session last changed through a fine-grained `update`.
    session_rev: HashMap<String, u64>,
    message_rev: HashMap<String, HashMap<String, u64>>,
    /// In-memory state is newer than workspace.db (debounced persister will flush it).
    dirty: AtomicBool,
    /// Ticket for each write attempt; a stale ticket never overwrites a newer file.
    seq: AtomicU64,
    /// Highest ticket written so far.
    file: Arc<Mutex<u64>>,
    /// Keeps this root's SQLite storage open; `write_file` reaches it through the registry.
    storage: Arc<crate::workspace_store::Handle>,
    /// Lazy transcripts: last-use tick of each loaded transcript (`load_transcript`).
    lru: HashMap<String, u64>,
    lru_clock: u64,
    /// Threads a client (desktop, companion) showed recently; their transcripts stay loaded.
    client_open: HashMap<String, std::time::Instant>,
    /// Per-thread "Allow for this session" grants (`protocol::approval_kind` keys). Memory only:
    /// a grant lives as long as the host process, never across a restart.
    session_allow: HashMap<String, HashSet<SessionApproval>>,
}
/// Loaded transcripts beyond this count are evicted (least recently used first). Running,
/// waiting, pending, queued and client-open threads are never evicted, so the count can be exceeded
/// while they are active.
pub const MAX_LOADED_TRANSCRIPTS: usize = 20;
/// A thread shown by a client within this window counts as open.
const CLIENT_OPEN_TTL: Duration = Duration::from_secs(120);
impl Inner {
    /// Load one thread's transcript from storage if it is not in memory yet, and mark it used.
    /// Missing thread: Ok (callers report "not found" themselves). Storage failure: named error.
    fn load_transcript(&mut self, sid: &str) -> Result<()> {
        self.lru_clock += 1;
        let tick = self.lru_clock;
        let Some(s) = self.db.sessions.iter_mut().find(|s| s.id == sid) else {
            return Ok(());
        };
        if !s.messages_loaded {
            let started = std::time::Instant::now();
            let messages = self.storage.load_thread(sid)?;
            s.messages = messages;
            s.messages_loaded = true;
            crate::timing::log(
                "host",
                format_args!(
                    "ev=transcript.loaded thread={sid} messages={} duration_ms={:.2}",
                    s.messages.len(),
                    crate::timing::ms(started)
                ),
            );
            self.lru.insert(sid.to_string(), tick);
            self.evict_transcripts();
        } else {
            self.lru.insert(sid.to_string(), tick);
        }
        Ok(())
    }
    fn mark_client_open(&mut self, ids: &[String]) {
        let now = std::time::Instant::now();
        for id in ids {
            self.client_open.insert(id.clone(), now);
        }
        self.client_open
            .retain(|_, at| now.duration_since(*at) < CLIENT_OPEN_TTL);
    }
    /// A transcript that must stay in memory: live turn, pending request, queued work, or shown
    /// by a client.
    fn transcript_pinned(&self, s: &Session) -> bool {
        self.running.contains_key(&s.id)
            || ["running", "waiting", "starting"].contains(&s.status.as_str())
            || s.pending.is_some()
            || self
                .db
                .queues
                .iter()
                .any(|q| q.session == s.id && !q.messages.is_empty())
            || self
                .client_open
                .get(&s.id)
                .is_some_and(|at| at.elapsed() < CLIENT_OPEN_TTL)
    }
    /// Drop the least recently used idle transcripts beyond `MAX_LOADED_TRANSCRIPTS`. Only a
    /// transcript identical to what is stored is dropped, so eviction never loses an unflushed edit.
    fn evict_transcripts(&mut self) {
        let loaded = self
            .db
            .sessions
            .iter()
            .filter(|s| s.messages_loaded)
            .count();
        if loaded <= MAX_LOADED_TRANSCRIPTS {
            return;
        }
        let mut candidates: Vec<(u64, String)> = self
            .db
            .sessions
            .iter()
            .filter(|s| s.messages_loaded && !self.transcript_pinned(s))
            .map(|s| (self.lru.get(&s.id).copied().unwrap_or(0), s.id.clone()))
            .collect();
        candidates.sort();
        let mut excess = loaded - MAX_LOADED_TRANSCRIPTS;
        for (_, id) in candidates {
            if excess == 0 {
                break;
            }
            let storage = self.storage.clone();
            let Some(s) = self.db.sessions.iter_mut().find(|s| s.id == id) else {
                continue;
            };
            if !storage.evict_if_clean(&id, &s.messages) {
                continue; // unflushed: try again after the next write
            }
            s.summary = Some(crate::workspace_store::summarize(&s.messages));
            s.messages = Vec::new();
            s.messages_loaded = false;
            self.lru.remove(&id);
            excess -= 1;
            crate::timing::log("host", format_args!("ev=transcript.evicted thread={id}"));
        }
    }
    /// Startup: decide each in-flight turn's unanswered card (`candidates`), then hold the queue
    /// of every thread with a carried-over request until the user answers it.
    fn restore_carried_requests(&mut self, candidates: &[String]) -> Result<()> {
        for sid in candidates {
            // A dropped request leaves a transcript line, so the transcript must be loaded.
            self.load_transcript(sid)?;
            let Some(s) = self.db.sessions.iter_mut().find(|s| &s.id == sid) else {
                continue;
            };
            let provider = self
                .db
                .accounts
                .iter()
                .find(|a| a.id == s.account)
                .map(|a| a.provider.clone());
            carry_over_after_restart(
                s,
                provider.as_deref().unwrap_or(""),
                provider.is_some(),
                &self.root,
            );
        }
        let carried: Vec<String> = self
            .db
            .sessions
            .iter()
            .filter(|s| crate::carried_request::is_carried(s.pending.as_ref()))
            .map(|s| s.id.clone())
            .collect();
        for q in &mut self.db.queues {
            // A queue the user (or a failure) already paused keeps its own reason.
            if carried.contains(&q.session) && !q.messages.is_empty() && !q.paused {
                q.pause(&self.root, "carried_request");
            }
        }
        Ok(())
    }
}
/// Visible transcript line written by Freddai itself.
fn notice(text: String) -> Message {
    Message {
        id: id(),
        role: "assistant".into(),
        text: text.into(),
        attachments: vec![],
        origin: None,
        at: Some(now()),
        full: None,
        quotes: vec![],
    }
}
const CARRIED_ERROR: &str = "Freddai restarted while this thread was waiting for you. Answer the request to resume the agent, or send a message to continue without it.";
/// The agent process ended (host quit, upgrade or crash) while `s.pending` waited for the user.
/// A request the provider can re-ask after `--resume` stays as a carried-over card; any other is
/// dropped with a visible transcript line. The transcript must be loaded.
fn carry_over_after_restart(s: &mut Session, provider: &str, account_exists: bool, root: &Path) {
    let Some(frame) = s.pending.as_mut() else {
        return;
    };
    if crate::carried_request::is_carried(Some(frame)) {
        return;
    }
    let label = crate::carried_request::label(frame);
    let reason = if !account_exists {
        Some("account_missing")
    } else if !crate::carried_request::resumable(provider, frame) {
        Some("provider_cannot_reask")
    } else if s.provider_id.is_none() {
        Some("no_provider_session")
    } else {
        None
    };
    match reason {
        None => {
            crate::carried_request::mark_carried(frame, now());
            s.error = Some(CARRIED_ERROR.into());
            preferences_log(root, &format!("ev=approval.carried_over_restored thread={} provider={provider} request={label:?}", s.id));
        }
        Some(reason) => {
            s.pending = None;
            s.messages.push(notice(format!(
                "Freddai restarted while this thread was waiting for your answer to \"{label}\". That request was lost and the action did not run. Send a message to resume the agent."
            )));
            preferences_log(root, &format!("ev=approval.carried_over_lost thread={} provider={provider} reason={reason} request={label:?}", s.id));
        }
    }
}
/// Clear a carried-over request because the thread moved on without an answer; always leaves a
/// visible transcript line and a named event. No-op for a live (not carried-over) request.
fn drop_carried(s: &mut Session, reason: &str, root: &Path) -> bool {
    if !crate::carried_request::is_carried(s.pending.as_ref()) {
        return false;
    }
    let label = s
        .pending
        .as_ref()
        .map(crate::carried_request::label)
        .unwrap_or_default();
    s.pending = None;
    if s.error.as_deref() == Some(CARRIED_ERROR) {
        s.error = None;
    }
    let why = match reason {
        "new_message" => "you sent a new message",
        "user_stop" => "you stopped the thread",
        "thread_action" => "the thread was archived or deleted",
        "account_missing" => "its agent account was removed",
        "no_provider_session" => "the agent session can no longer be resumed",
        _ => "it can no longer be resumed",
    };
    s.messages.push(notice(format!(
        "The request for \"{label}\" asked before Freddai restarted was dropped because {why}. It did not run."
    )));
    preferences_log(
        root,
        &format!(
            "ev=approval.carried_over_dropped thread={} reason={reason} request={label:?}",
            s.id
        ),
    );
    true
}
/// The message with a stored large tool output put back in place of its preview (when kept).
fn restore_full(
    storage: &crate::workspace_store::Handle,
    thread: &str,
    m: &Message,
) -> Result<Message> {
    match &m.full {
        Some(full) if full.available => match storage.tool_output(thread, &m.id)? {
            crate::workspace_store::ToolOutput::Text(text) => Ok(Message {
                text: text.as_str().into(),
                full: None,
                ..m.clone()
            }),
            crate::workspace_store::ToolOutput::Expired => Ok(m.clone()),
        },
        _ => Ok(m.clone()),
    }
}
/// A session copy whose summary reflects its loaded transcript.
fn with_fresh_summary(s: &Session) -> Session {
    let mut copy = s.clone();
    if copy.messages_loaded {
        copy.summary = Some(crate::workspace_store::summarize(&copy.messages));
    }
    copy
}
/// Everything behind the runtime's single lock plus identity of this host process.
struct Store {
    inner: Mutex<Inner>,
    boot_id: String,
    changes: Arc<Changes>,
    /// A critical change wants the persister to write now instead of after its backoff.
    /// Shared (not inside `Store`) so the persister can sleep on it without keeping the store alive.
    signal: Arc<PersistSignal>,
}
#[derive(Default)]
struct PersistSignal {
    urgent: AtomicBool,
    lock: Mutex<()>,
    wake: std::sync::Condvar,
}
/// Lock guard that notices mutable access: any `DerefMut` use marks every session as changed
/// and the database dirty when the guard drops. `update_timed` bypasses this with exact tracking.
struct Guard<'a> {
    g: MutexGuard<'a, Inner>,
    wide: bool,
}
impl Guard<'_> {
    /// Timer housekeeping changes only queues/schedules, never transcript bodies.
    fn metadata_changed(&mut self, changed: bool) {
        self.wide = false;
        if changed {
            self.g.revision += 1;
            self.g.changes.publish(self.g.revision);
            self.g.dirty.store(true, Ordering::SeqCst);
        }
    }
}
impl std::ops::Deref for Guard<'_> {
    type Target = Inner;
    fn deref(&self) -> &Inner {
        &self.g
    }
}
impl std::ops::DerefMut for Guard<'_> {
    fn deref_mut(&mut self) -> &mut Inner {
        self.wide = true;
        &mut self.g
    }
}
impl Drop for Guard<'_> {
    fn drop(&mut self) {
        if self.wide {
            self.g.revision += 1;
            self.g.floor = self.g.revision;
            self.g.message_rev.clear();
            self.g.changes.publish(self.g.revision);
            self.g.dirty.store(true, Ordering::SeqCst);
        }
    }
}
impl Drop for Store {
    /// Last chance for a change still waiting on the persister (e.g. an urgent write requested just before drop).
    fn drop(&mut self) {
        let i = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        if i.dirty.swap(false, Ordering::SeqCst) {
            let seq = i.seq.fetch_add(1, Ordering::SeqCst) + 1;
            if let Err(e) = write_file(&i.root, &i.db, seq, &i.file, true) {
                preferences_log(
                    &i.root,
                    &format!("ev=storage.persist_failed phase=shutdown error={e:?}"),
                );
            }
        }
    }
}
impl Store {
    /// Ask the persister to write on its next iteration without waiting for the backoff.
    fn request_urgent_persist(&self) {
        self.signal.urgent.store(true, Ordering::SeqCst);
        let _g = self.signal.lock.lock().unwrap_or_else(|e| e.into_inner());
        self.signal.wake.notify_all();
    }
    /// Clone the db and take a write ticket (call with the lock held), clearing the dirty flag.
    fn snapshot_for_write(i: &Inner) -> (PathBuf, Database, u64, Arc<Mutex<u64>>) {
        i.dirty.store(false, Ordering::SeqCst);
        let seq = i.seq.fetch_add(1, Ordering::SeqCst) + 1;
        (i.root.clone(), i.db.clone(), seq, i.file.clone())
    }
    fn write_snapshot(&self, snap: (PathBuf, Database, u64, Arc<Mutex<u64>>)) -> Result<()> {
        let (root, db, seq, file) = snap;
        let result = write_file(&root, &db, seq, &file, true);
        if result.is_err() {
            if let Ok(i) = self.inner.lock() {
                i.dirty.store(true, Ordering::SeqCst);
            }
        }
        result
    }
    /// Durable write with the lock released during serialization and fsync.
    fn persist_now(&self) -> Result<()> {
        let snap = Self::snapshot_for_write(&self.inner.lock().unwrap());
        self.write_snapshot(snap)
    }
    /// Finish a mutation: snapshot under the guard, release it, then write to disk.
    fn commit(&self, g: Guard<'_>) -> Result<()> {
        let snap = Self::snapshot_for_write(&g);
        drop(g);
        self.write_snapshot(snap)
    }
    /// Like `commit`, but on a write failure re-locks and runs `restore` to undo the mutation.
    fn commit_or(&self, g: Guard<'_>, restore: impl FnOnce(&mut Inner)) -> Result<()> {
        let result = self.commit(g);
        if result.is_err() {
            let mut i = self.lock().unwrap();
            restore(&mut i);
        }
        result
    }
    fn lock(&self) -> std::sync::LockResult<Guard<'_>> {
        match self.inner.lock() {
            Ok(g) => Ok(Guard { g, wide: false }),
            Err(e) => Err(std::sync::PoisonError::new(Guard {
                g: e.into_inner(),
                wide: false,
            })),
        }
    }
}
/// How often the background persister writes streamed (non-critical) changes.
const PERSIST_INTERVAL: Duration = Duration::from_millis(750);
/// Upper bound for the adaptive persister backoff.
const PERSIST_MAX_BACKOFF: Duration = Duration::from_secs(60);
/// Minimum gap between the end of one persister write and the start of an urgent one, so bursts of
/// urgent requests coalesce into a single write instead of back-to-back multi-second writes.
const URGENT_MIN_GAP: Duration = Duration::from_secs(1);
/// A single workspace write slower than this is logged as a warning.
const SLOW_WRITE_WARN: Duration = Duration::from_secs(2);
/// Sleep before the next background persist check: at least PERSIST_INTERVAL,
/// at least 10x the last write's duration, capped at PERSIST_MAX_BACKOFF.
fn persist_backoff(last_write: Duration) -> Duration {
    PERSIST_INTERVAL
        .max(last_write.saturating_mul(10))
        .min(PERSIST_MAX_BACKOFF)
}
#[derive(Clone)]
pub struct Runtime(Arc<Store>, crate::login::LoginManager);
/// Dropped still armed only when a turn worker thread unwinds from a panic.
struct TurnWorkerGuard {
    rt: Runtime,
    sid: String,
    armed: bool,
}
impl Drop for TurnWorkerGuard {
    fn drop(&mut self) {
        if !self.armed {
            return;
        }
        self.rt.recover_lost_turn(
            &self.sid,
            "turn.worker_lost",
            "worker_panic",
            "failed",
            Some("The agent worker stopped unexpectedly. Send your message again."),
        );
        let _ = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
            self.rt.finish_turn(&self.sid)
        }));
    }
}
thread_local! {
    /// Which exit branch the current turn worker thread last passed (read by `TurnWorkerExitLog`).
    static WORKER_PATH: std::cell::Cell<&'static str> = const { std::cell::Cell::new("worker.start") };
    /// Whether the CLI child was waited/terminated (`None` = not reached / no child yet).
    static WORKER_CHILD_REAPED: std::cell::Cell<Option<bool>> = const { std::cell::Cell::new(None) };
}
/// Record the branch the turn worker is on; the exit log reports the last one set.
fn worker_path(label: &'static str) {
    WORKER_PATH.with(|p| p.set(label));
}
/// Diagnostic only: logs how a turn worker thread exited, including the silent case where it never
/// reached `finish_turn` (`finished == false`). Never takes the store lock (the root is captured up front).
struct TurnWorkerExitLog {
    root: PathBuf,
    sid: String,
    finished: bool,
}
impl Drop for TurnWorkerExitLog {
    fn drop(&mut self) {
        let path = WORKER_PATH.with(|p| p.get());
        let reaped = WORKER_CHILD_REAPED.with(|c| c.get());
        let panicking = std::thread::panicking();
        let line = format!(
            "thread={} path={path} finished={} panicking={panicking} child_reaped={reaped:?}",
            self.sid, self.finished
        );
        preferences_log(
            &self.root,
            &format!("ev=turn.worker_exit sid={} {line}", self.sid),
        );
        if !self.finished {
            preferences_log(
                &self.root,
                &format!("ev=turn.worker_exit_unfinished sid={} {line}", self.sid),
            );
        }
    }
}
/// Test-only access for the `scenarios` harness (it lives outside this module, so it cannot reach `self.0`).
#[cfg(test)]
impl Runtime {
    pub(crate) fn scenario_db<R>(&self, f: impl FnOnce(&mut Database) -> R) -> R {
        f(&mut self.0.lock().unwrap().db)
    }
    pub(crate) fn scenario_record_dispatch(&self, sid: &str) -> Result<()> {
        self.record_dispatch(sid)
    }
    /// Register the session as running and drive `run_protocol` with `cmd` on a thread.
    pub(crate) fn scenario_run_protocol(
        &self,
        s: Session,
        a: Account,
        p: Project,
        prompt: String,
        cmd: std::process::Command,
    ) -> std::thread::JoinHandle<Result<()>> {
        let (tx, rx) = mpsc::channel();
        self.0.lock().unwrap().running.insert(s.id.clone(), tx);
        let runner = self.clone();
        std::thread::spawn(move || runner.run_protocol(&s, &a, &p, &prompt, rx, cmd))
    }
}
#[derive(Eq, Hash, PartialEq)]
struct SessionApproval {
    account: String,
    provider_session: String,
    kind: String,
}

enum Control {
    Cancel,
    Reply {
        frame: Value,
        grant: Option<SessionApproval>,
    },
    Steer(QueuedMessage, mpsc::Sender<Result<()>>),
    /// Stop one background sub-agent / task (Claude `stop_task` control request); the rest of the turn keeps running.
    StopTask {
        task_id: String,
        ack: mpsc::Sender<Result<()>>,
    },
    /// The owner switched the access mode while this turn runs (`Runtime::set_permission_mode`).
    PermissionMode(PermissionMode),
}
/// A steering message written to the Claude CLI without an interrupt that the CLI has not yet echoed back
/// (`isReplay`) as consumed. While any is outstanding, a `result` belongs to the turn that was already running.
struct QueuedSteer {
    /// uuid on the stdin frame; the CLI echoes it on the `isReplay` user frame.
    uuid: String,
    message_id: String,
    written: std::time::Instant,
    /// The turn that was running when this was written already produced its `result` without consuming it.
    result_deferred: Option<std::time::Instant>,
}
/// The Claude CLI deny reason sent for permission cards that are open when the user steers.
const STEER_DENY_REASON: &str = "The user sent new instructions while this request was waiting, so it was not approved. Read their new message and continue accordingly.";
fn steer_denied_permission(frame: &Value) -> Result<Value> {
    let mut reply = protocol::approval_response("claude", frame, false, &json!({}))?;
    reply["response"]["response"]["message"] = json!(STEER_DENY_REASON);
    Ok(reply)
}
/// Non-Codex steering waits for cancellation before sending a new prompt on the same pipe.
struct SteeringHandoff {
    message: QueuedMessage,
    ack: mpsc::Sender<Result<()>>,
    input: Value,
    started: std::time::Instant,
    interrupt_ack: bool,
    turn_ended: bool,
    /// `turn_ended` was guessed from `!claude_turn_active`, not from an observed result.
    inferred_idle: bool,
    ack_at: Option<std::time::Instant>,
    /// The interrupted turn's `result` was observed while the handoff was pending.
    result_seen: bool,
}
fn cancelled_permission(provider: &str, frame: &Value) -> Result<Value> {
    if is_acp(provider) {
        Ok(json!({"jsonrpc":"2.0","id":frame["id"],"result":{"outcome":{"outcome":"cancelled"}}}))
    } else {
        protocol::approval_response(provider, frame, false, &json!({}))
    }
}
/// Serializes every workspace write in this process (two stores on one root share one database).
static WRITE_LOCK: Mutex<()> = Mutex::new(());
/// Write the rows of `db` that differ from what is stored (`workspace_store`), in one transaction.
/// `durable` commits with `synchronous=FULL` (user mutations, receipts, shutdown, urgent flushes).
fn write_file(
    root: &Path,
    db: &Database,
    seq: u64,
    file: &Mutex<u64>,
    durable: bool,
) -> Result<()> {
    let _serial = WRITE_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let mut last = file.lock().unwrap();
    if seq < *last {
        return Ok(()); // a newer state already reached disk
    }
    let started = std::time::Instant::now();
    let stats = crate::workspace_store::handle(root)?.save(db, durable)?;
    *last = seq;
    let elapsed = started.elapsed();
    if elapsed > SLOW_WRITE_WARN {
        eprintln!(
            "WARN ev=workspace.slow_write duration_ms={} bytes={} rows={} seq={seq}",
            elapsed.as_millis(),
            stats.bytes,
            stats.rows
        );
    }
    Ok(())
}
/// Immediate, synchronous persistence for user mutations and state transitions.
/// One line per event to stderr and to `<root>/logs/preferences.log` (Finder launches lose stderr).
pub(crate) fn preferences_log(root: &Path, line: &str) {
    let line = format!(
        "{} pid={} {line}",
        crate::timing::wall_ms(),
        std::process::id()
    );
    eprintln!("{line}");
    let dir = root.join("logs");
    if fs::create_dir_all(&dir).is_err() {
        return;
    }
    let path = dir.join("preferences.log");
    if fs::metadata(&path)
        .map(|m| m.len() > 512 * 1024)
        .unwrap_or(false)
    {
        let _ = fs::rename(&path, dir.join("preferences.log.1"));
    }
    if let Ok(mut f) = fs::OpenOptions::new().create(true).append(true).open(path) {
        use std::io::Write;
        let _ = writeln!(f, "{line}");
    }
}
fn prefs_diag(p: &Preferences) -> String {
    format!(
        "policy={:?} last_selected={:?} last={:?}",
        p.new_thread_policy.map(|v| match v {
            NewThreadPolicy::LastSelected => "last_selected",
            NewThreadPolicy::Project => "project",
        }),
        p.last_selected,
        p.last
    )
}
fn write_db(inner: &Inner) -> Result<()> {
    let seq = inner.seq.fetch_add(1, Ordering::SeqCst) + 1;
    write_file(&inner.root, &inner.db, seq, &inner.file, true)?;
    inner.dirty.store(false, Ordering::SeqCst);
    Ok(())
}
/// Clone metadata under the lock, sharing transcript bodies with copy-on-write text,
/// then serialize and write with the lock released. Returns whether a write happened.
fn persist_if_dirty(store: &Store, durable: bool) -> bool {
    let (root, db, seq, file) = {
        let i = store.inner.lock().unwrap();
        if !i.dirty.swap(false, Ordering::SeqCst) {
            return false;
        }
        let seq = i.seq.fetch_add(1, Ordering::SeqCst) + 1;
        (i.root.clone(), i.db.clone(), seq, i.file.clone())
    };
    if let Err(e) = write_file(&root, &db, seq, &file, durable) {
        preferences_log(
            &root,
            &format!("ev=storage.persist_failed phase=background error={e:?}"),
        );
        store
            .inner
            .lock()
            .unwrap()
            .dirty
            .store(true, Ordering::SeqCst);
    } else {
        // Transcripts that were dirty are clean now: drop idle ones beyond the LRU bound.
        store.inner.lock().unwrap().evict_transcripts();
    }
    true
}
fn spawn_persister(store: Weak<Store>, signal: Arc<PersistSignal>) {
    std::thread::spawn(move || {
        let mut delay = PERSIST_INTERVAL;
        let mut last_write_end: Option<std::time::Instant> = None;
        loop {
            // Sleep for `delay`, but wake within ~100 ms of an urgent request.
            let deadline = std::time::Instant::now() + delay;
            loop {
                // Do not hold a strong reference while sleeping: dropping the runtime must drop the store.
                if store.strong_count() == 0 {
                    return;
                }
                if signal.urgent.load(Ordering::SeqCst) {
                    break;
                }
                let now = std::time::Instant::now();
                if now >= deadline {
                    break;
                }
                let guard = signal.lock.lock().unwrap_or_else(|e| e.into_inner());
                if signal.urgent.load(Ordering::SeqCst) {
                    break;
                }
                let wait = (deadline - now).min(Duration::from_millis(100));
                let _ = signal.wake.wait_timeout(guard, wait);
            }
            // An urgent request right after a write waits out the minimum gap; further urgent
            // requests arriving meanwhile are collected by the same single write.
            if signal.urgent.load(Ordering::SeqCst) {
                if let Some(end) = last_write_end {
                    let ready = end + URGENT_MIN_GAP;
                    while std::time::Instant::now() < ready {
                        if store.strong_count() == 0 {
                            return;
                        }
                        let left = ready.saturating_duration_since(std::time::Instant::now());
                        std::thread::sleep(left.min(Duration::from_millis(50)));
                    }
                }
            }
            let urgent = signal.urgent.swap(false, Ordering::SeqCst);
            let Some(store) = store.upgrade() else { return };
            let started = std::time::Instant::now();
            // Only a real write extends the delay; an idle check returns to the base interval.
            // A dirty flag set during a write stays set and triggers the next write.
            delay = if persist_if_dirty(&store, urgent) {
                last_write_end = Some(std::time::Instant::now());
                persist_backoff(started.elapsed())
            } else {
                PERSIST_INTERVAL
            };
        }
    });
}
pub(crate) fn private_dir(path: &Path) -> Result<()> {
    fs::create_dir_all(path).map_err(|e| e.to_string())?;
    #[cfg(unix)]
    fs::set_permissions(path, fs::Permissions::from_mode(0o700)).map_err(|e| e.to_string())?;
    Ok(())
}
fn is_acp(provider: &str) -> bool {
    crate::provider_capabilities::is_acp(provider)
}
fn executable(provider: &str) -> Result<PathBuf> {
    let name = crate::provider_capabilities::resolve(provider)?.executable;
    crate::platform::executable_in(name, crate::platform::cli_dirs())
        .ok_or_else(|| format!("Install {name} CLI before using this account."))
}
#[derive(Serialize)]
pub struct AgentInstallation {
    pub provider: String,
    pub path: Option<String>,
}
pub fn detect_agents() -> Vec<AgentInstallation> {
    [
        "codex",
        "claude",
        "antigravity",
        "grok",
        "ollama",
        "openrouter",
        "opencode",
        "cursor",
        "copilot",
        "gemini",
    ]
    .iter()
    .map(|provider| AgentInstallation {
        provider: provider.to_string(),
        path: executable(provider)
            .ok()
            .map(|p| p.to_string_lossy().into_owned()),
    })
    .collect()
}
const AUTH_ENV: &[&str] = &[
    "CLAUDE_SECURESTORAGE_CONFIG_DIR",
    "COPILOT_HOME",
    "COPILOT_GITHUB_TOKEN",
    "AGY_ADC_AUTH",
    "GEMINI_API_KEY",
    "GOOGLE_API_KEY",
    "GOOGLE_APPLICATION_CREDENTIALS",
    "GOOGLE_GENAI_USE_VERTEXAI",
    "XAI_API_KEY",
    "GROK_API_KEY",
    "OPENAI_API_KEY",
    "OPENAI_BASE_URL",
    "CODEX_API_KEY",
    "CODEX_ACCESS_TOKEN",
    "ANTHROPIC_API_KEY",
    "ANTHROPIC_AUTH_TOKEN",
    "ANTHROPIC_BASE_URL",
    "CLAUDE_CODE_OAUTH_TOKEN",
    "CLAUDE_CODE_USE_BEDROCK",
    "CLAUDE_CODE_USE_VERTEX",
    "CLAUDE_CODE_USE_FOUNDRY",
    "CLAUDECODE",
    "CLAUDE_CODE_ENTRYPOINT",
];
fn antigravity_supports_acp(help: &std::process::Output) -> bool {
    help.status.success()
        && [&help.stdout, &help.stderr]
            .iter()
            .any(|text| String::from_utf8_lossy(text).to_lowercase().contains("acp"))
}
pub(crate) fn command(account: &Account, root: &Path) -> Result<Command> {
    command_with_resolver(account, root, executable)
}

fn command_with_resolver(
    account: &Account,
    root: &Path,
    resolve: impl Fn(&str) -> Result<PathBuf>,
) -> Result<Command> {
    let home = account
        .config_home
        .clone()
        .unwrap_or_else(|| root.join("accounts").join(&account.id));
    if account.config_home.is_none() {
        private_dir(&home)?;
    }
    let mut cmd = crate::platform::quiet_command(resolve(&account.provider)?);
    for key in AUTH_ENV {
        cmd.env_remove(key);
    }
    if account.provider == "ollama" {
        cmd.args(["--setting-sources", ""])
            .env("CLAUDE_CONFIG_DIR", root.join("accounts").join(&account.id))
            .env("ANTHROPIC_API_KEY", "")
            .env("ANTHROPIC_BASE_URL", crate::models::OLLAMA_URL)
            .env("ANTHROPIC_AUTH_TOKEN", "ollama")
            .env("CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC", "1");
    } else if account.provider == crate::openrouter::PROVIDER {
        // Claude Code against OpenRouter's Anthropic-compatible gateway. No key: fail, never reroute.
        let key = crate::openrouter::stored_key(root)?.ok_or(crate::openrouter::MISSING_KEY)?;
        cmd.args(["--setting-sources", ""])
            .env("CLAUDE_CONFIG_DIR", root.join("accounts").join(&account.id))
            .env("ANTHROPIC_API_KEY", "")
            .env("ANTHROPIC_BASE_URL", crate::openrouter::ANTHROPIC_BASE)
            .env("ANTHROPIC_AUTH_TOKEN", key)
            .env("CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC", "1");
    } else if matches!(account.provider.as_str(), "opencode" | "cursor" | "copilot") {
        if account.config_home.is_none() {
            return Err("This harness uses its shared CLI configuration. Connect the current CLI in Accounts.".into());
        }
    } else if account.provider == "antigravity" {
        if account.config_home.is_none() {
            return Err("Antigravity uses the shared CLI sign-in. Connect it in Accounts.".into());
        }
        let help = crate::platform::quiet_command(resolve("antigravity")?)
            .args(["acp", "--help"])
            .output()
            .map_err(|e| e.to_string())?;
        if !antigravity_supports_acp(&help) {
            return Err(
                "Update Antigravity CLI to a version supporting agy acp, then scan again.".into(),
            );
        }
    } else if account.provider == "claude"
        && account.config_home.is_some()
        && account.claude_default_config
    {
        // Setting even the default directory changes Claude's Keychain namespace.
        // A shared default login must keep the variable absent, including after
        // restoring the connection in a process with a different environment.
        cmd.env_remove("CLAUDE_CONFIG_DIR");
    } else {
        cmd.env(
            match account.provider.as_str() {
                "codex" => "CODEX_HOME",
                "claude" => "CLAUDE_CONFIG_DIR",
                "gemini" => "GEMINI_CLI_HOME",
                "grok" => "GROK_HOME",
                _ => return Err("Unsupported provider".into()),
            },
            &home,
        );
    }
    if account.provider == "codex" && account.config_home.is_none() {
        cmd.args(["-c", "cli_auth_credentials_store=\"file\""]);
    }
    // GUI applications do not inherit the user's interactive shell PATH.
    cmd.env("PATH", crate::platform::cli_path()?);
    #[cfg(unix)]
    cmd.process_group(0);
    Ok(cmd)
}

/// Every model Claude Code may pick on its own (aliases, background calls, subagents) is the chosen slug,
/// so nothing else is called or billed through the user's OpenRouter key.
fn pin_openrouter_models(cmd: &mut Command, slug: &str) {
    for k in [
        "ANTHROPIC_DEFAULT_OPUS_MODEL",
        "ANTHROPIC_DEFAULT_SONNET_MODEL",
        "ANTHROPIC_DEFAULT_HAIKU_MODEL",
        "CLAUDE_CODE_SUBAGENT_MODEL",
    ] {
        cmd.env(k, slug);
    }
}
/// OpenRouter has no default model: the user picks one. No catalog lookup at launch.
fn openrouter_model(model: Option<String>) -> Result<String> {
    model
        .map(|m| m.trim().to_owned())
        .filter(|m| !m.is_empty())
        .ok_or_else(|| crate::openrouter::MISSING_MODEL.to_owned())
}

static AUTH_EXPIRED: std::sync::OnceLock<std::sync::Mutex<std::collections::HashSet<String>>> =
    std::sync::OnceLock::new();
/// Shared "sign-in expired" marks, set by usage reads and thread runs that hit an auth error.
fn set_auth_expired(account: &str, expired: bool) {
    let mut set = AUTH_EXPIRED.get_or_init(Default::default).lock().unwrap();
    if expired {
        set.insert(account.to_string());
    } else {
        set.remove(account);
    }
}
pub fn auth_expired_accounts() -> Vec<String> {
    AUTH_EXPIRED
        .get_or_init(Default::default)
        .lock()
        .unwrap()
        .iter()
        .cloned()
        .collect()
}
fn check_auth(c: Command, provider: &str) -> Result<bool> {
    check_auth_with_timeout(c, provider, Duration::from_secs(10))
}

fn check_auth_with_timeout(mut c: Command, provider: &str, timeout: Duration) -> Result<bool> {
    if provider == "ollama" {
        return crate::models::ollama().map(|_| true);
    }
    // command() already refused to build without a stored key; no network check here.
    if provider == crate::openrouter::PROVIDER {
        return Ok(true);
    }
    if matches!(provider, "antigravity" | "opencode" | "cursor" | "copilot") {
        return crate::acp::verify_cached(c, provider);
    }
    if provider == "grok" {
        return crate::acp::verify_grok(c);
    }
    if provider == "gemini" {
        let home = c
            .get_envs()
            .find(|(k, _)| *k == "GEMINI_CLI_HOME")
            .and_then(|(_, v)| v)
            .ok_or("Missing Gemini profile")?;
        return Ok(Path::new(home).join(".gemini/oauth_creds.json").is_file());
    }
    if provider == "codex" {
        c.args(["login", "status"]);
    } else {
        c.args(["auth", "status"]);
    }
    c.stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null());
    #[cfg(windows)]
    let (mut child, job) = crate::windows_process::spawn(&mut c).map_err(|e| e.to_string())?;
    #[cfg(not(windows))]
    let mut child = c.spawn().map_err(|e| e.to_string())?;
    let deadline = std::time::Instant::now() + timeout;
    loop {
        if let Some(status) = child.try_wait().map_err(|e| e.to_string())? {
            return Ok(status.success());
        }
        if std::time::Instant::now() >= deadline {
            break;
        }
        std::thread::sleep(Duration::from_millis(100));
    }
    #[cfg(windows)]
    drop(job);
    terminate(&mut child);
    let name = if provider == "codex" {
        "Codex"
    } else {
        "Claude Code"
    };
    Err(format!("{name} sign-in check timed out after {} seconds. The CLI did not respond, so your sign-in status is unknown. Open Accounts and check the connection. If it keeps timing out, update the {name} CLI and check its sign-in in Terminal, then try your message again.", timeout.as_secs()))
}

fn local_account(provider: &str) -> Result<Account> {
    local_account_from_env(provider, |key| std::env::var_os(key))
}
fn local_account_from_env(
    provider: &str,
    get_env: impl Fn(&str) -> Option<std::ffi::OsString>,
) -> Result<Account> {
    let (env, folder) = match provider {
        "codex" => ("CODEX_HOME", ".codex"),
        "claude" => ("CLAUDE_CONFIG_DIR", ".claude"),
        "gemini" => ("GEMINI_CLI_HOME", ""),
        "ollama" | "antigravity" | "opencode" | "cursor" | "copilot" => ("HOME", ""),
        "grok" => ("GROK_HOME", ".grok"),
        _ => return Err("Unsupported agent".into()),
    };
    let override_home = get_env(env).map(PathBuf::from);
    let claude_default_config = provider == "claude" && override_home.is_none();
    let home = override_home
        .clone()
        .or_else(|| crate::platform::home_from_env(&get_env).map(|h| h.join(folder)))
        .ok_or("Cannot locate CLI configuration")?;
    let resolved = fs::canonicalize(&home).map_err(|_| "No existing CLI configuration found")?;
    if !resolved.is_dir() {
        return Err("CLI configuration is not a directory".into());
    }
    Ok(Account {
        id: id(),
        name: if provider == "ollama" {
            "Ollama"
        } else {
            "Existing CLI sign-in"
        }
        .into(),
        provider: provider.into(),
        color: "#8ec6a2".into(),
        // Claude also keys authentication by the exact explicit directory value.
        config_home: Some(if provider == "claude" && override_home.is_some() {
            home
        } else {
            resolved
        }),
        claude_default_config,
    })
}
#[derive(Serialize)]
pub struct ExistingSignIn {
    pub provider: String,
    pub signed_in: bool,
    pub error: Option<String>,
}
pub fn detect_existing_sign_ins() -> Vec<ExistingSignIn> {
    [
        "codex",
        "claude",
        "antigravity",
        "grok",
        "ollama",
        "opencode",
        "cursor",
        "copilot",
    ]
    .iter()
    .map(|provider| {
        if matches!(*provider, "antigravity" | "opencode" | "cursor" | "copilot") {
            return ExistingSignIn {
                provider: provider.to_string(),
                signed_in: false,
                error: None,
            };
        }
        let result =
            local_account(provider).and_then(|a| check_auth(command(&a, Path::new(""))?, provider));
        ExistingSignIn {
            provider: provider.to_string(),
            signed_in: matches!(result, Ok(true)),
            error: result.err(),
        }
    })
    .collect()
}
/// Test seam: canned `account_usage` results keyed by account id, so no provider CLI is ever run.
#[cfg(test)]
pub(crate) mod test_usage {
    use std::{
        collections::HashMap,
        sync::{Mutex, OnceLock},
    };
    type Fake = Result<crate::usage::AccountUsage, String>;
    static FAKES: OnceLock<Mutex<HashMap<String, Fake>>> = OnceLock::new();
    pub fn set(account: &str, result: Fake) {
        FAKES
            .get_or_init(Default::default)
            .lock()
            .unwrap()
            .insert(account.into(), result);
    }
    pub fn get(account: &str) -> Option<Fake> {
        FAKES
            .get_or_init(Default::default)
            .lock()
            .unwrap()
            .get(account)
            .cloned()
    }
    pub fn used(windows: &[(&str, f64)]) -> Fake {
        Ok(crate::usage::AccountUsage {
            windows: windows
                .iter()
                .map(|(label, used)| crate::usage::UsageWindow {
                    label: (*label).into(),
                    window: "weekly".into(),
                    used_percent: *used,
                    resets_at: None,
                })
                .collect(),
            plan: None,
            checked_at: 0,
            reset_credits: None,
        })
    }
}
/// Lowercased model (or, for a Freddai level, the provider family it maps to) that decides which
/// model-scoped usage windows apply to a sequence entry. Level families come from the pure mapping
/// table, so no provider catalog call is needed; empty means only unscoped windows apply.
fn schedule_entry_scope(
    db: &Database,
    provider: &str,
    project_model: Option<&str>,
    entry: &crate::schedules::ScheduleModel,
) -> String {
    let model = entry
        .model
        .clone()
        .filter(|m| !m.is_empty())
        .or_else(|| project_model.map(str::to_owned));
    usage_scope(
        &db.preferences.model_configuration,
        provider,
        model.as_deref(),
    )
}
/// Lowercased model (or, for a Freddai level, the provider family it maps to on `provider`) whose
/// usage windows apply to a task; empty when unknown (only unscoped windows then apply).
pub(crate) fn usage_scope(
    config: &crate::model_levels::Configuration,
    provider: &str,
    model: Option<&str>,
) -> String {
    let model = model
        .map(str::to_owned)
        .filter(|m| !m.is_empty() && m != "latest");
    let scope = match crate::model_levels::level(model.as_deref()) {
        Ok(Some(level)) => crate::model_levels::mapping(config, provider, level).family,
        _ => model.unwrap_or_default(),
    };
    scope.to_lowercase()
}
/// One candidate's usage reading for task-agent picking, from a (live or cached) read of its usage.
/// Windows are narrowed to the model the task will run on; a missing read is `Unknown`, a signed-out account `AuthExpired`.
pub(crate) fn task_candidate(
    db_accounts: &[Account],
    config: &crate::model_levels::Configuration,
    id: &str,
    model: Option<&str>,
    usage: Option<Result<crate::usage::AccountUsage>>,
    auth_expired: &[String],
) -> crate::task_agents::Candidate {
    use crate::task_agents::{Candidate, Reading};
    let account = db_accounts.iter().find(|a| a.id == id);
    let label = account.map_or_else(|| id.to_owned(), |a| a.name.clone());
    let provider = account.map(|a| a.provider.as_str()).unwrap_or("");
    let reading = if auth_expired.iter().any(|a| a == id) {
        Reading::AuthExpired
    } else {
        match usage {
            None => Reading::Unknown("no recent usage reading".into()),
            Some(Err(e)) if crate::usage::is_auth_error(&e) => Reading::AuthExpired,
            Some(Err(e)) => Reading::Unknown(e),
            Some(Ok(u)) => {
                let scope = usage_scope(config, provider, model);
                let windows: Vec<_> = crate::schedules::applicable_windows(&u.windows, &scope)
                    .into_iter()
                    .cloned()
                    .collect();
                if windows.is_empty() {
                    Reading::Unknown(format!("no usage window applies to model {scope:?}"))
                } else {
                    Reading::Known(windows)
                }
            }
        }
    };
    Candidate { label, reading }
}
/// Last usage read per (workspace, account), filled by every `account_usage` call so turns that must never block can still decide.
type UsageCache =
    Mutex<HashMap<(PathBuf, String), (std::time::Instant, Result<crate::usage::AccountUsage>)>>;
static USAGE_CACHE: std::sync::OnceLock<UsageCache> = std::sync::OnceLock::new();
static USAGE_REFRESHING: std::sync::OnceLock<Mutex<HashSet<(PathBuf, String)>>> =
    std::sync::OnceLock::new();
/// Cached readings older than this are not used for decisions.
const USAGE_CACHE_MAX_AGE: Duration = Duration::from_secs(600);
/// Cached readings older than this trigger a background refresh.
const USAGE_CACHE_REFRESH_AGE: Duration = Duration::from_secs(300);
/// Master Chief and project managers run every turn at the user's `chief` level when one is set; the stored thread/project model is left alone.
fn chief_turn_model(
    routing: &crate::model_levels::TaskRouting,
    project: &Project,
    thread: &str,
    root: &Path,
) -> Option<String> {
    let level = crate::model_levels::chief_level(routing).filter(|_| project.is_chief())?;
    preferences_log(
        root,
        &format!("ev=task_routing.chief_level thread={thread} level={level}"),
    );
    Some(format!("freddai-level:{level}"))
}
pub fn resolve(db: &Database, project: &Project, explicit: Option<String>) -> Result<String> {
    let exists = |id: &String| db.accounts.iter().any(|a| &a.id == id);
    let chosen = explicit
        .or_else(|| {
            if matches!(
                db.preferences.new_thread_policy,
                None | Some(NewThreadPolicy::LastSelected)
            ) {
                if let Some(account) = db
                    .preferences
                    .last_selected
                    .as_ref()
                    .filter(|id| exists(id))
                {
                    return Some(account.clone());
                }
            }
            match project.policy.as_str() {
                "fixed" => project.account.clone(),
                "last" => project.last.clone().or_else(|| global(db)),
                _ => global(db),
            }
        })
        .ok_or("Choose an agent account in New thread or Settings.")?;
    if !exists(&chosen) {
        return Err("The selected account no longer exists. Choose another explicitly.".into());
    }
    Ok(chosen)
}
/// Account used when nothing more specific applies: the user's last pick, else the last
/// successful interactive launch, else the first account. Never a stored "global default".
fn global(db: &Database) -> Option<String> {
    let exists = |id: &&String| db.accounts.iter().any(|a| &a.id == *id);
    db.preferences
        .last_selected
        .as_ref()
        .filter(exists)
        .or_else(|| db.preferences.last.as_ref().filter(exists))
        .cloned()
        .or_else(|| db.accounts.first().map(|a| a.id.clone()))
}
impl Runtime {
    pub fn open(root: PathBuf) -> Result<Self> {
        private_dir(&root)?;
        // Boards were called Pages: rename the old storage directory once. The outcome is a named `ev=boards.*` event and
        // a failure also makes every board call fail loudly (see `boards::read_index`), so it is not fatal for startup.
        let _ = crate::boards::migrate_storage(&root);
        // Imports a legacy workspace.json once; any storage failure is a named error, never an
        // empty workspace.
        crate::scout_log::set_root(&root);
        let (mut db, storage) = crate::workspace_store::open(&root)?;
        let mut restart_interrupted: Vec<String> = vec![];
        let mut carry_candidates: Vec<String> = vec![];
        for s in &mut db.sessions {
            for attempt in &mut s.executions {
                attempt.recover(now());
            }
            // Legacy messages have no timestamps. Freeze their existing recency once.
            s.last_user_message_at.get_or_insert(s.updated);
            if ["running", "waiting", "starting"].contains(&s.status.as_str()) {
                s.status = "interrupted".into();
                // An unanswered card is decided below (carried over, or dropped with a visible line).
                let stopped_by_user = s
                    .executions
                    .last()
                    .is_some_and(|a| a.stop_cause.as_deref() == Some("user"));
                if s.pending.is_some() && !stopped_by_user {
                    carry_candidates.push(s.id.clone());
                } else {
                    s.pending = None;
                }
                if !s
                    .executions
                    .last()
                    .is_some_and(|a| a.stop_cause.as_deref() == Some("user"))
                {
                    restart_interrupted.push(s.id.clone());
                }
                let user_stopped = s
                    .executions
                    .last()
                    .is_some_and(|a| a.stop_cause.as_deref() == Some("user"));
                crate::background_tasks::mark_interrupted(
                    &mut s.tasks,
                    if user_stopped {
                        "Stopped by the user."
                    } else {
                        "Freddai closed while this sub-agent was running."
                    },
                );
                s.error = if user_stopped {
                    None
                } else {
                    Some("Freddai closed during this turn. Inspect changes before resuming.".into())
                };
            }
        }
        for queue in &mut db.queues {
            // Completed turns have no uncertain work to inspect. Preserve their FIFO intent
            // across idle host upgrades; interrupted/failed/missing threads still require resume.
            if queue.messages.is_empty() {
                continue;
            }
            let session = db.sessions.iter().find(|s| s.id == queue.session);
            let gone = session
                .is_none_or(|s| s.archived || s.deleted_at.is_some() || s.status == "archived");
            let host_stopped = session.is_some_and(|s| {
                s.executions.last().is_some_and(|a| {
                    matches!(
                        a.stop_cause.as_deref(),
                        Some("host_upgrade" | "host_shutdown")
                    )
                })
            });
            if gone {
                queue.pause(&root, "thread_action");
            } else if queue.error.is_some() {
                queue.pause(&root, "launch_error");
            } else if queue.paused && queue.pause_reason.is_none() && host_stopped {
                // Legacy queue (no reason recorded) whose turn was ended by an upgrade or quit.
                queue.pause_reason = Some("host_restart".into());
            }
            if queue.paused {
                if queue.pause_reason.as_deref() == Some("host_restart") {
                    queue.resume(&root, "auto_host_restart");
                }
                continue;
            }
            // Not paused: the turn either finished, was interrupted by this restart (the
            // queue is still wanted), or failed / ended unexpectedly (user must look).
            let status = session.map(|s| s.status.as_str()).unwrap_or("");
            if status == "failed" {
                queue.pause(&root, "turn_failed");
            } else if status == "interrupted"
                && !host_stopped
                && !restart_interrupted.contains(&queue.session)
            {
                queue.pause(&root, "turn_failed");
            }
        }
        // Inline media in old tool output is stripped once by the storage import/migration
        // (`workspace_store::sanitize`); transcripts are not loaded here (lazy, see `load_transcript`).
        preferences_log(
            &root,
            &format!(
                "preferences.load path={} {}",
                root.join(crate::workspace_store::DB_FILE).display(),
                prefs_diag(&db.preferences)
            ),
        );
        let changes = Arc::new(Changes {
            revision: Mutex::new(1),
            changed: Default::default(),
        });
        let mut inner = Inner {
            root,
            changes: changes.clone(),
            db,
            running: HashMap::new(),
            shutting_down: false,
            revision: 1,
            floor: 1,
            session_rev: HashMap::new(),
            message_rev: HashMap::new(),
            dirty: AtomicBool::new(false),
            seq: AtomicU64::new(0),
            file: Arc::new(Mutex::new(0)),
            storage,
            lru: HashMap::new(),
            lru_clock: 0,
            client_open: HashMap::new(),
            session_allow: HashMap::new(),
        };
        inner.restore_carried_requests(&carry_candidates)?;
        write_db(&inner)?;
        let store = Arc::new(Store {
            inner: Mutex::new(inner),
            boot_id: format!("{:x}-{:x}", crate::timing::wall_ms(), std::process::id()),
            changes,
            signal: Arc::default(),
        });
        spawn_persister(Arc::downgrade(&store), store.signal.clone());
        Ok(Self(store, Default::default()))
    }
    /// Clone the database under the lock and write it with the lock released.
    pub fn persist_now(&self) -> Result<()> {
        self.0.persist_now()
    }
    /// Synchronously write any unsaved state (shutdown, upgrade, tests).
    pub fn flush(&self) -> Result<()> {
        self.0.persist_now()
    }
    pub fn prepare_upgrade(&self) -> Result<()> {
        // Do not enter shutdown between a FIFO candidate check and its launch.
        let _guard = QUEUE_LOCK.lock().unwrap();
        let mut i = self.0.lock().unwrap();
        if !i.running.is_empty()
            || i.db.accounts.iter().any(|a| self.1.pending(&a.id))
            || i.db.schedules.iter().any(|schedule| {
                schedule.id == crate::proactive_review::SCHEDULE_ID
                    && schedule.runs.iter().any(|run| {
                        !run.finished && matches!(run.state.as_str(), "dispatching" | "running")
                    })
            })
        {
            return Err(
                "Background work is active. Stop or finish it before upgrading the host.".into(),
            );
        }
        i.shutting_down = true;
        write_db(&i)
    }
    /// Forced upgrade: cancel every running turn the way a user Stop does (queues paused, provider
    /// session ids kept so a new message resumes), wait for supervisors to reap their processes,
    /// leave a visible note on each interrupted thread, persist, then refuse new work.
    /// Returns the number of interrupted threads. Fails loudly if work does not stop in time.
    pub fn force_upgrade(&self) -> Result<usize> {
        self.1.stop_all();
        let active: Vec<String> = {
            let _guard = QUEUE_LOCK.lock().unwrap();
            let mut i = self.0.lock().unwrap();
            let root = i.root.clone();
            for q in &mut i.db.queues {
                q.pause(&root, "host_restart");
            }
            let ids = i.running.keys().cloned().collect();
            for session in &mut i.db.sessions {
                Self::record_stop(session, "host_upgrade");
            }
            write_db(&i)?;
            let lost: Vec<String> = i
                .running
                .iter()
                .filter(|(_, tx)| tx.send(Control::Cancel).is_err())
                .map(|(id, _)| id.clone())
                .collect();
            drop(i);
            for sid in &lost {
                self.recover_lost_turn(
                    sid,
                    "turn.lost_on_stop",
                    "force_upgrade",
                    "interrupted",
                    None,
                );
            }
            ids
        };
        for tick in 0..240 {
            if self.0.lock().unwrap().running.is_empty() {
                break;
            }
            std::thread::sleep(Duration::from_millis(50));
            // About every second: a worker may have died mid-wait; re-cancel and recover the dead.
            if tick % 20 == 19 {
                let lost: Vec<String> = {
                    let i = self.0.lock().unwrap();
                    i.running
                        .iter()
                        .filter(|(_, tx)| tx.send(Control::Cancel).is_err())
                        .map(|(id, _)| id.clone())
                        .collect()
                };
                for sid in &lost {
                    self.recover_lost_turn(
                        sid,
                        "turn.lost_on_stop",
                        "force_upgrade_wait",
                        "interrupted",
                        None,
                    );
                }
            }
        }
        let mut i = self.0.lock().unwrap();
        if !i.running.is_empty() {
            let mut remaining: Vec<String> = i
                .running
                .keys()
                .map(|k| k.chars().take(8).collect())
                .collect();
            remaining.sort();
            let root = i.root.clone();
            preferences_log(
                &root,
                &format!("ev=host.restart_timeout remaining={}", remaining.join(",")),
            );
            return Err(format!(
                "Running threads did not stop in time ({}: {}); the host was not restarted.",
                remaining.len(),
                remaining.join(", ")
            ));
        }
        let mut count = 0;
        for s in i.db.sessions.iter_mut().filter(|s| {
            active.contains(&s.id)
                || ["running", "waiting", "starting"].contains(&s.status.as_str())
        }) {
            s.status = "interrupted".into();
            crate::background_tasks::mark_interrupted(
                &mut s.tasks,
                "Interrupted by a Freddai update.",
            );
            // A card carried over by the turn's cancellation stays for the next host.
            if crate::carried_request::is_carried(s.pending.as_ref()) {
                s.error = Some(CARRIED_ERROR.into());
            } else {
                s.pending = None;
                s.error = Some(
                    "Interrupted by a Freddai update. Inspect changes, then send a message to resume."
                        .into(),
                );
            }
            count += 1;
        }
        i.shutting_down = true;
        write_db(&i)?;
        Ok(count)
    }
    pub fn boot_id(&self) -> &str {
        &self.0.boot_id
    }
    /// Wakes `wait_for_change` waiters for state that lives outside the database (queued vault fills and browser
    /// requests are files the desktop worker polls). Bumps the revision without marking any session changed or the
    /// database dirty, so snapshots stay incremental and nothing is persisted.
    pub(crate) fn publish_external_change(&self) {
        let mut i = self.0.lock().unwrap();
        i.g.revision += 1;
        let revision = i.g.revision;
        i.g.changes.publish(revision);
    }
    pub fn revision(&self) -> u64 {
        self.0.lock().unwrap().revision
    }
    /// Block until the revision differs from `after_revision` (or `boot_id` is not this host's), at most `timeout`.
    /// Returns `(current revision, changed)`. Never holds the runtime lock while waiting, so any in-host thread
    /// (change push, awake, routine notifications) can use it.
    pub fn wait_for_change(
        &self,
        boot_id: Option<&str>,
        after_revision: u64,
        timeout: std::time::Duration,
    ) -> (u64, bool) {
        let foreign = boot_id != Some(self.0.boot_id.as_str());
        let deadline = std::time::Instant::now() + timeout;
        let mut seen = self
            .0
            .changes
            .revision
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        loop {
            if foreign || *seen != after_revision {
                return (*seen, true);
            }
            let now = std::time::Instant::now();
            if now >= deadline {
                return (*seen, false);
            }
            seen = self
                .0
                .changes
                .changed
                .wait_timeout(seen, deadline - now)
                .unwrap_or_else(|e| e.into_inner())
                .0;
        }
    }
    /// Incremental snapshot for the desktop poller. Returns the JSON reply plus
    /// (lock_wait_ms, lock_held_ms, sessions_sent, sessions_total).
    ///
    /// * same boot id and revision: `{revision, hostId, unchanged: true}`
    /// * same boot id, older revision: `full: false`, `sessionIds` for every session in order,
    ///   `sessions` only for those changed since, plus every other Database field in full
    /// * unknown revision (0), other boot id, or a revision from the future: `full: true`, all sessions
    pub fn snapshot_since(
        &self,
        revision: u64,
        host_id: Option<&str>,
    ) -> (Value, f64, f64, usize, usize) {
        self.snapshot_since_with_messages(revision, host_id, false)
    }
    /// Message-level deltas are opt-in so older clients still receive complete sessions.
    pub fn snapshot_since_with_messages(
        &self,
        revision: u64,
        host_id: Option<&str>,
        message_deltas: bool,
    ) -> (Value, f64, f64, usize, usize) {
        self.snapshot_since_options(revision, host_id, message_deltas, None, None)
    }
    /// Scoped desktop snapshot. `open`: threads whose transcript the client shows. `have`: the open
    /// threads whose complete message list the client already holds (its base for message deltas).
    /// An open thread missing from `have` is always sent with every message, whatever the revision,
    /// so a client opening a thread never depends on the host remembering what it sent before.
    /// `have == None` (older clients): every open thread is assumed held, except one whose
    /// transcript this request had to load from storage, which is sent in full.
    pub fn snapshot_for_desktop(
        &self,
        revision: u64,
        host_id: Option<&str>,
        open: &[String],
        have: Option<&[String]>,
    ) -> (Value, f64, f64, usize, usize) {
        self.snapshot_since_options(revision, host_id, true, Some(open), have)
    }
    fn snapshot_since_options(
        &self,
        revision: u64,
        host_id: Option<&str>,
        message_deltas: bool,
        open: Option<&[String]>,
        have: Option<&[String]>,
    ) -> (Value, f64, f64, usize, usize) {
        let t0 = std::time::Instant::now();
        let mut guard = self.0.lock().unwrap();
        let wait = crate::timing::ms(t0);
        let t1 = std::time::Instant::now();
        // Open threads this reply must carry in full (no message delta, even if unchanged since `revision`).
        let mut whole: Vec<String> = Vec::new();
        if let Some(ids) = open {
            // Open threads keep their transcript loaded (lazy load on first open).
            guard.g.mark_client_open(ids);
            for id in ids {
                let was_loaded = guard
                    .db
                    .sessions
                    .iter()
                    .find(|s| &s.id == id)
                    .map(|s| s.messages_loaded);
                if let Err(e) = guard.g.load_transcript(id) {
                    preferences_log(
                        &guard.root,
                        &format!("ev=storage.load_failed phase=snapshot thread={id} error={e:?}"),
                    );
                    crate::timing::log(
                        "host",
                        format_args!(
                            "ev=storage.load_failed phase=snapshot thread={id} error={e:?}"
                        ),
                    );
                    continue;
                }
                let loaded_now = was_loaded == Some(false);
                if loaded_now {
                    // Loading is not a content change, but every client at an older revision that
                    // shows this thread must receive it: mark the session changed (not the database dirty).
                    guard.g.revision += 1;
                    let rev = guard.g.revision;
                    guard.g.changes.publish(rev);
                    guard.g.session_rev.insert(id.clone(), rev);
                }
                if was_loaded.is_some() && (loaded_now || have.is_some_and(|h| !h.contains(id))) {
                    whole.push(id.clone());
                }
            }
        }
        let current = guard.revision;
        let same_host = host_id == Some(self.0.boot_id.as_str());
        if same_host && revision == current && whole.is_empty() {
            let held = crate::timing::ms(t1);
            return (
                json!({"revision":current,"hostId":self.0.boot_id,"unchanged":true}),
                wait,
                held,
                0,
                guard.db.sessions.len(),
            );
        }
        let full = !same_host || revision == 0 || revision > current;
        let total = guard.db.sessions.iter().filter(|s| !is_hidden(s)).count();
        let ids: Vec<String> = guard
            .db
            .sessions
            .iter()
            .filter(|s| !is_hidden(s))
            .map(|s| s.id.clone())
            .collect();
        let mut message_ids = HashMap::<String, Vec<String>>::new();
        let sessions: Vec<Session> = guard
            .db
            .sessions
            .iter()
            .filter(|s| !is_hidden(s))
            .filter(|s| {
                full || whole.contains(&s.id)
                    || guard
                        .floor
                        .max(guard.session_rev.get(&s.id).copied().unwrap_or(0))
                        > revision
            })
            .map(|s| {
                let mut copy = with_fresh_summary(s);
                // A message delta only applies on top of messages the client holds.
                let base_held =
                    open.is_none_or(|ids| ids.contains(&s.id)) && !whole.contains(&s.id);
                if message_deltas && !full && guard.floor <= revision && base_held {
                    message_ids.insert(
                        s.id.clone(),
                        s.messages.iter().map(|m| m.id.clone()).collect(),
                    );
                    let changed = guard.message_rev.get(&s.id);
                    copy.messages.retain(|m| {
                        changed
                            .and_then(|revs| revs.get(&m.id))
                            .copied()
                            .unwrap_or(0)
                            > revision
                    });
                }
                copy
            })
            .collect();
        let rest = (
            guard.db.queues.clone(),
            guard.db.accounts.clone(),
            guard.db.projects.clone(),
            guard.db.preferences.clone(),
            guard.db.schedules.clone(),
        );
        let held = crate::timing::ms(t1);
        let root = guard.root.clone();
        drop(guard);
        let sent = sessions.len();
        let sessions: Vec<Value> = sessions
            .into_iter()
            .map(|s| match open {
                Some(ids) => {
                    let loaded = ids.contains(&s.id);
                    crate::desktop_snapshot::session_value(s, loaded)
                }
                None => json!(s),
            })
            .collect();
        let mut value = json!({
            "revision": current,
            "hostId": self.0.boot_id,
            "full": full,
            "sessionIds": ids,
            "queues": rest.0,
            "accounts": accounts_value(&root, &rest.1),
            "projects": rest.2,
            "preferences": rest.3,
            "schedules": rest.4,
        });
        value["sessions"] = Value::Array(sessions);
        if open.is_some() {
            value["desktopProjection"] = json!(true);
        }
        if !message_ids.is_empty() {
            value["messageIds"] = json!(message_ids);
        }
        (value, wait, held, sent, total)
    }
    /// Companion summaries and one bounded transcript, compacted before host serialization.
    pub fn companion_snapshot(&self, thread: Option<&str>) -> Result<Value> {
        let mut guard = self.0.lock().unwrap();
        if let Some(id) = thread {
            guard.g.mark_client_open(&[id.to_string()]);
            guard.g.load_transcript(id)?;
        }
        let mut page = None;
        let mut db = Database {
            sessions: Vec::with_capacity(guard.db.sessions.len()),
            queues: guard.db.queues.clone(),
            accounts: guard.db.accounts.clone(),
            projects: guard.db.projects.clone(),
            preferences: guard.db.preferences.clone(),
            schedules: guard.db.schedules.clone(),
        };
        for s in &guard.db.sessions {
            if Some(s.id.as_str()) == thread {
                page = Some(crate::desktop_snapshot::history_page(s, None)?);
            }
            let mut copy = Session {
                messages: Vec::new(),
                ..with_fresh_summary(s)
            };
            copy.messages_loaded = s.messages_loaded;
            db.sessions.push(copy);
        }
        drop(guard);
        let mut value = json!(db);
        value["historyPage"] = json!(page);
        Ok(value)
    }
    /// `(message id, role, text)` of a live thread, for host-side verification of memory sources.
    pub fn thread_messages(
        &self,
        thread: &str,
    ) -> Option<Vec<(String, String, String, Option<String>)>> {
        let mut guard = self.0.lock().unwrap();
        if let Err(e) = guard.g.load_transcript(thread) {
            preferences_log(
                &guard.root,
                &format!(
                    "ev=storage.load_failed phase=thread_messages thread={thread} error={e:?}"
                ),
            );
            return None;
        }
        let session = guard
            .db
            .sessions
            .iter()
            .find(|s| s.id == thread && s.deleted_at.is_none())?;
        Some(
            session
                .messages
                .iter()
                .map(|m| {
                    (
                        m.id.clone(),
                        m.role.clone(),
                        m.text.to_string(),
                        m.origin.clone(),
                    )
                })
                .collect(),
        )
    }
    pub fn thread_history(&self, thread: &str, before: Option<&str>) -> Result<Value> {
        let mut guard = self.0.lock().unwrap();
        guard.g.mark_client_open(&[thread.to_string()]);
        guard.g.load_transcript(thread)?;
        let session = guard
            .db
            .sessions
            .iter()
            .find(|s| s.id == thread && !s.archived && s.deleted_at.is_none())
            .ok_or("Thread unavailable")?;
        crate::desktop_snapshot::history_page(session, before)
    }
    fn thread_file_db(&self, thread: &str) -> Result<Database> {
        let mut guard = self.0.lock().unwrap();
        guard.g.load_transcript(thread)?;
        let session = guard
            .db
            .sessions
            .iter()
            .find(|s| s.id == thread)
            .ok_or("Thread unavailable")?
            .clone();
        let projects = guard
            .db
            .projects
            .iter()
            .filter(|p| p.id == session.project)
            .cloned()
            .collect();
        Ok(Database {
            sessions: vec![session],
            projects,
            ..Default::default()
        })
    }
    pub fn generated_file(
        &self,
        thread: &str,
        href: &str,
        offset: u64,
        length: Option<u64>,
    ) -> Result<Value> {
        let db = self.thread_file_db(thread)?;
        crate::generated_files::chunk(&db, thread, href, offset, length)
    }
    pub fn markdown_file_read(
        &self,
        thread: &str,
        href: &str,
        known: Option<u64>,
    ) -> Result<Value> {
        let db = self.thread_file_db(thread)?;
        Ok(crate::generated_files::markdown_read(
            &db, thread, href, known,
        )?)
    }
    pub fn markdown_file_write(
        &self,
        thread: &str,
        href: &str,
        text: &str,
        expected: Option<u64>,
    ) -> Result<Value> {
        let db = self.thread_file_db(thread)?;
        Ok(crate::generated_files::markdown_write(
            &db, thread, href, text, expected,
        )?)
    }
    /// One page of a tool message's full output. Live and small outputs come from memory; a large
    /// stored output is read (decompressed) from storage. When the retention purge deleted it, the
    /// reply is `{expired: true, head, tail, totalBytes, hash, retentionDays}`, never the preview
    /// passed off as complete. Storage failures are `storage.*` errors.
    pub fn tool_text(
        &self,
        thread: &str,
        message: &str,
        offset: usize,
        hash: Option<&str>,
    ) -> Result<Value> {
        let (storage, m) = {
            let mut guard = self.0.lock().unwrap();
            guard.g.load_transcript(thread)?;
            let m = guard
                .db
                .sessions
                .iter()
                .find(|s| s.id == thread)
                .and_then(|s| {
                    s.messages
                        .iter()
                        .find(|m| m.id == message && m.role == "tool")
                })
                .ok_or("Tool output unavailable")?
                .clone();
            (guard.storage.clone(), m)
        };
        let Some(full) = m.full.as_ref() else {
            return crate::desktop_snapshot::text_chunk(&m.text, offset, hash);
        };
        if hash.is_some_and(|h| h != full.hash) {
            return Err(
                "Tool output changed. Reopen its details to read the latest version.".into(),
            );
        }
        let expired = || {
            let preview: Value = serde_json::from_str(&m.text).unwrap_or(Value::Null);
            json!({"expired": true, "totalBytes": full.bytes, "hash": full.hash,
                "head": preview["preview_head"].as_str().unwrap_or(""), "tail": preview["preview_tail"].as_str().unwrap_or(""),
                "retentionDays": crate::workspace_store::TOOL_OUTPUT_RETENTION_DAYS})
        };
        if !full.available {
            return Ok(expired());
        }
        match storage.tool_output(thread, message)? {
            crate::workspace_store::ToolOutput::Text(text) => {
                if crate::desktop_snapshot::text_hash(&text) != full.hash {
                    return Err(format!("storage.tool_output_failed: stored output of {thread}/{message} does not match its message"));
                }
                crate::desktop_snapshot::text_chunk(&text, offset, hash)
            }
            crate::workspace_store::ToolOutput::Expired => Ok(expired()),
        }
    }
    /// One thread with its transcript (loaded on demand). Messages at positions in `restore` get
    /// their large tool output back from storage while it is kept (agent-facing readers such as MCP
    /// read_thread); the others keep their previews.
    pub fn thread_transcript(
        &self,
        thread: &str,
        restore: std::ops::Range<usize>,
    ) -> Result<Option<Session>> {
        let (storage, session) = {
            let mut guard = self.0.lock().unwrap();
            guard.g.load_transcript(thread)?;
            let Some(s) = guard.db.sessions.iter().find(|s| s.id == thread) else {
                return Ok(None);
            };
            (guard.storage.clone(), with_fresh_summary(s))
        };
        let messages = session
            .messages
            .iter()
            .enumerate()
            .map(|(i, m)| {
                if restore.contains(&i) {
                    restore_full(&storage, thread, m)
                } else {
                    Ok(m.clone())
                }
            })
            .collect::<Result<_>>()?;
        Ok(Some(Session {
            messages,
            ..session
        }))
    }
    /// Stored messages of threads selected by `want` (deleted/hidden included only if `want`
    /// allows), streamed one thread at a time: loaded transcripts from memory (they may hold
    /// unflushed changes), others straight from SQLite without loading them into the runtime.
    /// Only messages whose role is in `roles` are passed, with their real positions.
    pub fn scan_transcripts(
        &self,
        roles: &[&str],
        want: impl Fn(&Session) -> bool,
        mut f: impl FnMut(&Session, &[(usize, Message)]),
    ) -> Result<()> {
        let (storage, sessions) = {
            let guard = self.0.lock().unwrap();
            let sessions: Vec<Session> = guard
                .db
                .sessions
                .iter()
                .filter(|s| want(s))
                .cloned()
                .collect();
            (guard.storage.clone(), sessions)
        };
        let mut unloaded = std::collections::HashSet::new();
        let mut by_id = HashMap::new();
        for s in &sessions {
            if s.messages_loaded {
                let items: Vec<(usize, Message)> = s
                    .messages
                    .iter()
                    .enumerate()
                    .filter(|(_, m)| roles.contains(&m.role.as_str()))
                    .map(|(i, m)| (i, m.clone()))
                    .collect();
                f(s, &items);
            } else {
                unloaded.insert(s.id.clone());
                by_id.insert(s.id.as_str(), s);
            }
        }
        let mut done = std::collections::HashSet::new();
        storage.scan_threads(&unloaded, roles, |sid, items| {
            if let Some(s) = by_id.get(sid) {
                f(s, &items);
                done.insert(sid.to_string());
            }
            true
        })?;
        // Threads without a matching message still get one call.
        for id in unloaded.difference(&done) {
            if let Some(s) = by_id.get(id.as_str()) {
                f(s, &[]);
            }
        }
        Ok(())
    }
    /// Snapshot whose sessions selected by `want` carry their full stored transcript (read
    /// without loading them into the runtime). Keep `want` narrow (e.g. one day's threads).
    pub fn snapshot_with_transcripts(&self, want: impl Fn(&Session) -> bool) -> Result<Database> {
        let mut db = self.snapshot();
        let mut messages: HashMap<String, Vec<Message>> = HashMap::new();
        self.scan_transcripts(
            &["user", "assistant", "tool", "reasoning"],
            |s| !s.messages_loaded && want(s),
            |s, items| {
                messages.insert(s.id.clone(), items.iter().map(|(_, m)| m.clone()).collect());
            },
        )?;
        for s in &mut db.sessions {
            if let Some(m) = messages.remove(&s.id) {
                s.messages = m;
                s.messages_loaded = true;
            }
        }
        Ok(db)
    }
    /// Delete the full tool outputs of threads idle for `TOOL_OUTPUT_RETENTION_DAYS` whose
    /// transcript is not loaded. Bounded batches; logs `storage.tool_output_purged`.
    pub fn purge_tool_outputs(&self) -> Result<crate::workspace_store::PurgeStats> {
        let started = std::time::Instant::now();
        let cutoff = now()
            .saturating_sub(crate::workspace_store::TOOL_OUTPUT_RETENTION_DAYS * 24 * 3600 * 1000);
        let (root, storage) = {
            let guard = self.0.lock().unwrap();
            (guard.root.clone(), guard.storage.clone())
        };
        let with_outputs = storage.threads_with_outputs()?;
        let candidates: Vec<String> = {
            let guard = self.0.lock().unwrap();
            guard
                .db
                .sessions
                .iter()
                .filter(|s| {
                    with_outputs.contains(&s.id) && !s.messages_loaded && s.updated < cutoff
                })
                .map(|s| s.id.clone())
                .collect()
        };
        let stats = storage.purge_tool_outputs(&candidates)?;
        let line = json!({"event":"storage.tool_output_purged","candidates":candidates.len(),"threads":stats.threads,
            "outputs":stats.outputs,"bytes":stats.bytes,"stored_bytes":stats.stored_bytes,"skipped_loaded":stats.skipped_loaded,
            "vacuumed_pages":stats.vacuumed_pages,"retention_days":crate::workspace_store::TOOL_OUTPUT_RETENTION_DAYS,
            "duration_ms":started.elapsed().as_millis() as u64});
        eprintln!("{line}");
        preferences_log(&root, &format!("ev=storage.tool_output_purged {line}"));
        Ok(stats)
    }
    pub(crate) fn root_dir(&self) -> PathBuf {
        self.0.lock().unwrap().root.clone()
    }
    /// True for the threads of the Scout inbox feature: automation runs and skills (`origin.kind` `scout_run` /
    /// `scout_skill`) and chat threads that live in Scout's internal workspace project.
    pub fn is_scout_thread(&self, thread: Option<&str>) -> bool {
        let Some(thread) = thread else { return false };
        let i = self.0.lock().unwrap();
        i.db.sessions
            .iter()
            .find(|s| s.id == thread)
            .is_some_and(|s| is_legacy_scout_thread(s) || s.project == SCOUT_WORKSPACE_ID)
    }
    /// True for a thread the Scout safeguard guards (a Scout skill thread or a Scout chat thread): see `scout_safeguard`.
    pub fn is_scout_guarded_thread(&self, thread: Option<&str>) -> bool {
        let Some(thread) = thread else { return false };
        let i = self.0.lock().unwrap();
        i.db.sessions
            .iter()
            .find(|s| s.id == thread)
            .is_some_and(crate::scout_safeguard::is_guarded)
    }
    /// Scout's own working directory (`<data root>/scout-workspace`), registered as a hidden internal project so
    /// threads started from Scout never need a user-chosen project. Created on demand; any failure is returned,
    /// never replaced by another project.
    pub fn ensure_scout_workspace(&self) -> Result<String> {
        let mut i = self.0.lock().unwrap();
        let dir = i.root.join(SCOUT_WORKSPACE_DIR);
        fs::create_dir_all(&dir).map_err(|e| {
            format!(
                "Cannot create the Scout workspace folder {}: {e}",
                dir.display()
            )
        })?;
        let path = fs::canonicalize(&dir).map_err(|e| {
            format!(
                "Cannot open the Scout workspace folder {}: {e}",
                dir.display()
            )
        })?;
        let path = path.to_string_lossy().to_string();
        if let Some(p) = i.db.projects.iter().find(|p| p.id == SCOUT_WORKSPACE_ID) {
            if p.path == path {
                return Ok(p.id.clone());
            }
        }
        i.db.projects.retain(|p| p.id != SCOUT_WORKSPACE_ID);
        i.db.projects.push(Project {
            id: SCOUT_WORKSPACE_ID.into(),
            name: "Scout".into(),
            path,
            color: "blue".into(),
            policy: "last".into(),
            account: None,
            last: None,
            kind: None,
            manages: None,
            dashboard_hidden: true,
            dashboard_pinned: false,
            ship_prompt: None,
            dev_server: None,
            email_accounts: Vec::new(),
            objective: None,
            manager_avatar: None,
            model: None,
            move_warnings: Vec::new(),
            move_from: None,
        });
        self.0.commit(i)?;
        Ok(SCOUT_WORKSPACE_ID.into())
    }
    /// Operation policy for the calling thread. A restricted thread fails closed: its changes are
    /// held for review (Training). `None` means unrestricted, which is every normal thread.
    pub fn operation_policy(&self, thread: Option<&str>) -> Option<crate::operations::Policy> {
        let thread = thread?;
        let (root, restricted, scout) = {
            let i = self.0.lock().unwrap();
            let s = i.db.sessions.iter().find(|s| s.id == thread);
            (
                i.root.clone(),
                s.is_some_and(|s| s.options.restricted),
                s.is_some_and(is_legacy_scout_thread),
            )
        };
        // A Scout run's policy comes from its registered run (Training while preparing, Automatic while executing
        // an approved proposal); other restricted threads fail closed to Training.
        if scout {
            return crate::scout_auto::policy_for_thread(&root, thread, restricted);
        }
        restricted.then(|| crate::operations::Policy {
            mode: crate::operations::Mode::Training,
            run: None,
        })
    }
    /// Composer context: the account's provider/config folder and the folder a thread (or project) works in.
    pub fn composer_context(
        &self,
        session: Option<&str>,
        project: Option<&str>,
        account: Option<&str>,
    ) -> Result<(Option<Account>, Option<PathBuf>)> {
        let i = self.0.lock().unwrap();
        let s = match session {
            Some(id) => Some(
                i.db.sessions
                    .iter()
                    .find(|s| s.id == id)
                    .ok_or("Thread not found")?,
            ),
            None => None,
        };
        let project_id = s.map(|s| s.project.as_str()).or(project);
        let dir = s
            .and_then(|s| s.working_dir.clone())
            .or_else(|| {
                project_id.and_then(|id| {
                    i.db.projects
                        .iter()
                        .find(|p| p.id == id)
                        .map(|p| p.path.clone())
                })
            })
            .map(PathBuf::from);
        let account_id = s.map(|s| s.account.as_str()).or(account);
        let account = account_id.and_then(|id| i.db.accounts.iter().find(|a| a.id == id).cloned());
        Ok((account, dir))
    }
    /// Run a read-only closure against the live database under the lock, without cloning it. Keep `f` cheap.
    pub fn with_db<R>(&self, f: impl FnOnce(&Database) -> R) -> R {
        let i = self.0.lock().unwrap();
        f(&i.db)
    }
    /// Whole-workspace copy. Threads whose transcript is not loaded have empty `messages`
    /// (`messages_loaded == false`) and carry their `summary`; use `thread_transcript`,
    /// `scan_transcripts` or `snapshot_with_transcripts` to read messages.
    pub fn snapshot(&self) -> Database {
        let guard = self.0.lock().unwrap();
        let mut db = guard.db.clone();
        drop(guard);
        db.sessions.retain(|s| !is_hidden(s));
        for s in &mut db.sessions {
            if s.messages_loaded {
                s.summary = Some(crate::workspace_store::summarize(&s.messages));
            }
        }
        db
    }
    /// Snapshot with (lock_wait_ms, lock_held_ms) for [stream-timing] diagnostics.
    pub fn snapshot_timed(&self) -> (Database, f64, f64) {
        let t0 = std::time::Instant::now();
        let guard = self.0.lock().unwrap();
        let wait = crate::timing::ms(t0);
        let t1 = std::time::Instant::now();
        let mut db = guard.db.clone();
        let held = crate::timing::ms(t1);
        drop(guard);
        db.sessions.retain(|s| !is_hidden(s));
        for s in &mut db.sessions {
            if s.messages_loaded {
                s.summary = Some(crate::workspace_store::summarize(&s.messages));
            }
        }
        (db, wait, held)
    }
    pub fn account(&self, name: String, provider: String, color: String) -> Result<Account> {
        if provider == crate::openrouter::PROVIDER {
            return Err("Connect OpenRouter by saving an API key in Settings.".into());
        }
        if matches!(provider.as_str(), "opencode" | "cursor") {
            return Err("Separate logins are unsupported. Sign in in the official CLI, then connect the current CLI.".into());
        }
        if provider == "copilot" {
            return Err("Copilot separate logins are not supported. Sign in with `copilot login`, then Add current connection.".into());
        }
        if provider == "antigravity" {
            return Err("Antigravity separate logins are not supported. Sign in with agy, then Add current connection.".into());
        }
        if name.trim().is_empty() {
            return Err("Account name is required".into());
        }
        executable(&provider)?;
        let a = Account {
            id: id(),
            name: name.trim().into(),
            provider,
            color,
            config_home: None,
            claude_default_config: false,
        };
        let mut i = self.0.lock().unwrap();
        if a.provider == "claude"
            && i.db
                .accounts
                .iter()
                .any(|existing| existing.provider == "claude" && existing.config_home.is_some())
        {
            return Err("Save your current Claude Terminal login before adding a second account, so the first connection stays independent.".into());
        }
        private_dir(&i.root.join("accounts").join(&a.id))?;
        // Marks the account as created by Freddai (not an imported login), on every platform and before
        // its first sign-in. The macOS sign-in script overwrites this file.
        if a.provider == "claude" {
            fs::write(signin_marker(&i.root, &a.id), "").map_err(|e| e.to_string())?;
        }
        i.db.accounts.push(a.clone());
        self.0.commit(i)?;
        Ok(a)
    }
    /// First account of `provider`, without cloning the database.
    pub fn account_id_for_provider(&self, provider: &str) -> Option<String> {
        self.0
            .lock()
            .unwrap()
            .db
            .accounts
            .iter()
            .find(|a| a.provider == provider)
            .map(|a| a.id.clone())
    }
    /// The single OpenRouter account, created on first key save (idempotent). Clearing the key
    /// never removes it, so its threads stay; launches then fail with the missing-key error.
    pub fn ensure_openrouter_account(&self) -> Result<Account> {
        let mut i = self.0.lock().unwrap();
        if let Some(a) =
            i.db.accounts
                .iter()
                .find(|a| a.provider == crate::openrouter::PROVIDER)
        {
            return Ok(a.clone());
        }
        let a = Account {
            id: id(),
            name: "OpenRouter".into(),
            provider: crate::openrouter::PROVIDER.into(),
            color: "#8ec6a2".into(),
            config_home: None,
            claude_default_config: false,
        };
        private_dir(&i.root.join("accounts").join(&a.id))?;
        i.db.accounts.push(a.clone());
        self.0.commit(i)?;
        Ok(a)
    }
    pub fn connect_existing(&self, provider: &str) -> Result<Account> {
        self.connect_existing_named(provider, None, None)
    }
    /// Connect the CLI's own sign-in as a shared account. Freddai never reads or stores the credential;
    /// the CLI owns the login and the account follows whatever the Terminal is signed in as.
    pub fn connect_existing_named(
        &self,
        provider: &str,
        name: Option<&str>,
        color: Option<&str>,
    ) -> Result<Account> {
        let account = local_account(provider)?;
        if !check_auth(command(&account, Path::new(""))?, provider)? {
            return Err(
                "No signed-in CLI account found. Your existing sign-in was not changed.".into(),
            );
        }
        self.add_shared_account(account, name, color)
    }
    /// Record an already auth-checked shared account, reusing a matching one if present.
    fn add_shared_account(
        &self,
        mut account: Account,
        name: Option<&str>,
        color: Option<&str>,
    ) -> Result<Account> {
        let provider = account.provider.clone();
        let mut i = self.0.lock().unwrap();
        if let Some(existing) = i.db.accounts.iter().find(|a| {
            a.provider == provider
                && a.config_home == account.config_home
                && a.claude_default_config == account.claude_default_config
        }) {
            return Ok(existing.clone());
        }
        if let Some(name) = name {
            if name.trim().is_empty() {
                return Err("Account name is required".into());
            }
            account.name = name.trim().into();
        }
        if let Some(color) = color {
            account.color = color.into();
        }
        i.db.accounts.push(account.clone());
        self.0.commit(i)?;
        Ok(account)
    }
    pub fn rename_account(&self, account_id: &str, name: &str) -> Result<()> {
        let name = name.trim();
        if name.is_empty() {
            return Err("Connection name cannot be empty".into());
        }
        let mut i = self.0.lock().unwrap();
        let account =
            i.db.accounts
                .iter_mut()
                .find(|a| a.id == account_id)
                .ok_or("Account not found")?;
        let previous = std::mem::replace(&mut account.name, name.to_owned());
        let account_id = account_id.to_owned();
        let applied = name.to_owned();
        self.0.commit_or(i, move |i| {
            if let Some(a) =
                i.db.accounts
                    .iter_mut()
                    .find(|a| a.id == account_id && a.name == applied)
            {
                a.name = previous;
            }
        })
    }
    pub fn recolor_account(&self, account_id: &str, color: &str) -> Result<()> {
        let color = color.trim();
        let valid = color.len() == 7
            && color.starts_with('#')
            && color[1..].chars().all(|c| c.is_ascii_hexdigit());
        if !valid {
            return Err("Color must be a hex value like #b59ae9".into());
        }
        let color = color.to_ascii_lowercase();
        let mut i = self.0.lock().unwrap();
        let account =
            i.db.accounts
                .iter_mut()
                .find(|a| a.id == account_id)
                .ok_or("Account not found")?;
        let previous = std::mem::replace(&mut account.color, color.clone());
        let account_id = account_id.to_owned();
        self.0.commit_or(i, move |i| {
            if let Some(a) =
                i.db.accounts
                    .iter_mut()
                    .find(|a| a.id == account_id && a.color == color)
            {
                a.color = previous;
            }
        })
    }
    pub fn remove_account(&self, account_id: &str) -> Result<()> {
        let mut i = self.0.lock().unwrap();
        if !i.db.accounts.iter().any(|a| a.id == account_id) {
            return Err("Account not found".into());
        }
        if self.1.pending(account_id)
            || i.db
                .sessions
                .iter()
                .any(|s| s.account == account_id && i.running.contains_key(&s.id))
        {
            return Err(
                "Finish or stop this connection's active turns and sign-in before removing it."
                    .into(),
            );
        }
        // Retain credentials, transcripts and pinned bindings. Missing bindings fail closed.
        let previous = i.db.clone();
        i.db.accounts.retain(|a| a.id != account_id);
        if i.db.preferences.last_selected.as_deref() == Some(account_id) {
            i.db.preferences.last_selected = None;
        }
        if i.db.preferences.last.as_deref() == Some(account_id) {
            i.db.preferences.last = None;
        }
        for project in &mut i.db.projects {
            if project.last.as_deref() == Some(account_id) {
                project.last = None;
            }
        }
        // A request carried over a restart can no longer be resumed without its account.
        let carried: Vec<String> = i
            .db
            .sessions
            .iter()
            .filter(|s| {
                s.account == account_id && crate::carried_request::is_carried(s.pending.as_ref())
            })
            .map(|s| s.id.clone())
            .collect();
        let root = i.root.clone();
        for sid in carried {
            if let Err(error) = i.load_transcript(&sid) {
                i.db = previous;
                return Err(error);
            }
            if let Some(s) = i.db.sessions.iter_mut().find(|s| s.id == sid) {
                drop_carried(s, "account_missing", &root);
            }
        }
        if let Err(error) = write_db(&i) {
            i.db = previous;
            return Err(error);
        }
        Ok(())
    }
    pub fn import_project(&self, path: &str, color: String) -> Result<Project> {
        let path =
            fs::canonicalize(path).map_err(|e| format!("Cannot open project folder: {e}"))?;
        if !path.is_dir() {
            return Err("Drop a project folder, rather than a file.".into());
        }
        let canonical = path.to_string_lossy().into_owned();
        if let Some(existing) = self
            .0
            .lock()
            .unwrap()
            .db
            .projects
            .iter()
            .find(|p| p.path == canonical)
            .cloned()
        {
            return Ok(existing);
        }
        let name = path
            .file_name()
            .map(|n| n.to_string_lossy().into_owned())
            .filter(|n| !n.trim().is_empty())
            .unwrap_or_else(|| canonical.clone());
        self.project(Project {
            id: String::new(),
            name,
            path: canonical,
            color,
            policy: "inherit".into(),
            account: None,
            last: None,
            kind: None,
            manages: None,
            dashboard_hidden: false,
            dashboard_pinned: false,
            ship_prompt: None,
            dev_server: None,
            email_accounts: Vec::new(),
            objective: None,
            manager_avatar: None,
            model: None,
            move_warnings: Vec::new(),
            move_from: None,
        })
    }
    pub fn project(&self, p: Project) -> Result<Project> {
        self.save_project(p, false)
    }
    /// [`Self::project`] for a client's raw JSON: serde defaults cannot tell an omitted `email_accounts` from an
    /// empty one, so an older client that omits the key keeps the stored list (an explicit `[]` clears it).
    pub fn project_from_json(&self, raw: &Value) -> Result<Project> {
        let p: Project = serde_json::from_value(raw.clone()).map_err(|e| e.to_string())?;
        let omitted = !raw
            .as_object()
            .is_some_and(|o| o.contains_key("email_accounts"));
        self.save_project(p, omitted)
    }
    fn save_project(&self, mut p: Project, keep_email_accounts: bool) -> Result<Project> {
        p.move_warnings.clear();
        let move_from = p.move_from.take();
        if p.id.is_empty() {
            let path = fs::canonicalize(&p.path).map_err(|e| e.to_string())?;
            if !path.is_dir() {
                return Err("Select a project folder".into());
            }
            p.path = path.to_string_lossy().into();
        }
        if p.name.trim().is_empty() {
            return Err("Project name is required".into());
        }
        // User-edited field: the client value wins, normalised so blank means "use the default".
        p.ship_prompt = p
            .ship_prompt
            .take()
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty());
        p.email_accounts = normalize_email_accounts(&p.email_accounts);
        // User-edited: the client value wins (None clears it); blank optional fields mean "default".
        if let Some(d) = p.dev_server.as_mut() {
            d.cwd = d.cwd.take().filter(|c| !c.trim().is_empty());
            d.path = d.path.take().filter(|c| !c.is_empty());
            // Re-pointing to a folder the user already moved: the client echoes a cwd under the old (now missing)
            // folder, so rebase it before validation. A move validates against the old folder, which still exists,
            // and `migrate_project_folder` rebases it after the rename.
            if !p.id.is_empty() {
                let old_path = self
                    .0
                    .lock()
                    .unwrap()
                    .db
                    .projects
                    .iter()
                    .find(|x| x.id == p.id)
                    .map(|x| x.path.clone());
                if let Some(Some(plan)) = old_path
                    .as_ref()
                    .map(|o| crate::project_move::plan(o, &p.path).ok().flatten())
                {
                    if plan.mode == crate::project_move::Mode::Repoint {
                        if let Some(r) = d
                            .cwd
                            .as_deref()
                            .zip(old_path.as_deref())
                            .and_then(|(c, o)| crate::project_move::rebase(c, o, &plan.new_path))
                        {
                            d.cwd = Some(r);
                        }
                    }
                }
            }
            if let Err(e) = d.validate() {
                eprintln!(
                    "{}",
                    json!({"event":"project_server.invalid_config","project":p.id,"port":d.port,"reason":e})
                );
                return Err(e);
            }
        }
        let mut move_warnings: Vec<String> = Vec::new();
        let mut moved_to: Option<String> = None;
        let mut i = self.0.lock().unwrap();
        if p.id.is_empty() {
            // Host-owned: a client can never create a manager (or a second Master Chief) by saving a project.
            p.manages = None;
            if p.is_manager() {
                p.kind = None;
            }
            p.id = id();
            if i.db.projects.iter().any(|x| x.path == p.path) {
                return Err("This folder already has a project.".into());
            }
            i.db.projects.push(p.clone());
        } else {
            let idx =
                i.db.projects
                    .iter()
                    .position(|x| x.id == p.id)
                    .ok_or("Project not found")?;
            let old_path = i.db.projects[idx].path.clone();
            match crate::project_move::plan(&old_path, &p.path)? {
                None => p.path = old_path.clone(),
                Some(plan) => {
                    // A folder change must be explicit: a stale editor still holding an older path must not move the folder back.
                    if !move_from
                        .as_deref()
                        .is_some_and(|f| crate::project_move::same_folder(f, &old_path))
                    {
                        return Err("This project's folder was changed somewhere else. Close this editor and open it again.".into());
                    }
                    preflight_project_move(&i, idx, &plan.new_path)?;
                    if plan.mode == crate::project_move::Mode::Repoint
                        && Path::new(&old_path).is_dir()
                    {
                        return Err("Both folders exist. To move this project, type a path that doesn't exist yet. To switch to a folder you already moved, the old one must be gone.".into());
                    }
                    move_warnings = migrate_project_folder(&mut i, &mut p, &old_path, &plan)?;
                    moved_to = Some(plan.new_path.clone());
                }
            }
            let current = &mut i.db.projects[idx];
            p.last = current.last.clone();
            p.dashboard_hidden = current.dashboard_hidden;
            p.dashboard_pinned = current.dashboard_pinned;
            // Host-owned: a stale client must never clear the Commander marker. Objective and model
            // are cleared only through their dedicated commands.
            p.kind = current.kind.clone();
            p.manages = current.manages.clone();
            if p.objective.is_none() {
                p.objective = current.objective.clone();
            }
            if p.manager_avatar.is_none() {
                p.manager_avatar = current.manager_avatar.clone();
            }
            if p.model.is_none() {
                p.model = current.model.clone();
            }
            if keep_email_accounts {
                p.email_accounts = current.email_accounts.clone();
            } else if current.is_chief() && !p.email_accounts.is_empty() {
                return Err(format!("{} is Master Chief or a project manager; email follow-ups can only be assigned to ordinary projects.", current.name));
            }
            *current = p.clone();
        }
        if let Err(e) = self.0.commit(i) {
            let Some(new) = moved_to else { return Err(e) };
            eprintln!(
                "{}",
                json!({"event":"project_move.persist_failed","project":p.id,"new":new,"reason":e})
            );
            return Err(format!("{e} The folder is now at {new}, but Freddai could not save that. Do not move it again; restart Freddai and check the project."));
        }
        p.move_warnings = move_warnings;
        Ok(p)
    }
    /// Register (or adopt) the single Commander project at `path`, sorted first. Idempotent.
    pub fn ensure_commander_project(
        &self,
        path: &Path,
        name: &str,
        color: &str,
    ) -> Result<Project> {
        let canonical =
            fs::canonicalize(path).map_err(|e| format!("Cannot open Master Chief folder: {e}"))?;
        let canonical = canonical.to_string_lossy().into_owned();
        let mut i = self.0.lock().unwrap();
        // Managers live in sub-folders of this folder but are never the commander: keep them out of adoption and dedupe.
        let existing =
            i.db.projects
                .iter()
                .position(|p| p.is_commander())
                .or_else(|| {
                    i.db.projects
                        .iter()
                        .position(|p| !p.is_manager() && p.path == canonical)
                });
        let mut project = match existing {
            Some(index) => i.db.projects.remove(index),
            None => Project {
                id: id(),
                name: name.into(),
                path: canonical,
                color: color.into(),
                policy: "inherit".into(),
                account: None,
                last: None,
                kind: None,
                manages: None,
                dashboard_hidden: false,
                dashboard_pinned: false,
                ship_prompt: None,
                dev_server: None,
                email_accounts: Vec::new(),
                objective: None,
                manager_avatar: None,
                model: None,
                move_warnings: Vec::new(),
                move_from: None,
            },
        };
        project.kind = Some(crate::commander::KIND.into());
        let result = project.clone();
        i.db.projects.insert(0, project);
        // Never two Commander projects, even if workspace.json was edited by hand.
        let mut seen = false;
        i.db.projects
            .retain(|p| !p.is_commander() || !std::mem::replace(&mut seen, true));
        self.0.commit(i)?;
        Ok(result)
    }
    /// Mutate one project under the lock. The Commander marker and folder cannot be changed.
    pub fn update_project(&self, project: &str, f: impl FnOnce(&mut Project)) -> Result<Project> {
        let mut i = self.0.lock().unwrap();
        let p =
            i.db.projects
                .iter_mut()
                .find(|p| p.id == project)
                .ok_or("Project not found")?;
        let (kind, manages, path, id) = (
            p.kind.clone(),
            p.manages.clone(),
            p.path.clone(),
            p.id.clone(),
        );
        f(p);
        p.kind = kind;
        p.manages = manages;
        p.path = path;
        p.id = id;
        let result = p.clone();
        self.0.commit(i)?;
        Ok(result)
    }
    /// Replace one project's assigned email accounts (trim, lowercase, dedupe). Master Chief and project
    /// managers cannot be assigned mail; the error says so.
    pub fn update_project_email_accounts(
        &self,
        project: &str,
        accounts: &[String],
    ) -> Result<Project> {
        let mut i = self.0.lock().unwrap();
        let p =
            i.db.projects
                .iter_mut()
                .find(|p| p.id == project)
                .ok_or("Project not found")?;
        if p.is_chief() {
            return Err(format!("{} is Master Chief or a project manager; email follow-ups can only be assigned to ordinary projects.", p.name));
        }
        p.email_accounts = normalize_email_accounts(accounts);
        let result = p.clone();
        self.0.commit(i)?;
        Ok(result)
    }
    /// The Commander project can be reset but never deleted.
    pub fn assert_project_deletable(&self, project: &str) -> Result<()> {
        let i = self.0.lock().unwrap();
        match i.db.projects.iter().find(|p| p.id == project) {
            Some(p) if p.is_commander() => Err("Master Chief is a built-in project and cannot be deleted.".into()),
            Some(p) if p.is_manager() => Err("A project manager cannot be deleted on its own; it is removed with the project it manages.".into()),
            Some(_) => Ok(()),
            None => Err("Project not found".into()),
        }
    }
    pub fn commander_project(&self) -> Option<Project> {
        self.0
            .lock()
            .unwrap()
            .db
            .projects
            .iter()
            .find(|p| p.is_commander())
            .cloned()
    }
    /// The manager of one project, if it has been created.
    pub fn manager_for(&self, managed: &str) -> Option<Project> {
        self.0
            .lock()
            .unwrap()
            .db
            .projects
            .iter()
            .find(|p| p.is_manager() && p.manages.as_deref() == Some(managed))
            .cloned()
    }
    /// Master Chief first, then every manager.
    pub fn chief_projects(&self) -> Vec<Project> {
        let i = self.0.lock().unwrap();
        i.db.projects
            .iter()
            .filter(|p| p.is_commander())
            .chain(i.db.projects.iter().filter(|p| p.is_manager()))
            .cloned()
            .collect()
    }
    /// Register (or adopt) the one manager of `managed`, whose files live in `path`. Idempotent: an existing
    /// manager is returned (its name and color follow the managed project). A new manager copies the account,
    /// policy and model of Master Chief's project as they are now.
    pub fn register_manager_project(&self, managed: &str, path: &Path) -> Result<Project> {
        let canonical = fs::canonicalize(path)
            .map_err(|e| format!("Cannot open manager folder: {e}"))?
            .to_string_lossy()
            .into_owned();
        let mut i = self.0.lock().unwrap();
        let target =
            i.db.projects
                .iter()
                .find(|p| p.id == managed)
                .cloned()
                .ok_or("Project not found")?;
        if target.is_chief() {
            return Err("Master Chief and project managers cannot have a manager.".into());
        }
        let name = format!("{} manager", target.name);
        let result = if let Some(index) =
            i.db.projects
                .iter()
                .position(|p| p.is_manager() && p.manages.as_deref() == Some(managed))
        {
            let existing = &mut i.db.projects[index];
            existing.name = name;
            existing.color = target.color.clone();
            let result = existing.clone();
            // Never two managers for one project, even if workspace.json was edited by hand.
            let mut seen = false;
            i.db.projects.retain(|p| {
                !(p.is_manager() && p.manages.as_deref() == Some(managed))
                    || !std::mem::replace(&mut seen, true)
            });
            result
        } else {
            if i.db.projects.iter().any(|p| p.path == canonical) {
                return Err("This folder already has a project.".into());
            }
            let chief =
                i.db.projects
                    .iter()
                    .find(|p| p.is_commander())
                    .cloned()
                    .ok_or("Master Chief is not set up yet")?;
            let project = Project {
                id: id(),
                name,
                path: canonical,
                color: target.color.clone(),
                policy: chief.policy.clone(),
                account: chief.account.clone(),
                last: None,
                kind: Some(crate::commander::MANAGER_KIND.into()),
                manages: Some(managed.to_owned()),
                dashboard_hidden: false,
                dashboard_pinned: false,
                ship_prompt: None,
                dev_server: None,
                email_accounts: Vec::new(),
                objective: None,
                manager_avatar: None,
                move_warnings: Vec::new(),
                move_from: None,
                model: chief.model.clone(),
            };
            i.db.projects.push(project.clone());
            project
        };
        self.0.commit(i)?;
        Ok(result)
    }
    /// Remove a project the way a user delete does: its threads (running ones are cancelled) and schedules go
    /// with it, and so does the manager of a managed project. Folders on disk are left alone.
    /// Master Chief and managers cannot be deleted directly (`assert_project_deletable`).
    pub fn delete_project(&self, project: &str) -> Result<()> {
        self.assert_project_deletable(project)?;
        if let Some(manager) = self.manager_for(project) {
            self.remove_project_contents(&manager.id)?;
        }
        self.remove_project_contents(project)
    }
    fn remove_project_contents(&self, project: &str) -> Result<()> {
        let threads: Vec<String> = self
            .0
            .lock()
            .unwrap()
            .db
            .sessions
            .iter()
            .filter(|s| s.project == project)
            .map(|s| s.id.clone())
            .collect();
        for thread in threads {
            self.thread_action(&thread, "purge", None)?;
        }
        let schedules: Vec<String> = self
            .0
            .lock()
            .unwrap()
            .db
            .schedules
            .iter()
            .filter(|s| s.project == project)
            .map(|s| s.id.clone())
            .collect();
        for schedule in schedules {
            self.schedule_action_with(&schedule, "delete", |_| Ok(()))?;
        }
        let mut i = self.0.lock().unwrap();
        if !i.db.projects.iter().any(|p| p.id == project) {
            return Err("Project not found".into());
        }
        i.db.projects.retain(|p| p.id != project);
        for workspace in &mut i.db.preferences.workspaces {
            workspace.projects.retain(|id| id != project);
        }
        self.0.commit(i)
    }
    /// Small read of one thread without cloning the database.
    pub fn session_brief(&self, sid: &str) -> Option<SessionBrief> {
        let i = self.0.lock().unwrap();
        i.db.sessions
            .iter()
            .find(|s| s.id == sid)
            .map(|s| SessionBrief {
                id: s.id.clone(),
                project: s.project.clone(),
                title: s.title.clone(),
                status: s.status.clone(),
                origin: s.origin.clone(),
                commander_watch: s.commander_watch,
                commander_watchers: s.commander_watchers.clone(),
                updated: s.updated,
                live: !s.archived && s.deleted_at.is_none() && s.status != "archived",
            })
    }
    /// Briefs for every non-deleted thread, optionally limited to one project.
    pub fn session_briefs(&self, project: Option<&str>) -> Vec<SessionBrief> {
        let i = self.0.lock().unwrap();
        i.db.sessions
            .iter()
            .filter(|s| {
                s.deleted_at.is_none() && !is_hidden(s) && project.is_none_or(|p| s.project == p)
            })
            .map(|s| SessionBrief {
                id: s.id.clone(),
                project: s.project.clone(),
                title: s.title.clone(),
                status: s.status.clone(),
                origin: s.origin.clone(),
                commander_watch: s.commander_watch,
                commander_watchers: s.commander_watchers.clone(),
                updated: s.updated,
                live: !s.archived && s.status != "archived",
            })
            .collect()
    }
    /// True while a turn is running for this thread (the same condition `steer_message` needs).
    pub fn is_mid_turn(&self, sid: &str) -> bool {
        self.0.lock().unwrap().running.contains_key(sid)
    }
    /// A chief (Master Chief or a manager) is about to message this thread: mark it watched by that chief and
    /// remember the message id. Returns `(newly_watched, chief_added)` so a failed send can undo exactly its own marks.
    pub fn commander_watch_mark(&self, sid: &str, key: &str, chief: &str) -> Result<(bool, bool)> {
        let mut i = self.0.lock().unwrap();
        let s =
            i.db.sessions
                .iter_mut()
                .find(|s| s.id == sid)
                .ok_or("Thread not found")?;
        let newly = !s.commander_watch;
        s.commander_watch = true;
        if !s.commander_pending.iter().any(|k| k == key) {
            s.commander_pending.push(key.to_owned());
        }
        let chief_added = !s.commander_watchers.iter().any(|c| c == chief);
        if chief_added {
            s.commander_watchers.push(chief.to_owned());
        }
        self.0.commit(i)?;
        Ok((newly, chief_added))
    }
    /// Undo `commander_watch_mark` after the send failed.
    pub fn commander_watch_unmark(&self, sid: &str, key: &str, chief: &str, marked: (bool, bool)) {
        let (switch_off, chief_added) = marked;
        let mut i = self.0.lock().unwrap();
        if let Some(s) = i.db.sessions.iter_mut().find(|s| s.id == sid) {
            s.commander_pending.retain(|k| k != key);
            if chief_added {
                s.commander_watchers.retain(|c| c != chief);
            }
            if switch_off && s.commander_pending.is_empty() {
                s.commander_watch = false;
                s.commander_watchers.clear();
            }
            let _ = self.0.commit(i);
        }
    }
    /// A turn of a watched thread ended with `status`. Consumes the Commander messages that turn
    /// carried (dispatched from the queue or steered in) and says whether Commander is owed a wake.
    /// The watch itself stays on until `commander_watch_release` (after the wake is delivered).
    pub fn commander_watch_settle(&self, sid: &str, status: &str) -> WatchOutcome {
        let mut i = self.0.lock().unwrap();
        let queued: Vec<String> =
            i.db.queues
                .iter()
                .filter(|q| q.session == sid)
                .flat_map(|q| q.messages.iter().map(|m| m.id.clone()))
                .collect();
        let Some(s) = i.db.sessions.iter_mut().find(|s| s.id == sid) else {
            return WatchOutcome::NotWatched;
        };
        if !s.commander_watch {
            return WatchOutcome::NotWatched;
        }
        let before = s.commander_pending.len();
        // Not queued any more: it ran (or was steered into) a turn, or the user removed it from the queue.
        let ran = s
            .commander_pending
            .iter()
            .filter(|k| !queued.contains(k) && s.requests.contains(k))
            .count();
        s.commander_pending.retain(|k| queued.contains(k));
        let outcome = if matches!(status, "interrupted" | "stopped") {
            // The user took over: nothing to report. Switch off once nothing of Commander's is left.
            if s.commander_pending.is_empty() {
                s.commander_watch = false;
                s.commander_watchers.clear();
            }
            WatchOutcome::Dropped
        } else if ran > 0 || status == "failed" {
            WatchOutcome::Deliver
        } else {
            WatchOutcome::Ignore
        };
        if s.commander_pending.len() != before || !s.commander_watch {
            let _ = self.0.commit(i);
        }
        outcome
    }
    /// Commander received the wake for these threads: stop watching each one that has no Commander
    /// message left in flight.
    pub fn commander_watch_release(&self, sids: &[String]) {
        self.commander_watch_release_for(sids, None);
    }
    /// Like `commander_watch_release`, for one chief: only that chief stops watching; the thread stays
    /// watched while another chief still is. `None` releases every chief.
    pub fn commander_watch_release_for(&self, sids: &[String], chief: Option<&str>) {
        let mut i = self.0.lock().unwrap();
        let mut changed = false;
        for s in i.db.sessions.iter_mut().filter(|s| sids.contains(&s.id)) {
            if s.commander_watch && s.commander_pending.is_empty() {
                match chief {
                    Some(chief) if !s.commander_watchers.is_empty() => {
                        s.commander_watchers.retain(|c| c != chief);
                        if s.commander_watchers.is_empty() {
                            s.commander_watch = false;
                        }
                    }
                    _ => {
                        s.commander_watch = false;
                        s.commander_watchers.clear();
                    }
                }
                changed = true;
            }
        }
        if changed {
            let _ = self.0.commit(i);
        }
    }
    pub fn preferences(&self, p: Preferences) -> Result<()> {
        let mut i = self.0.lock().unwrap();
        let previous = Self::apply_preferences(&mut i, p, "replace")?;
        self.commit_preferences(i, previous)
    }
    /// Persist applied preferences with the lock released; on failure put the old ones back.
    fn commit_preferences(&self, i: Guard<'_>, previous: Preferences) -> Result<()> {
        let root = i.root.clone();
        let result = self.0.commit_or(i, move |i| i.db.preferences = previous);
        preferences_log(
            &root,
            &format!("preferences.save.written ok={}", result.is_ok()),
        );
        result
    }
    /// Merge only the supplied fields into the current preferences under the lock, so a
    /// stale client snapshot can never overwrite fields it did not change. `null` clears a field.
    pub fn preferences_patch(&self, patch: Value) -> Result<()> {
        let Value::Object(fields) = patch else {
            return Err("Preferences patch must be an object.".into());
        };
        let mut i = self.0.lock().unwrap();
        let mut merged = serde_json::to_value(&i.db.preferences).map_err(|e| e.to_string())?;
        for (key, mut value) in fields {
            if key == "workspaces" {
                // An entry that omits `email_accounts` (older client) keeps the stored list; `[]` clears it.
                for w in value.as_array_mut().into_iter().flatten() {
                    let Some(o) = w
                        .as_object_mut()
                        .filter(|o| !o.contains_key("email_accounts"))
                    else {
                        continue;
                    };
                    let stored = o
                        .get("id")
                        .and_then(Value::as_str)
                        .and_then(|id| i.db.preferences.workspaces.iter().find(|x| x.id == id));
                    if let Some(stored) = stored {
                        o.insert("email_accounts".into(), json!(stored.email_accounts));
                    }
                }
            }
            merged[key] = value;
        }
        let p: Preferences = serde_json::from_value(merged).map_err(|e| e.to_string())?;
        let previous = Self::apply_preferences(&mut i, p, "patch")?;
        self.commit_preferences(i, previous)
    }
    /// Validates and installs `p` in memory; returns the preferences it replaced.
    fn apply_preferences(i: &mut Inner, mut p: Preferences, mode: &str) -> Result<Preferences> {
        crate::model_levels::validate(&p.model_configuration)?;
        crate::model_levels::validate_routing(&p.task_routing, &|id| {
            i.db.accounts.iter().any(|a| a.id == id)
        })?;
        for w in &mut p.workspaces {
            w.email_accounts = normalize_email_accounts(&w.email_accounts);
        }
        p.last = i.db.preferences.last.clone();
        if let Some(account) = &p.last_selected {
            if !i.db.accounts.iter().any(|a| &a.id == account) {
                return Err("The selected account no longer exists.".into());
            }
        }
        preferences_log(
            &i.root,
            &format!(
                "preferences.save mode={mode} before={{{}}} after={{{}}}",
                prefs_diag(&i.db.preferences),
                prefs_diag(&p)
            ),
        );
        Ok(std::mem::replace(&mut i.db.preferences, p))
    }
    pub fn login(&self, account_id: &str) -> Result<()> {
        let i = self.0.lock().unwrap();
        let a =
            i.db.accounts
                .iter()
                .find(|a| a.id == account_id)
                .ok_or("Account not found")?;
        // Codex/Grok browser login is safe to re-run against a shared CLI home (it refreshes the same credentials).
        if a.config_home.is_some() && !matches!(a.provider.as_str(), "codex" | "grok") {
            return Err("This account uses your existing CLI sign-in. Manage sign-in in the CLI, or add a separate account in Freddai.".into());
        }
        if i.db
            .sessions
            .iter()
            .any(|s| s.account == a.id && i.running.contains_key(&s.id))
        {
            return Err("Stop this account's active turns before signing in again.".into());
        }
        if a.provider == "codex" || a.provider == "grok" {
            let mut cmd = command(a, &i.root)?;
            cmd.arg("login");
            if a.provider == "grok" {
                cmd.arg("--oauth");
            }
            let account = a.id.clone();
            let runtime = self.clone();
            drop(i);
            return self.1.start(account.clone(), cmd, move || {
                let ok = runtime.auth_status(&account)?;
                if ok {
                    set_auth_expired(&account, false);
                }
                Ok(ok)
            });
        }
        let exe = executable(&a.provider)?;
        let home = i.root.join("accounts").join(&a.id);
        private_dir(&home)?;
        #[cfg(windows)]
        return crate::platform::interactive_login(
            &exe,
            &home,
            if a.provider == "gemini" {
                "GEMINI_CLI_HOME"
            } else {
                "CLAUDE_CONFIG_DIR"
            },
            AUTH_ENV,
            if a.provider == "gemini" {
                &[]
            } else {
                &["auth", "login", "--claudeai"]
            },
        );
        #[cfg(not(windows))]
        {
            fn q(s: &str) -> String {
                format!("'{}'", s.replace('\'', "'\\''"))
            }
            let env = if a.provider == "gemini" {
                "GEMINI_CLI_HOME"
            } else {
                "CLAUDE_CONFIG_DIR"
            };
            let args = if a.provider == "gemini" {
                ""
            } else {
                "auth login --claudeai"
            };
            let script=format!("#!/bin/sh\numask 077\nunset {}\nexport {}={}\n{} {}\nprintf '\\nSign-in finished. Return to Freddai and choose Check sign-in.\\n'\n",AUTH_ENV.join(" "),env,q(&home.to_string_lossy()),q(&exe.to_string_lossy()),args);
            let file = signin_marker(&i.root, &a.id);
            fs::write(&file, script).map_err(|e| e.to_string())?;
            #[cfg(unix)]
            fs::set_permissions(&file, fs::Permissions::from_mode(0o700))
                .map_err(|e| e.to_string())?;
            Command::new("/usr/bin/open")
                .args(["-a", "Terminal"])
                .arg(file)
                .spawn()
                .map_err(|e| e.to_string())?;
            Ok(())
        }
    }
    pub fn login_state(&self, account: &str) -> Option<crate::login::LoginState> {
        self.1.state(account)
    }
    pub fn cancel_login(&self, account: &str) {
        self.1.cancel(account)
    }
    pub fn account_models(&self, account_id: &str) -> Result<Value> {
        let i = self.0.lock().unwrap();
        let account =
            i.db.accounts
                .iter()
                .find(|a| a.id == account_id)
                .ok_or("Account not found")?
                .clone();
        let root = i.root.clone();
        drop(i);
        if account.provider == "ollama" {
            return crate::models::ollama();
        }
        if account.provider == crate::openrouter::PROVIDER {
            return crate::openrouter::OpenRouter::new(&root).catalog();
        }
        if account.provider == "antigravity" {
            // Metadata-only: agy lists its models in session/new configOptions. Failures surface to the picker, never an empty list.
            return crate::acp::new_session_result(command(&account, &root)?)
                .and_then(|s| crate::acp::model_catalog(&s))
                .map_err(|e| {
                    eprintln!(
                        "model_catalog_failed provider=antigravity account={account_id} reason={e}"
                    );
                    e
                });
        }
        if account.provider != "codex" {
            return Err("This provider does not expose a model catalog in Freddai yet.".into());
        }
        crate::models::read(command(&account, &root)?)
    }
    pub fn consume_reset(&self, account_id: &str, credit_id: &str, key: &str) -> Result<String> {
        let i = self.0.lock().unwrap();
        let account =
            i.db.accounts
                .iter()
                .find(|a| a.id == account_id)
                .ok_or("Account not found")?;
        if account.provider != "codex" {
            return Err("Banked resets are supported for Codex only.".into());
        }
        let cmd = command(account, &i.root)?;
        drop(i);
        crate::usage::consume_reset(cmd, credit_id, key)
    }
    /// Live provider read (blocking, up to ~15s; hold no runtime lock). Records the result in the last-known-usage cache.
    pub fn account_usage(&self, account_id: &str) -> Result<crate::usage::AccountUsage> {
        let result = self.read_account_usage(account_id);
        let root = self.0.lock().unwrap().root.clone();
        USAGE_CACHE
            .get_or_init(Default::default)
            .lock()
            .unwrap()
            .insert(
                (root, account_id.to_owned()),
                (std::time::Instant::now(), result.clone()),
            );
        result
    }
    /// The last usage read for `account_id` if it is at most 10 minutes old, with its age. Never blocks on a provider.
    pub fn cached_usage(
        &self,
        account_id: &str,
    ) -> Option<(Duration, Result<crate::usage::AccountUsage>)> {
        let root = self.0.lock().unwrap().root.clone();
        let cache = USAGE_CACHE.get_or_init(Default::default).lock().unwrap();
        cache
            .get(&(root, account_id.to_owned()))
            .map(|(at, r)| (at.elapsed(), r.clone()))
            .filter(|(age, _)| *age <= USAGE_CACHE_MAX_AGE)
    }
    /// Re-reads usage for `accounts` on background threads (one per account, none if that account is already refreshing).
    pub fn refresh_usage_in_background(&self, accounts: Vec<String>) {
        let root = self.0.lock().unwrap().root.clone();
        for id in accounts {
            let key = (root.clone(), id.clone());
            if !USAGE_REFRESHING
                .get_or_init(Default::default)
                .lock()
                .unwrap()
                .insert(key.clone())
            {
                continue;
            }
            let rt = self.clone();
            std::thread::spawn(move || {
                let _ = rt.account_usage(&id);
                USAGE_REFRESHING
                    .get_or_init(Default::default)
                    .lock()
                    .unwrap()
                    .remove(&key);
            });
        }
    }
    /// Reads usage for every account in parallel (blocking; hold no runtime lock) and returns picker candidates in the same order.
    /// `model` is the level or concrete model the task will run on; each account's windows are scoped to what that maps to on its provider.
    pub fn live_task_candidates(
        &self,
        db: &Database,
        accounts: &[String],
        model: Option<&str>,
    ) -> Vec<crate::task_agents::Candidate> {
        let reads: Vec<Result<crate::usage::AccountUsage>> = std::thread::scope(|scope| {
            let handles: Vec<_> = accounts
                .iter()
                .map(|id| {
                    let rt = self.clone();
                    scope.spawn(move || rt.account_usage(id))
                })
                .collect();
            handles
                .into_iter()
                .map(|h| {
                    h.join()
                        .unwrap_or_else(|_| Err("usage read panicked".into()))
                })
                .collect()
        });
        let expired = auth_expired_accounts();
        accounts
            .iter()
            .zip(reads)
            .map(|(id, read)| {
                task_candidate(
                    &db.accounts,
                    &db.preferences.model_configuration,
                    id,
                    model,
                    Some(read),
                    &expired,
                )
            })
            .collect()
    }
    fn read_account_usage(&self, account_id: &str) -> Result<crate::usage::AccountUsage> {
        let i = self.0.lock().unwrap();
        let account =
            i.db.accounts
                .iter()
                .find(|a| a.id == account_id)
                .ok_or("Account not found")?
                .clone();
        let root = i.root.clone();
        drop(i);
        #[cfg(test)]
        if let Some(fake) = test_usage::get(account_id) {
            return fake;
        }
        // Footer, settings and companions can request the same namespace together.
        // Serialize its provider/token refresh and briefly share the completed result.
        type CachedUsage = Option<(std::time::Instant, Result<crate::usage::AccountUsage>)>;
        type UsageSlot = std::sync::Arc<std::sync::Mutex<CachedUsage>>;
        static READS: std::sync::OnceLock<
            std::sync::Mutex<std::collections::HashMap<(String, PathBuf), UsageSlot>>,
        > = std::sync::OnceLock::new();
        let home = account
            .config_home
            .clone()
            .unwrap_or_else(|| root.join("accounts").join(&account.id));
        let key = (account.provider.clone(), home);
        let slot = READS
            .get_or_init(Default::default)
            .lock()
            .unwrap()
            .entry(key)
            .or_default()
            .clone();
        let mut cached = slot.lock().unwrap();
        if let Some((at, result)) = cached.as_ref() {
            if at.elapsed() < Duration::from_secs(2) {
                return result.clone();
            }
        }
        let result = match account.provider.as_str() {
            "claude" => command(&account, &root).and_then(crate::usage::read_claude),
            "codex" => command(&account, &root).and_then(crate::usage::read),
            "antigravity" => command(&account, &root).and_then(crate::usage::read_antigravity),
            "copilot" => crate::usage::read_copilot(),
            _ => Err(format!("{} does not expose a supported quota reader in Freddai yet. Usage and reset time are unknown.",account.provider)),
        };
        if let Err(e) = &result {
            crate::usage::log_failure(&account.provider, "account_usage", e, "", "");
        }
        match &result {
            Ok(_) => set_auth_expired(&account.id, false),
            Err(e) if crate::usage::is_auth_error(e) => set_auth_expired(&account.id, true),
            Err(_) => {}
        }
        *cached = Some((std::time::Instant::now(), result.clone()));
        result
    }

    /// Real sign-in validation for Settings. For Codex, `codex login status` only checks that credentials exist,
    /// so the token is validated by a live usage read (which refreshes it). Other providers use `auth_status`.
    pub fn auth_check(&self, account_id: &str) -> Result<crate::usage::AuthState> {
        use crate::usage::AuthState;
        let provider = self
            .0
            .lock()
            .unwrap()
            .db
            .accounts
            .iter()
            .find(|a| a.id == account_id)
            .ok_or("Account not found")?
            .provider
            .clone();
        if !self.auth_status(account_id)? {
            return Ok(AuthState::Required);
        }
        if provider != "codex" {
            return Ok(AuthState::Valid);
        }
        let state = crate::usage::classify_validation(&self.account_usage(account_id));
        if let AuthState::Unverified { error } = &state {
            eprintln!("[auth_check] ev=auth.unverified account={account_id} error={error:?}");
        }
        Ok(state)
    }

    pub fn auth_status(&self, account_id: &str) -> Result<bool> {
        let i = self.0.lock().unwrap();
        let a =
            i.db.accounts
                .iter()
                .find(|a| a.id == account_id)
                .ok_or("Account not found")?
                .clone();
        let root = i.root.clone();
        drop(i);
        check_auth(command(&a, &root)?, &a.provider)
    }

    pub fn save_schedule(&self, schedule: crate::schedules::Schedule) -> Result<()> {
        self.save_schedule_returning(schedule).map(|_| ())
    }
    pub fn save_schedule_returning(
        &self,
        mut schedule: crate::schedules::Schedule,
    ) -> Result<crate::schedules::Schedule> {
        self.save_schedule_with(|db| {
            schedule.options.schedule_permission_only = schedule.options.permission_mode
                == Some(PermissionMode::Bypass)
                && db
                    .schedules
                    .iter()
                    .any(|old| old.id == schedule.id && old.options.schedule_permission_only);
            Ok(schedule)
        })
    }
    pub(crate) fn save_schedule_with(
        &self,
        build: impl FnOnce(&Database) -> Result<crate::schedules::Schedule>,
    ) -> Result<crate::schedules::Schedule> {
        let mut i = self.0.lock().unwrap();
        let mut schedule = build(&i.db)?;
        if schedule.options.schedule_permission_only {
            schedule.validate_scoped_permission(&i.db)?;
        }
        if schedule.prompt.trim().is_empty() || schedule.name.trim().is_empty() {
            return Err("Enter a schedule name and prompt".into());
        }
        if !schedule.models.is_empty() {
            if schedule.models.len() > crate::schedules::MAX_SCHEDULE_MODELS {
                return Err(format!(
                    "Use at most {} models in a schedule's model sequence",
                    crate::schedules::MAX_SCHEDULE_MODELS
                ));
            }
            for (n, entry) in schedule.models.iter().enumerate() {
                let n = n + 1;
                if entry.reserve_percent.is_some_and(|limit| limit > 100) {
                    return Err(format!(
                        "Model {n}: remaining usage limit must be between 0 and 100%"
                    ));
                }
                let account =
                    i.db.accounts
                        .iter()
                        .find(|a| a.id == entry.account)
                        .ok_or_else(|| format!("Model {n}: unknown account {:?}", entry.account))?;
                crate::model_levels::level(entry.model.as_deref())
                    .map_err(|e| format!("Model {n}: {e}"))?;
                if entry
                    .model
                    .as_ref()
                    .is_some_and(|m| m.trim().is_empty() || m.len() > 200)
                {
                    return Err(format!("Model {n}: invalid model ID"));
                }
                if entry.effort.is_some() || entry.speed.as_deref().is_some_and(|v| !v.is_empty()) {
                    crate::provider_capabilities::resolve(&account.provider)
                        .and_then(|c| {
                            c.validate_controls(
                                false,
                                entry.effort.as_deref(),
                                entry.speed.as_deref(),
                            )
                        })
                        .map_err(|e| format!("Model {n}: {e}"))?;
                }
            }
            // The primary entry defines the schedule's stable account; fallbacks only ever apply at fire time.
            schedule.account = schedule.models[0].account.clone();
            schedule.routing = "fixed".into();
        }
        if !i.db.projects.iter().any(|p| p.id == schedule.project)
            || !i.db.accounts.iter().any(|a| a.id == schedule.account)
        {
            return Err("Choose an existing project and stable account".into());
        }
        // Counts are host-owned. Never let stale or forged UI history reset a run limit.
        schedule.runs = if schedule.id.is_empty() {
            Vec::new()
        } else {
            i.db.schedules
                .iter()
                .find(|s| s.id == schedule.id)
                .ok_or("Schedule not found")?
                .runs
                .clone()
        };
        for run in &mut schedule.runs {
            if [
                "done",
                "failed",
                "interrupted",
                "stopped",
                "blocked",
                "skipped",
                "missed",
                "archived",
            ]
            .contains(&run.state.as_str())
            {
                run.finished = true;
            }
            if !matches!(schedule.notifications.as_deref(), Some("all" | "important")) {
                for notice in &mut run.notices {
                    notice.delivered = true;
                }
            }
        }
        schedule.validate_delivery(&i.db.sessions)?;
        if schedule.new_chat {
            schedule.thread = None;
        }
        schedule.next_due = schedule.next_automatic(now())?.unwrap_or(0);
        if schedule.next_due == 0 {
            schedule.enabled = false;
        }
        if !["fixed", "project"].contains(&schedule.routing.as_str()) {
            return Err("Invalid schedule routing".into());
        }
        schedule.options.scheduled = true;
        schedule.run_now = None;
        if schedule.id.is_empty() {
            schedule.id = id();
            schedule.runs.clear();
            i.db.schedules.push(schedule.clone())
        } else {
            let old =
                i.db.schedules
                    .iter_mut()
                    .find(|s| s.id == schedule.id)
                    .ok_or("Schedule not found")?;
            *old = schedule.clone();
        }
        self.0.commit(i)?;
        Ok(schedule)
    }
    pub fn schedule_action(&self, sid: &str, action: &str) -> Result<()> {
        self.schedule_action_with(sid, action, |_| Ok(()))
    }
    pub(crate) fn schedule_action_with(
        &self,
        sid: &str,
        action: &str,
        check: impl FnOnce(&crate::schedules::Schedule) -> Result<()>,
    ) -> Result<()> {
        let mut i = self.0.lock().unwrap();
        let index =
            i.db.schedules
                .iter()
                .position(|s| s.id == sid)
                .ok_or("Schedule not found")?;
        check(&i.db.schedules[index])?;
        if action == "delete" {
            i.db.schedules.remove(index);
            return self.0.commit(i);
        }
        let s = &mut i.db.schedules[index];
        match action {
            "pause" => s.enabled = false,
            "resume" => {
                let due = s.next_automatic(now())?.ok_or(
                    "This routine has ended. Extend or clear its stopping condition first.",
                )?;
                s.next_due = due;
                s.enabled = true;
            }
            "run" => {
                if s.run_limit_reached() {
                    return Err("Run limit reached. Increase or remove the limit first.".into());
                }
                s.run_now = Some(now());
            }
            _ => return Err("Unsupported schedule action".into()),
        }
        self.0.commit(i)
    }
    pub fn schedule_notifications(&self) -> Vec<crate::schedules::Notice> {
        self.0
            .lock()
            .unwrap()
            .db
            .schedules
            .iter()
            .flat_map(|s| s.runs.iter())
            .flat_map(|r| r.notices.iter())
            .filter(|n| !n.delivered)
            .take(20)
            .cloned()
            .collect()
    }
    pub fn acknowledge_schedule_notification(&self, notice: &str) -> Result<()> {
        let mut i = self.0.lock().unwrap();
        if let Some(n) =
            i.db.schedules
                .iter_mut()
                .flat_map(|s| s.runs.iter_mut())
                .flat_map(|r| r.notices.iter_mut())
                .find(|n| n.id == notice)
        {
            n.delivered = true;
        }
        self.0.commit(i)
    }
    pub fn scheduler_tick(&self) {
        self.scheduler_tick_with_review(crate::proactive_review::start);
    }
    fn scheduler_tick_with_review(
        &self,
        start_review: impl Fn(Runtime, crate::schedules::Schedule, String, u64),
    ) {
        let mut dispatch = Vec::new();
        {
            let mut i = self.0.lock().unwrap();
            if i.shutting_down {
                return;
            }
            // Unfinished routine runs read their thread's last reply: load only those transcripts.
            let open_runs: Vec<String> =
                i.db.schedules
                    .iter()
                    .flat_map(|s| s.runs.iter())
                    .filter(|r| !r.finished)
                    .map(|r| r.id.clone())
                    .collect();
            if !open_runs.is_empty() {
                let needed: Vec<String> =
                    i.db.sessions
                        .iter()
                        .filter(|s| {
                            !s.messages_loaded && s.requests.iter().any(|r| open_runs.contains(r))
                        })
                        .map(|s| s.id.clone())
                        .collect();
                for id in needed {
                    if let Err(e) = i.g.load_transcript(&id) {
                        preferences_log(
                            &i.root,
                            &format!(
                                "ev=storage.load_failed phase=scheduler thread={id} error={e:?}"
                            ),
                        );
                    }
                }
            }
            // Only schedules are mutated here: snapshot just them (not every session and message) to detect changes.
            let before = serde_json::to_value(&i.db.schedules).unwrap();
            let time = now();
            let root = i.root.clone();
            // Split borrow: schedules mutably, sessions read-only.
            let inner = &mut *i;
            let sessions = &inner.db.sessions;
            for s in &mut inner.db.schedules {
                // observe_session only touches unfinished runs, so a schedule with none has nothing to observe.
                if s.runs.iter().any(|r| !r.finished) {
                    for session in sessions {
                        s.observe_session(session);
                    }
                }
                for run in &mut s.runs {
                    if run.finished {
                        continue;
                    }
                    if s.id == crate::proactive_review::SCHEDULE_ID
                        && run.state == "running"
                        && run.session.is_none()
                    {
                        if !crate::proactive_review::running(&root, &run.id) {
                            run.state = "interrupted".into();
                            run.reason = Some("The host restarted during the daily review.".into());
                            run.queue_notice(&s.name, Some("important"), "");
                            run.finished = true;
                        }
                        continue;
                    }
                    if run.state == "dispatching" && run.session.is_none() {
                        run.state = "uncertain".into();
                        run.reason = Some(
                            "Host restarted during dispatch. Inspect history before running again."
                                .into(),
                        );
                    }
                    run.queue_notice(&s.name, s.notifications.as_deref(), "");
                }
                if s.run_limit_reached() {
                    s.enabled = false;
                    s.next_due = 0;
                    s.run_now = None;
                    continue;
                }
                if !s.allows_automatic_at(time).unwrap_or(false) {
                    s.enabled = false;
                    s.next_due = 0;
                }
                if s.run_now.is_none() && (!s.enabled || s.next_due > time) {
                    continue;
                }
                let manual = s.run_now.take();
                let due = manual.unwrap_or(s.next_due);
                let occurrence = format!("{}:{}", s.id, due);
                if manual.is_none() {
                    s.next_due = match s.next_automatic(time) {
                        Ok(Some(n)) => n,
                        Ok(None) => {
                            s.enabled = false;
                            0
                        }
                        Err(e) => {
                            s.enabled = false;
                            s.runs.push(crate::schedules::Run {
                                id: occurrence,
                                due,
                                state: "blocked".into(),
                                session: None,
                                reason: Some(e),
                                ..Default::default()
                            });
                            continue;
                        }
                    };
                }
                if s.runs.iter().any(|r| {
                    r.id == occurrence
                        || (manual.is_none()
                            && crate::schedules::wall_slot(r.due, &s.timezone)
                                == crate::schedules::wall_slot(due, &s.timezone))
                }) {
                    continue;
                }
                let target_busy = s.id != crate::proactive_review::SCHEDULE_ID
                    && s.target_thread(sessions).ok().flatten().is_some_and(|t| {
                        ["starting", "running", "waiting"].contains(&t.status.as_str())
                    });
                let overlapping = target_busy
                    || s.runs
                        .iter()
                        .any(|r| ["starting", "running", "waiting"].contains(&r.state.as_str()));
                let missed = time.saturating_sub(due) > 60_000;
                let state = if overlapping {
                    "skipped"
                } else if missed {
                    "missed"
                } else {
                    "dispatching"
                };
                s.runs.push(crate::schedules::Run {
                    id: occurrence.clone(),
                    due,
                    state: state.into(),
                    session: None,
                    reason: if overlapping {
                        Some(if target_busy {
                            "The selected thread is busy".into()
                        } else {
                            "Previous run is still active".into()
                        })
                    } else if missed {
                        Some("Host was offline or asleep. Run now explicitly to catch up.".into())
                    } else {
                        None
                    },
                    ..Default::default()
                });
                if state == "dispatching" {
                    dispatch.push((s.clone(), occurrence, manual.is_some()));
                }
            }
            let changed = before != serde_json::to_value(&i.db.schedules).unwrap();
            i.metadata_changed(changed);
            if changed && self.0.commit(i).is_err() {
                return;
            }
        }
        for (s, occurrence, manual) in dispatch {
            let db = self.snapshot();
            let p = db.projects.iter().find(|p| p.id == s.project);
            let mut account = s.routed_account(p).map(str::to_owned);
            let mut options = s.options.clone();
            options.scheduled = true;
            options.request_id = Some(occurrence.clone());
            let mut gate = if db
                .schedules
                .iter()
                .find(|current| current.id == s.id)
                .is_some_and(|current| current.run_limit_reached())
            {
                Some(String::from("Run limit reached before dispatch"))
            } else if !manual
                && !db
                    .schedules
                    .iter()
                    .find(|current| current.id == s.id)
                    .is_some_and(|current| current.allows_automatic_at(now()).unwrap_or(false))
            {
                Some(String::from("Routine ended before dispatch"))
            } else {
                None
            };
            if s.id == crate::proactive_review::SCHEDULE_ID {
                if let Some(error) = gate {
                    self.finish_proactive_review(&occurrence, Err(error.into()));
                } else {
                    let mut i = self.0.lock().unwrap();
                    let Some(run) =
                        i.db.schedules
                            .iter_mut()
                            .find(|current| current.id == s.id)
                            .and_then(|current| {
                                current.runs.iter_mut().find(|run| run.id == occurrence)
                            })
                    else {
                        continue;
                    };
                    run.state = "running".into();
                    if self.0.commit(i).is_ok() {
                        start_review(self.clone(), s, occurrence, now());
                    }
                }
                continue;
            }
            let target = s.target_thread(&db.sessions);
            // Model sequence: read quota here, on the scheduler thread, with no runtime lock held.
            let mut fallback: Option<String> = None;
            if gate.is_none() && target.is_ok() && !s.models.is_empty() {
                match self.apply_model_sequence(
                    &db,
                    &s,
                    &occurrence,
                    &mut options,
                    target.as_ref().is_ok_and(|t| t.is_some()),
                ) {
                    Ok((chosen, notice)) => {
                        account = Some(chosen);
                        fallback = notice;
                    }
                    Err(reason) => gate = Some(reason),
                }
            }
            if let Some((mode, reason)) = schedule_fire_mode(
                &options,
                target.as_ref().is_ok_and(|t| t.is_none()),
                p.is_some_and(|p| p.is_chief()),
                account
                    .as_deref()
                    .and_then(|a| db.accounts.iter().find(|x| x.id == a))
                    .map(|a| a.provider.as_str())
                    .unwrap_or(""),
            ) {
                preferences_log(&self.root_dir(), &format!("ev=permission.resolved kind=schedule_fire schedule={} stored=None provider={} resolved={mode:?} reason={reason}",
                    s.id, account.as_deref().and_then(|a| db.accounts.iter().find(|x| x.id == a)).map(|a| a.provider.as_str()).unwrap_or("-")));
                options.permission_mode = Some(mode);
            }
            // No runtime lock is held here (same as the permission.resolved line above), so `root_dir` is safe.
            let dispatch_line = format!("ev=schedule.dispatch schedule={} run={occurrence} trigger={} mode={:?} scoped={} new_chat={}",
                s.id, if manual { "manual" } else { "cron" }, options.permission_mode, options.schedule_permission_only, s.new_chat);
            let result = if let Some(gate) = gate {
                Err(gate.into())
            } else {
                match account {
                    Some(account) => match target {
                        Ok(thread) => self.launch_with(
                            s.project.clone(),
                            Some(account),
                            s.prompt.clone(),
                            thread.map(|t| t.id.clone()),
                            options,
                        ),
                        Err(error) => Err(error),
                    },
                    None => Err("Project account is unavailable".into()),
                }
            };
            match &result {
                Ok(_) => preferences_log(&self.root_dir(), &dispatch_line),
                Err(error) => preferences_log(
                    &self.root_dir(),
                    &format!("{dispatch_line} error={error:?}"),
                ),
            }
            let mut i = self.0.lock().unwrap();
            if let Some(run) =
                i.db.schedules
                    .iter_mut()
                    .find(|x| x.id == s.id)
                    .and_then(|x| x.runs.iter_mut().find(|r| r.id == occurrence))
            {
                run.note = fallback.clone();
                match result {
                    Ok(id) => {
                        if let Some(body) = fallback {
                            // Loud on purpose: a reroute is never silent, whatever the routine's notification setting.
                            run.notices.push(crate::schedules::Notice {
                                id: format!("{occurrence}:model_fallback"),
                                title: format!("{} · Used a fallback model", s.name),
                                body,
                                session: Some(id.clone()),
                                delivered: false,
                            });
                        }
                        run.session = Some(id);
                        if !run.finished && run.state == "dispatching" {
                            run.state = "starting".into();
                        }
                    }
                    Err(e) => {
                        run.state = "blocked".into();
                        run.reason = Some(e)
                    }
                }
            }
            if let Some(schedule) = i.db.schedules.iter_mut().find(|x| x.id == s.id) {
                for run in &mut schedule.runs {
                    run.queue_notice(&schedule.name, schedule.notifications.as_deref(), "");
                    if ["blocked", "skipped", "missed"].contains(&run.state.as_str()) {
                        run.finished = true;
                    }
                }
                if schedule.run_limit_reached() {
                    schedule.enabled = false;
                    schedule.next_due = 0;
                    schedule.run_now = None;
                }
            }
            let _ = self.0.commit(i);
        }
    }
    pub(crate) fn finish_proactive_review(&self, occurrence: &str, result: Result<usize>) {
        let thread = self.commander_project().and_then(|project| {
            let store = crate::commander::store_for(self, &project).ok()?;
            match crate::commander::main_thread_pub(self, &store, &project.id) {
                Ok(thread) => thread,
                Err(error) => {
                    preferences_log(
                        &self.root_dir(),
                        &format!("ev=proactive_review.chat_lookup_failed error={error:?}"),
                    );
                    None
                }
            }
        });
        let mut i = self.0.lock().unwrap();
        let root = i.root.clone();
        let Some(run) =
            i.db.schedules
                .iter_mut()
                .find(|s| s.id == crate::proactive_review::SCHEDULE_ID)
                .and_then(|s| s.runs.iter_mut().find(|r| r.id == occurrence))
        else {
            return;
        };
        run.finished = true;
        run.session = thread;
        let notice = match result {
            Ok(0) => {
                run.state = "done".into();
                None
            }
            Ok(count) => {
                run.state = "done".into();
                Some((
                    "Daily workflow suggestions",
                    format!("{count} suggestion(s) in Master Chief chat."),
                ))
            }
            Err(error) => {
                preferences_log(
                    &root,
                    &format!("ev=proactive_review.incomplete run={occurrence} error={error:?}"),
                );
                run.state = "failed".into();
                run.reason = Some(error.clone());
                Some(("Daily workflow review incomplete", error))
            }
        };
        if let Some((title, body)) = notice {
            run.notices.push(crate::schedules::Notice {
                id: format!("{occurrence}:review"),
                title: title.into(),
                body,
                session: run.session.clone(),
                delivered: false,
            });
        }
        if let Err(error) = self.0.commit(i) {
            preferences_log(
                &self.root_dir(),
                &format!("ev=proactive_review.run_write_failed run={occurrence} error={error:?}"),
            );
        }
    }
    /// Picks the model-sequence entry for one scheduled run and applies it to `options`.
    /// Returns the account to launch with and, when the chosen entry is not the primary, the notice text.
    /// Blocking provider reads happen here, so callers must hold no runtime lock.
    fn apply_model_sequence(
        &self,
        db: &Database,
        s: &crate::schedules::Schedule,
        occurrence: &str,
        options: &mut LaunchOptions,
        existing_thread: bool,
    ) -> Result<(String, Option<String>)> {
        let root = self.0.lock().unwrap().root.clone();
        let project_model = db
            .projects
            .iter()
            .find(|p| p.id == s.project)
            .and_then(|p| p.model.clone());
        let name = |index: usize| {
            db.accounts
                .iter()
                .find(|a| a.id == s.models[index].account)
                .map(|a| a.name.clone())
                .unwrap_or_else(|| s.models[index].account.clone())
        };
        let choice = crate::schedules::choose_model(&s.models, |_, entry| {
            let provider = db
                .accounts
                .iter()
                .find(|a| a.id == entry.account)
                .map(|a| a.provider.as_str())
                .unwrap_or("");
            let usage = self.account_usage(&entry.account)?;
            let scope = schedule_entry_scope(db, provider, project_model.as_deref(), entry);
            crate::schedules::remaining_percent(&usage.windows, &scope)
                .ok_or_else(|| format!("no usage window applies to model {scope:?}"))
        })?;
        for (index, reason) in &choice.unknown {
            preferences_log(&root, &format!("ev=schedule_model_usage_unknown schedule={} occurrence={occurrence} entry={index} account={} reason={reason:?} counted_as=available", s.id, s.models[*index].account));
        }
        let entry = &s.models[choice.index];
        let primary = &s.models[0];
        if choice.index == 0 || entry.account == primary.account {
            if entry.model.is_some() {
                options.model = entry.model.clone();
            }
            if entry.effort.is_some() {
                options.effort = entry.effort.clone();
            }
            if entry.speed.is_some() {
                options.speed = entry.speed.clone();
            }
        } else {
            // A different provider must not inherit the primary's provider-specific model or controls.
            options.model = entry.model.clone();
            options.effort = entry.effort.clone();
            options.speed = entry.speed.clone();
        }
        // Existing threads keep their own account unless asked to switch (and re-apply the controls above).
        if existing_thread {
            options.agent = Some(entry.account.clone());
        }
        if choice.index == 0 {
            return Ok((entry.account.clone(), None));
        }
        let skipped = choice
            .skipped
            .iter()
            .map(|k| {
                format!(
                    "{{\"entry\":{},\"account\":{:?},\"remaining_percent\":{:.1}}}",
                    k.index, s.models[k.index].account, k.remaining
                )
            })
            .collect::<Vec<_>>()
            .join(",");
        preferences_log(&root, &format!(
            "ev=schedule_model_fallback schedule={} occurrence={occurrence} skipped=[{skipped}] chosen_entry={} chosen_account={} chosen_model={:?}",
            s.id, choice.index, entry.account, entry.model));
        let why = choice
            .skipped
            .iter()
            .map(|k| {
                format!(
                    "{} was at {}% left",
                    name(k.index),
                    k.remaining.round() as i64
                )
            })
            .collect::<Vec<_>>()
            .join(", ");
        let on = match entry
            .model
            .as_deref()
            .filter(|m| !m.starts_with("freddai-level:"))
        {
            Some(model) => format!("{} ({model})", name(choice.index)),
            None => name(choice.index),
        };
        Ok((
            entry.account.clone(),
            Some(format!("{why}, so this ran on {on}.")),
        ))
    }
    /// Starts a hidden analysis thread (`origin.kind == HIDDEN_ANALYSIS`): never listed by snapshots or MCP.
    pub fn launch_hidden(
        &self,
        project: String,
        account: Option<String>,
        prompt: String,
        mut options: LaunchOptions,
    ) -> Result<String> {
        options.origin = Some(Origin {
            kind: HIDDEN_ANALYSIS.into(),
            thread: None,
        });
        options.attachments.clear();
        options.worktree = false;
        // Ask mode: any write or tool approval parks the thread as `waiting`, which `hidden_result` reports as an error.
        options.permission_mode = Some(PermissionMode::Ask);
        self.launch_with(project, account, prompt, None, options)
    }
    /// Poll a hidden thread: `{state:"running"}` or `{state:"done",text}` or `{state:"error",error}`.
    pub fn hidden_result(&self, sid: &str) -> Result<Value> {
        let mut i = self.0.lock().unwrap();
        i.g.load_transcript(sid)?;
        let s =
            i.db.sessions
                .iter()
                .find(|s| s.id == sid && is_hidden(s))
                .ok_or("Hidden thread not found")?;
        if s.pending.is_some() || s.status == "waiting" {
            return Ok(
                json!({"state":"error","error":"The analysis agent asked for permission, which is not allowed for a read-only analysis"}),
            );
        }
        match s.status.as_str() {
            "done" => {
                let text = s
                    .messages
                    .iter()
                    .rev()
                    .find(|m| m.role == "assistant")
                    .map(|m| m.text.to_string())
                    .unwrap_or_default();
                if text.trim().is_empty() {
                    Ok(
                        json!({"state":"error","error":"The analysis agent finished without a reply"}),
                    )
                } else {
                    Ok(json!({"state":"done","text":text}))
                }
            }
            "failed" | "interrupted" | "stopped" | "blocked" => Ok(
                json!({"state":"error","error":s.error.clone().unwrap_or_else(|| format!("The analysis thread ended with status {}", s.status))}),
            ),
            _ => Ok(json!({"state":"running"})),
        }
    }
    /// Permanently removes one hidden thread, or every hidden thread when `sid` is None (crash leftovers).
    pub fn purge_hidden(&self, sid: Option<&str>) -> Result<usize> {
        let ids: Vec<String> = {
            let i = self.0.lock().unwrap();
            i.db.sessions
                .iter()
                .filter(|s| is_hidden(s) && sid.is_none_or(|x| x == s.id))
                .map(|s| s.id.clone())
                .collect()
        };
        for id in &ids {
            if let Some(tx) = self.0.lock().unwrap().running.get(id) {
                let _ = tx.send(Control::Cancel);
            }
            self.thread_action(id, "purge", None)?;
        }
        Ok(ids.len())
    }
    pub fn stage_attachments(
        &self,
        paths: Vec<String>,
    ) -> Result<Vec<crate::attachments::Attachment>> {
        let root = self.0.lock().unwrap().root.clone();
        crate::attachments::import(&root, &paths)
    }
    pub fn thread_action(&self, sid: &str, action: &str, project: Option<&str>) -> Result<()> {
        let started = std::time::Instant::now();
        let mut lock_wait_ms = 0.0;
        let result = self.thread_action_inner(sid, action, project, started, &mut lock_wait_ms);
        let held_ms = (crate::timing::ms(started) - lock_wait_ms).max(0.0);
        match &result {
            Ok(()) => crate::timing::log("host", format_args!("ev=thread_action session={sid} action={action} lock_wait_ms={lock_wait_ms:.2} held_ms={held_ms:.2} result=ok")),
            Err(e) => crate::timing::log("host", format_args!("ev=thread_action session={sid} action={action} lock_wait_ms={lock_wait_ms:.2} held_ms={held_ms:.2} result=err error={:?}", e.to_string())),
        }
        result
    }
    fn thread_action_inner(
        &self,
        sid: &str,
        action: &str,
        project: Option<&str>,
        started: std::time::Instant,
        lock_wait_ms: &mut f64,
    ) -> Result<()> {
        let _guard = QUEUE_LOCK.lock().unwrap();
        let mut i = self.0.lock().unwrap();
        *lock_wait_ms = crate::timing::ms(started);
        if i.shutting_down {
            return Err("Host is upgrading. Try again shortly.".into());
        }
        let current =
            i.db.sessions
                .iter()
                .find(|s| s.id == sid)
                .ok_or("Thread not found")?;
        if action == "clear_status" {
            if current.pending.is_some()
                || i.running.contains_key(sid)
                || !matches!(current.status.as_str(), "failed" | "done")
            {
                return Err("This thread has no finished status to clear".into());
            }
            let session = i.db.sessions.iter_mut().find(|s| s.id == sid).unwrap();
            let previous = std::mem::replace(&mut session.status, "idle".into());
            let sid = sid.to_owned();
            return self.0.commit_or(i, move |i| {
                if let Some(s) =
                    i.db.sessions
                        .iter_mut()
                        .find(|s| s.id == sid && s.status == "idle")
                {
                    s.status = previous;
                }
            });
        }
        if action == "dismiss_failure" {
            eprintln!(
                "{}",
                serde_json::json!({"event":"thread.dismiss_failure.requested","session":sid,"status":current.status,"pending":current.pending.is_some(),"running":i.running.contains_key(sid)})
            );
            if current.pending.is_some()
                || i.running.contains_key(sid)
                || current.status != "failed"
            {
                eprintln!(
                    "{}",
                    serde_json::json!({"event":"thread.dismiss_failure.rejected","session":sid,"status":current.status,"pending":current.pending.is_some(),"running":i.running.contains_key(sid)})
                );
                return Err("This thread has no failure to dismiss".into());
            }
            eprintln!(
                "{}",
                serde_json::json!({"event":"thread.dismiss_failure.applied","session":sid,"before":"failed","after":"done"})
            );
            let session = i.db.sessions.iter_mut().find(|s| s.id == sid).unwrap();
            let previous = (
                std::mem::replace(&mut session.status, "done".into()),
                session.error.take(),
            );
            session.dismissed_error = Some(
                previous
                    .1
                    .clone()
                    .filter(|e| !e.trim().is_empty())
                    .unwrap_or_else(|| "This turn failed.".into()),
            );
            let sid = sid.to_owned();
            return self.0.commit_or(i, move |i| {
                if let Some(s) =
                    i.db.sessions
                        .iter_mut()
                        .find(|s| s.id == sid && s.status == "done" && s.dismissed_error.is_some())
                {
                    s.status = previous.0;
                    s.error = previous.1;
                    s.dismissed_error = None;
                }
            });
        }
        // Pinning is presentation metadata: never interrupt a turn or pause its queue.
        if ["pin", "unpin"].contains(&action) {
            if current.deleted_at.is_some() {
                return Err("Restore this thread first".into());
            }
            let pinned = i.db.sessions.iter_mut().find(|s| s.id == sid).unwrap();
            let now_pinned = action == "pin";
            let previous = std::mem::replace(&mut pinned.pinned, now_pinned);
            let sid = sid.to_owned();
            return self.0.commit_or(i, move |i| {
                if let Some(s) =
                    i.db.sessions
                        .iter_mut()
                        .find(|s| s.id == sid && s.pinned == now_pinned)
                {
                    s.pinned = previous;
                }
            });
        }
        if !["archive", "delete", "purge"].contains(&action)
            && (i.running.contains_key(sid)
                || ["starting", "running", "waiting"].contains(&current.status.as_str()))
        {
            return Err("Stop this thread before changing it.".into());
        }
        if action == "move" {
            let target = project.ok_or("Choose a project")?;
            if !i.db.projects.iter().any(|p| p.id == target) {
                return Err("Project not found".into());
            }
            if current.deleted_at.is_some() {
                return Err("Restore this thread first".into());
            }
        }
        let previous = i.db.clone();
        if action == "purge" {
            i.db.sessions.retain(|s| s.id != sid);
            i.db.queues.retain(|q| q.session != sid);
            for schedule in &mut i.db.schedules {
                for run in &mut schedule.runs {
                    if run.session.as_deref() == Some(sid) {
                        run.session = None;
                        run.state = "interrupted".into();
                        run.reason = Some("Thread permanently deleted".into());
                    }
                }
            }
            if let Err(error) = write_db(&i) {
                i.db = previous;
                return Err(error);
            }
            if let Some(tx) = i.running.get(sid) {
                let _ = tx.send(Control::Cancel);
            }
            return Ok(());
        }
        if ["archive", "delete"].contains(&action)
            && crate::carried_request::is_carried(current.pending.as_ref())
        {
            i.load_transcript(sid)?;
            let root = i.root.clone();
            if let Some(s) = i.db.sessions.iter_mut().find(|s| s.id == sid) {
                drop_carried(s, "thread_action", &root);
            }
        }
        let session = i.db.sessions.iter_mut().find(|s| s.id == sid).unwrap();
        match action {
            "archive" => {
                session.archived = true;
                if ["starting", "running", "waiting"].contains(&session.status.as_str()) {
                    session.status = "interrupted".into();
                }
                session.pending = None;
            }
            "unarchive" => session.archived = false,
            "delete" => {
                session.deleted_at = Some(now());
                session.status = "interrupted".into();
                session.pending = None;
            }
            "restore" => session.deleted_at = None,
            "move" => {
                if session.execution_project.is_none() {
                    session.execution_project = Some(session.project.clone());
                }
                session.project = project.unwrap().into();
            }
            _ => return Err("Unknown thread action".into()),
        }
        let root = i.root.clone();
        if let Some(queue) = i.db.queues.iter_mut().find(|q| q.session == sid) {
            queue.pause(&root, "thread_action");
        }
        if let Err(error) = write_db(&i) {
            i.db = previous;
            return Err(error);
        }
        // Persist removal first. A stale/disconnected worker must never block deletion.
        // The turn supervisor reaps the process group asynchronously on cancellation.
        if ["archive", "delete"].contains(&action) {
            if let Some(tx) = i.running.get(sid) {
                let _ = tx.send(Control::Cancel);
            }
        }
        Ok(())
    }
    /// Raise read cursors to `max(existing, at)`. Unknown threads are skipped (reported in the return value);
    /// a cursor never moves backwards. Only sessions whose cursor changed are marked changed for delta snapshots.
    pub fn merge_read(&self, cursors: &[(String, u64)]) -> Result<Vec<String>> {
        let mut guard = self.0.inner.lock().unwrap();
        let i: &mut Inner = &mut guard;
        let mut unknown = vec![];
        let mut changed = vec![];
        for (sid, at) in cursors {
            match i.db.sessions.iter_mut().find(|s| &s.id == sid) {
                None => unknown.push(sid.clone()),
                Some(s) if s.read_at.map_or(true, |old| *at > old) => {
                    s.read_at = Some(*at);
                    changed.push(sid.clone());
                }
                Some(_) => {}
            }
        }
        if !changed.is_empty() {
            i.revision += 1;
            let rev = i.revision;
            i.changes.publish(rev);
            for sid in changed {
                i.session_rev.insert(sid, rev);
            }
            i.dirty.store(true, Ordering::SeqCst);
        }
        Ok(unknown)
    }
    pub fn mark_read(&self, sid: &str, at: u64) -> Result<()> {
        if self.merge_read(&[(sid.to_string(), at)])?.is_empty() {
            Ok(())
        } else {
            Err("Thread not found".into())
        }
    }
    pub fn rename_session(&self, sid: &str, title: &str) -> Result<()> {
        let title = title.trim();
        if title.is_empty() {
            return Err("Thread name cannot be empty".into());
        }
        let mut i = self.0.lock().unwrap();
        let session =
            i.db.sessions
                .iter_mut()
                .find(|s| s.id == sid)
                .ok_or("Thread not found")?;
        let previous = (session.title.clone(), session.title_manual);
        session.title = title.to_owned();
        session.title_manual = Some(true);
        let sid = sid.to_owned();
        let applied = title.to_owned();
        self.0.commit_or(i, move |i| {
            if let Some(session) =
                i.db.sessions
                    .iter_mut()
                    .find(|s| s.id == sid && s.title == applied)
            {
                session.title = previous.0;
                session.title_manual = previous.1;
            }
        })
    }
    /// Applies a provider-supplied title unless the user owns the name. Every outcome is
    /// logged (`thread_title.applied` / `.skipped` / `.failed`) so a missing title is visible in native.log.
    fn auto_title(&self, sid: &str, provider: &str, title: &str) {
        let log = |ev: &str, detail: &str| {
            crate::timing::log(
                "host",
                format_args!("ev=thread_title.{ev} session={sid} provider={provider} {detail}"),
            )
        };
        let Some(title) = crate::thread_title::clean(title) else {
            return log("failed", "reason=empty_title");
        };
        let mut i = self.0.lock().unwrap();
        if let Err(e) = i.g.load_transcript(sid) {
            return log("failed", &format!("reason=load_failed error={e:?}"));
        }
        let Some(session) = i.db.sessions.iter_mut().find(|s| s.id == sid) else {
            return log("failed", "reason=thread_not_found");
        };
        // Older workspaces have no ownership flag. Only replace their original prompt title.
        let original = session
            .messages
            .iter()
            .find(|m| m.role == "user")
            .map(|m| m.text.chars().take(100).collect::<String>());
        if session.title_manual == Some(true) {
            return log("skipped", "reason=manual_title");
        }
        if session.title_manual.is_none() && original.as_deref() != Some(&session.title) {
            return log("skipped", "reason=legacy_custom_title");
        }
        let previous = (session.title.clone(), session.title_manual);
        session.title = title.clone();
        session.title_manual = Some(false);
        let sid_owned = sid.to_owned();
        let applied = title.clone();
        if let Err(error) = self.0.commit_or(i, move |i| {
            if let Some(session) =
                i.db.sessions
                    .iter_mut()
                    .find(|s| s.id == sid_owned && s.title == applied)
            {
                session.title = previous.0;
                session.title_manual = previous.1;
            }
        }) {
            eprintln!("Thread title persistence failed: {error}");
            return log("failed", &format!("reason=persist_failed error={error:?}"));
        }
        log("applied", &format!("title={title:?}"));
    }
    /// After a Codex thread's first completed turn, names it through a throwaway ephemeral
    /// side thread on its own app-server process. Runs detached so the user's turn is never delayed.
    fn spawn_codex_title(&self, s: &Session, a: &Account, p: &Project, root: &Path) {
        let (title, manual, users, assistant) = {
            let mut i = self.0.lock().unwrap();
            if let Err(e) = i.g.load_transcript(&s.id) {
                crate::timing::log("host", format_args!("ev=thread_title.failed session={} provider=codex reason=load_failed error={e:?}", s.id));
                return;
            }
            let Some(cur) = i.db.sessions.iter().find(|x| x.id == s.id) else {
                return;
            };
            let users: Vec<String> = cur
                .messages
                .iter()
                .filter(|m| m.role == "user")
                .map(|m| m.text.to_string())
                .collect();
            let assistant = cur
                .messages
                .iter()
                .find(|m| m.role == "assistant")
                .map(|m| m.text.to_string())
                .unwrap_or_default();
            (cur.title.clone(), cur.title_manual, users, assistant)
        };
        let refs: Vec<&str> = users.iter().map(String::as_str).collect();
        if !crate::thread_title::needs_generated_title(&title, manual, &refs) {
            crate::timing::log("host", format_args!("ev=thread_title.skipped session={} provider=codex reason=not_first_turn_or_titled", s.id));
            return;
        }
        let sid = s.id.clone();
        let fail = |reason: &str| {
            crate::timing::log(
                "host",
                format_args!(
                    "ev=thread_title.failed session={sid} provider=codex reason={reason:?}"
                ),
            )
        };
        let cmd = match command(a, root) {
            Ok(c) => c,
            Err(e) => return fail(&format!("command: {e}")),
        };
        crate::timing::log("host", format_args!("ev=thread_title.requested session={sid} provider=codex route=ephemeral_side_thread"));
        let (rt, sid, cwd, model, effort, thread) = (
            self.clone(),
            s.id.clone(),
            p.path.clone(),
            s.options.model.clone(),
            s.options.effort.clone(),
            s.provider_id.clone().unwrap_or_default(),
        );
        let prompt = crate::thread_title::codex_prompt(&users[0], &assistant);
        std::thread::spawn(move || {
            match crate::thread_title::generate_codex(
                cmd,
                &cwd,
                model.as_deref(),
                effort.as_deref(),
                &thread,
                &prompt,
                Duration::from_secs(90),
            ) {
                Ok(g) => {
                    if let Err(e) = &g.name_set {
                        crate::timing::log("host", format_args!("ev=thread_title.failed session={sid} provider=codex step=thread/name/set reason={e:?}"));
                    }
                    rt.auto_title(&sid, "codex", &g.title);
                }
                Err(e) => crate::timing::log(
                    "host",
                    format_args!(
                        "ev=thread_title.failed session={sid} provider=codex reason={e:?}"
                    ),
                ),
            }
        });
    }
    pub fn remove_worktree(&self, sid: &str) -> Result<()> {
        let mut i = self.0.lock().unwrap();
        if i.running.contains_key(sid) {
            return Err("Stop this thread first".into());
        }
        let s =
            i.db.sessions
                .iter()
                .find(|s| s.id == sid)
                .ok_or("Thread not found")?;
        let project =
            i.db.projects
                .iter()
                .find(|p| p.id == s.execution_project.as_deref().unwrap_or(&s.project))
                .ok_or("Project not found")?;
        let path = s
            .working_dir
            .as_ref()
            .ok_or("Thread does not use a worktree")?;
        if !s.options.worktree {
            return Err("Not a managed worktree".into());
        }
        crate::worktrees::remove(Path::new(&project.path), Path::new(path))?;
        let s = i.db.sessions.iter_mut().find(|s| s.id == sid).unwrap();
        s.status = "archived".into();
        self.0.commit(i)
    }
    pub fn launch(
        &self,
        project: String,
        account: Option<String>,
        prompt: String,
        existing: Option<String>,
    ) -> Result<String> {
        self.launch_with(project, account, prompt, existing, LaunchOptions::default())
    }
    pub fn launch_with(
        &self,
        project_id: String,
        mut explicit: Option<String>,
        prompt: String,
        existing: Option<String>,
        mut options: LaunchOptions,
    ) -> Result<String> {
        // Only the host's `launch` method (with `scout: true`) maps "no project" to the Scout workspace, before this call.
        if project_id.trim().is_empty() {
            return Err("Missing project: choose a project to start a thread.".into());
        }
        // Master Chief / project managers: run on one of the user's preferred agents (non-blocking, cached usage only).
        let chief_note = if prompt.trim().is_empty() {
            None
        } else {
            self.apply_chief_agents(
                &project_id,
                &mut explicit,
                existing.as_deref(),
                &mut options,
            )
        };
        let sid = self.launch_with_agent(project_id, explicit, prompt, existing, options)?;
        if let Some(text) = chief_note {
            self.update(&sid, |s| s.messages.push(notice(text)));
        }
        Ok(sid)
    }
    /// Applies `task_routing.chief.accounts` to one chief/manager turn before it is sent. Returns the transcript notice when the agent changed.
    /// Sticky: the thread's current agent stays while it is in the list, signed in and not low on its last-known usage.
    /// Reads cached usage only (a turn must never wait on a provider) and refreshes stale readings in the background.
    /// A thread whose composer picked a different agent than the thread's own, or a new thread on an agent outside the list, is the user's explicit choice and is left alone.
    fn apply_chief_agents(
        &self,
        project_id: &str,
        explicit: &mut Option<String>,
        existing: Option<&str>,
        options: &mut LaunchOptions,
    ) -> Option<String> {
        use crate::task_agents::Reading;
        if options.scheduled {
            return None;
        }
        let (accounts, config, list, level, current, root) = {
            let i = self.0.lock().unwrap();
            let project =
                i.db.projects
                    .iter()
                    .find(|p| p.id == project_id)
                    .filter(|p| p.is_chief())?;
            let route = i.db.preferences.task_routing.get("chief")?;
            let list: Vec<String> = route
                .accounts
                .iter()
                .filter(|id| i.db.accounts.iter().any(|a| &a.id == *id))
                .cloned()
                .collect();
            if list.is_empty() {
                return None;
            }
            let mut thread_model = None::<String>;
            let current = match existing {
                Some(sid) => {
                    let s = i.db.sessions.iter().find(|s| s.id == sid)?;
                    if i.running.contains_key(sid) {
                        return None;
                    }
                    if options
                        .request_id
                        .as_ref()
                        .is_some_and(|key| s.requests.contains(key))
                    {
                        return None;
                    }
                    if options
                        .agent
                        .as_ref()
                        .is_some_and(|agent| agent != &s.account)
                    {
                        return None;
                    }
                    thread_model = s.options.model.clone();
                    Some(s.account.clone())
                }
                None => match explicit.as_ref() {
                    Some(x) if !list.contains(x) => return None,
                    Some(x) => Some(x.clone()),
                    None => resolve(&i.db, project, None).ok(),
                },
            };
            let level = crate::model_levels::chief_level(&i.db.preferences.task_routing)
                .map(str::to_owned)
                .or_else(|| {
                    crate::model_levels::level(thread_model.as_deref())
                        .ok()
                        .flatten()
                        .map(str::to_owned)
                })
                .unwrap_or_else(|| "normal".into());
            (
                i.db.accounts.clone(),
                i.db.preferences.model_configuration.clone(),
                list,
                level,
                current,
                i.root.clone(),
            )
        };
        let scope_model = format!("freddai-level:{level}");
        let expired = auth_expired_accounts();
        let mut stale = false;
        let candidates: Vec<_> = list
            .iter()
            .map(|id| {
                let cached = self.cached_usage(id);
                if cached
                    .as_ref()
                    .is_none_or(|(age, _)| *age > USAGE_CACHE_REFRESH_AGE)
                {
                    stale = true;
                }
                task_candidate(
                    &accounts,
                    &config,
                    id,
                    Some(&scope_model),
                    cached.map(|(_, r)| r),
                    &expired,
                )
            })
            .collect();
        if stale {
            self.refresh_usage_in_background(list.clone());
        }
        let low_or_expired = |reading: &Reading| match reading {
            Reading::AuthExpired => true,
            Reading::Known(w) => w
                .iter()
                .any(|w| 100.0 - w.used_percent < crate::task_agents::LOW_REMAINING_PERCENT),
            Reading::Unknown(_) => false,
        };
        if let Some(position) = current
            .as_ref()
            .and_then(|c| list.iter().position(|id| id == c))
        {
            if !low_or_expired(&candidates[position].reading) {
                return None;
            }
        }
        let now = (crate::runtime::now() / 1000) as i64;
        let pick = crate::task_agents::pick(now, &candidates);
        for (n, c) in candidates.iter().enumerate() {
            if let Reading::Unknown(reason) = &c.reading {
                preferences_log(
                    &root,
                    &format!(
                        "ev=task_routing.usage_unknown account={} reason={reason:?} scope=chief",
                        list[n]
                    ),
                );
            }
        }
        let chosen = list[pick.index].clone();
        let name = |id: &str| {
            accounts
                .iter()
                .find(|a| a.id == id)
                .map_or(id.to_owned(), |a| a.name.clone())
        };
        preferences_log(&root, &format!(
            "ev=task_routing.chief_agent_pick thread={} from={} to={chosen} rank={} all_exhausted={} candidates={} reason={:?}",
            existing.unwrap_or("new"), current.as_deref().unwrap_or("-"), pick.index, pick.all_exhausted, pick.candidates_json(&list), pick.reason));
        if current.as_deref() == Some(chosen.as_str()) {
            return None;
        }
        let provider = |id: &str| {
            accounts
                .iter()
                .find(|a| a.id == id)
                .map(|a| a.provider.clone())
        };
        let provider_changes = current.as_deref().map(provider) != Some(provider(&chosen));
        match existing {
            Some(_) => {
                options.agent = Some(chosen.clone());
                if provider_changes {
                    // A different provider must not inherit the previous provider's model or controls.
                    options.model = Some(scope_model.clone());
                    options.effort = None;
                    options.speed = None;
                }
            }
            None => *explicit = Some(chosen.clone()),
        }
        let to = name(&chosen);
        let why = match current.as_deref() {
            Some(from) => match list.iter().position(|id| id == from).map(|n| (&pick.breakdown[n], &candidates[n].reading)) {
                Some((_, Reading::AuthExpired)) => format!("{} needs signing in again", name(from)),
                Some((b, _)) => format!("{} was at {}% left", name(from), b.remaining.unwrap_or(0.0).round() as i64),
                None => format!("{} is not one of the agents chosen for Master Chief in Task preferences", name(from)),
            },
            None => "The default agent is not one of the agents chosen for Master Chief in Task preferences".to_string(),
        };
        Some(if pick.all_exhausted {
            format!("Every agent chosen for Master Chief is out of usage; {to} was used anyway.")
        } else {
            format!("{why}, so this conversation continued on {to}.")
        })
    }
    fn launch_with_agent(
        &self,
        project_id: String,
        explicit: Option<String>,
        prompt: String,
        existing: Option<String>,
        options: LaunchOptions,
    ) -> Result<String> {
        if prompt.trim().is_empty() {
            return Err("Enter a message".into());
        }
        crate::model_levels::level(options.model.as_deref())?;
        let project_model = self.resolve_project_model(
            &project_id,
            explicit.as_deref(),
            existing.as_deref(),
            &options,
        );
        let (session, a, p, root, rx, agent_prompt, codex_compact) = {
            let mut i = self.0.lock().unwrap();
            if i.shutting_down {
                return Err("Host is upgrading. Try again shortly.".into());
            }
            let p =
                i.db.projects
                    .iter()
                    .find(|p| p.id == project_id)
                    .cloned()
                    .ok_or("Project not found")?;
            if let Some(key) = options.request_id.as_ref() {
                if let Some(existing) = i.db.sessions.iter().find(|s| s.requests.contains(key)) {
                    return Ok(existing.id.clone());
                }
            }
            let routine = options
                .request_id
                .as_ref()
                .filter(|_| options.scheduled)
                .and_then(|request| {
                    i.db.schedules
                        .iter()
                        .find(|schedule| schedule.runs.iter().any(|run| &run.id == request))
                });
            let scoped_permission = if options.schedule_permission_only {
                if p.is_chief() || options.restricted {
                    return Err(
                        "Master Chief and restricted threads cannot run with Full Access.".into(),
                    );
                }
                let current =
                    routine.ok_or("Full Access is only approved for a saved schedule run.")?;
                if existing.is_some()
                    || current.options.restricted
                    || !current.options.schedule_permission_only
                    || current.options.permission_mode != options.permission_mode
                {
                    return Err("Schedule permission changed before dispatch. Review the schedule and retry.".into());
                }
                options.permission_mode
            } else {
                None
            };
            let mut s = if let Some(ref sid) = existing {
                i.load_transcript(sid)?;
                let s =
                    i.db.sessions
                        .iter()
                        .find(|s| &s.id == sid)
                        .cloned()
                        .ok_or("Thread not found")?;
                if s.project != p.id {
                    return Err("Thread project cannot change".into());
                }
                if options.queue_if_busy {
                    if options.request_id.as_ref().is_some_and(|key| {
                        i.db.queues
                            .iter()
                            .any(|q| &q.session == sid && q.messages.iter().any(|m| &m.id == key))
                    }) {
                        return Ok(sid.clone());
                    }
                    if i.running.contains_key(sid) {
                        preferences_log(
                            &i.root,
                            &format!(
                                "ev=reply.queued_while_busy thread={sid} status={}",
                                s.status
                            ),
                        );
                        drop(i);
                        self.queue_message(sid, prompt, options)?;
                        return Ok(sid.clone());
                    }
                }
                // Switching agent hands the transcript over, so no provider session is needed. An unknown agent still fails loudly below ("Selected agent is unavailable").
                let switching_agent = options
                    .agent
                    .as_ref()
                    .is_some_and(|agent| agent != &s.account);
                if s.provider_id.is_none() && s.agent_history.is_empty() && !switching_agent {
                    return Err("This thread never established a provider session. Create a new thread to retry.".into());
                }
                s
            } else {
                Session {
                    created_at: Some(now()),
                    executions: vec![],
                    agent_history: vec![],
                    archived: false,
                    pinned: false,
                    deleted_at: None,
                    execution_project: None,
                    read_at: None,
                    id: id(),
                    project: p.id.clone(),
                    account: resolve(&i.db, &p, explicit)?,
                    title: routine
                        .map(|s| s.name.trim().to_owned())
                        .unwrap_or_else(|| crate::thread_title::from_prompt(&prompt)),
                    title_manual: Some(routine.is_some()),
                    schedule_id: routine.map(|s| s.id.clone()),
                    origin: options.origin.clone().or_else(|| {
                        Some(Origin {
                            kind: if options.scheduled {
                                "schedule"
                            } else {
                                "user"
                            }
                            .into(),
                            thread: None,
                        })
                    }),
                    status: "starting".into(),
                    updated: now(),
                    last_user_message_at: None,
                    turn_started_at: None,
                    provider_id: None,
                    messages: vec![],
                    messages_loaded: true,
                    summary: None,
                    pending: None,
                    error: None,
                    dismissed_error: None,
                    working_dir: None,
                    options: LaunchOptions {
                        quote: None,
                        reply_quotes: vec![],
                        ..options.clone()
                    },
                    requests: vec![],
                    tasks: vec![],
                    usage: None,
                    commander_watch: false,
                    commander_pending: vec![],
                    commander_watchers: vec![],
                    pending_reply_quotes: vec![],
                }
            };
            if s.archived || s.deleted_at.is_some() {
                return Err("Restore or unarchive this thread before resuming it.".into());
            }
            if let Some(resume) = &options.carried {
                // Answering a carried-over card: it must still be the exact card the user answered.
                let key = s
                    .pending
                    .as_ref()
                    .filter(|f| crate::carried_request::is_carried(Some(f)))
                    .map(|f| {
                        if f["request_id"].is_null() {
                            f["id"].to_string()
                        } else {
                            f["request_id"].to_string()
                        }
                    });
                if key.as_deref() != Some(resume.request.as_str()) {
                    return Err(
                        "This request was already answered or changed; review the thread again."
                            .into(),
                    );
                }
            } else {
                // Any other new turn moves on without the carried-over answer: drop it visibly.
                let root = i.root.clone();
                drop_carried(&mut s, "new_message", &root);
            }
            let switched_agent = options.agent.as_ref().is_some_and(|id| id != &s.account);
            if switched_agent {
                let id = options.agent.as_ref().unwrap();
                if !i.db.accounts.iter().any(|a| &a.id == id) {
                    return Err("Selected agent is unavailable".into());
                }
                if i.running.contains_key(&s.id) {
                    return Err("Queue the message to switch agents after the current turn.".into());
                }
                let supports_bypass = crate::provider_capabilities::resolve(
                    &i.db
                        .accounts
                        .iter()
                        .find(|a| &a.id == id)
                        .map(|a| a.provider.clone())
                        .unwrap_or_default(),
                )
                .is_ok_and(|c| c.bypass_permissions);
                let before = s.options.permission_mode.unwrap_or_default();
                let reason = crate::agent_handoff::change(&mut s, id, supports_bypass);
                preferences_log(&i.root, &format!("ev=permission.resolved kind=handoff thread={} caller_mode={before:?} target_agent={id} target_supports_bypass={supports_bypass} resolved={:?} reason={reason}", s.id, s.options.permission_mode.unwrap_or_default()));
            }
            let a =
                i.db.accounts
                    .iter()
                    .find(|a| a.id == s.account)
                    .cloned()
                    .ok_or("Account not found")?;
            let codex_compact = a.provider == "codex" && crate::commands::codex_compact(&prompt)?;
            if codex_compact {
                if s.provider_id.is_none() {
                    return Err("Start a conversation before using /compact.".into());
                }
                if !options.attachments.is_empty() {
                    return Err("Send /compact on its own, without attachments.".into());
                }
            }
            if existing.is_some() {
                s.options.update_controls(&options);
                if options.scheduled && options.agent.is_some() {
                    // Model sequence: the chosen entry decides the model for a reused thread.
                    if options.model.is_some() {
                        s.options.model = options.model.clone();
                    }
                    if options.effort.is_some() || switched_agent {
                        s.options.effort = options.effort.clone();
                    }
                    if options.speed.is_some() || switched_agent {
                        s.options.speed = options.speed.clone();
                    }
                }
                s.options.scheduled = options.scheduled;
                if !p.is_chief() && s.options.lift_restriction_for_user_full_access(&options) {
                    preferences_log(
                        &i.root,
                        &format!(
                            "ev=permission.restriction_lifted thread={} reason=user_full_access",
                            s.id
                        ),
                    );
                }
            }
            if s.options.model.is_none() {
                s.options.model = project_model.clone();
            }
            if p.is_chief() && !is_claude_provider(&a.provider) {
                // Non-Claude chiefs stay in a read-only sandbox, so Full access would be a lie: keep Ask.
                // Claude chiefs may use Full access; --disallowedTools and the Commander action gate still apply.
                s.options.permission_mode = Some(PermissionMode::Ask);
            }
            if crate::scout_safeguard::is_guarded(&s) {
                // Scout skills and chats read untrusted mail: refuse providers whose prompts Freddai cannot enforce, and never run in Full access.
                if !crate::scout_safeguard::provider_enforced(&a.provider) {
                    return Err(crate::scout_safeguard::refuse_provider(
                        Some(&s.id),
                        &a.name,
                        &a.provider,
                    ));
                }
                if s.options.permission_mode == Some(PermissionMode::Bypass) {
                    preferences_log(
                        &i.root,
                        &format!("ev=scout.safeguard.bypass_clamped thread={}", s.id),
                    );
                }
                s.options.permission_mode = Some(PermissionMode::Ask);
            }
            let bypass = s.options.permission_mode == Some(PermissionMode::Bypass);
            if bypass
                || s.options.effort.is_some()
                || s.options.speed.as_deref().is_some_and(|v| !v.is_empty())
            {
                crate::provider_capabilities::resolve(&a.provider)?.validate_controls(
                    bypass,
                    s.options.effort.as_deref(),
                    s.options.speed.as_deref(),
                )?;
            }
            if self.1.pending(&s.account) {
                return Err("Finish or cancel account sign-in first".into());
            }
            if options.attachments.len() > 20 {
                return Err("Attach at most 20 files per message".into());
            }
            let mut attached = Vec::new();
            let mut total = 0;
            for attachment in &options.attachments {
                let file = crate::attachments::load(&i.root, attachment)?.0;
                total += file.bytes;
                attached.push(file);
            }
            if total > 100 * 1024 * 1024 {
                return Err("Attachments exceed 100 MB per message".into());
            }
            if s.options
                .model
                .as_ref()
                .is_some_and(|m| m.trim().is_empty() || m.len() > 200)
            {
                return Err("Invalid model ID".into());
            }
            let mut p = p;
            if let Some(original) = &s.execution_project {
                p.path =
                    i.db.projects
                        .iter()
                        .find(|p| &p.id == original)
                        .ok_or("Original execution project no longer exists")?
                        .path
                        .clone();
            }
            if let Some(dir) = &s.working_dir {
                p.path = dir.clone()
            } else if s.options.worktree {
                let path = crate::worktrees::create(Path::new(&p.path), &i.root, &s.id)?;
                p.path = path.to_string_lossy().into();
                s.working_dir = Some(p.path.clone());
            }
            if s.status == "archived" {
                return Err("This worktree was removed. Create a new thread.".into());
            }
            if i.running.contains_key(&s.id) {
                return Err("A turn is already running in this conversation. Queue a message or stop it first.".into());
            }
            s.options.attachments = options.attachments.clone();
            if let Some(key) = &options.request_id {
                s.requests.push(key.clone());
            }
            if existing.is_none() && !options.scheduled {
                i.db.preferences.use_worktree = options.worktree;
            }
            // Claude Code does not restart sub-agents killed with the previous process: tell the main agent
            // which ones died (the stored/visible message stays the user's own text).
            let agent_prompt = match existing
                .is_some()
                .then(|| a.provider == "claude")
                .unwrap_or(false)
                .then(|| crate::background_tasks::take_resume_preface(&mut s.tasks))
                .flatten()
            {
                Some(preface) => format!("{preface}\n\n{prompt}"),
                None => prompt.clone(),
            };
            // The provider sees the quote; the stored message text below stays what the user typed.
            let slash = a.provider == "codex" && agent_prompt.trim_start().starts_with('/');
            let agent_prompt = if codex_compact || slash {
                agent_prompt
            } else {
                with_quote_preface(&s, options.quote.as_ref(), &agent_prompt)
            };
            let agent_prompt = if s.provider_id.is_none() && !s.agent_history.is_empty() {
                crate::agent_handoff::prompt(&s.messages, &agent_prompt)
            } else {
                agent_prompt
            };
            // Expand custom prompts; /compact is dispatched through the dedicated protocol endpoint.
            let agent_prompt = if a.provider == "codex" {
                crate::commands::expand_codex_prompt(
                    &agent_prompt,
                    crate::commands::default_home("codex", a.config_home.as_deref()).as_deref(),
                )?
            } else {
                agent_prompt
            };
            let agent_prompt = if !codex_compact
                && options.scheduled
                && options.request_id.as_ref().is_some_and(|request| {
                    i.db.schedules.iter().any(|routine| {
                        routine.notifications.as_deref() == Some("important")
                            && routine.runs.iter().any(|run| &run.id == request)
                    })
                }) {
                format!("{agent_prompt}\n\nRoutine notification preference: report actionable findings, meaningful changes, or anything needing the user's attention. If there is no important update, your final response must be exactly: No important updates. Otherwise summarize the important findings normally.")
            } else {
                agent_prompt
            };
            // Freeze a previous scheduled turn before replacing the shared thread's current state.
            if let Some(previous) =
                i.db.sessions
                    .iter()
                    .find(|previous| previous.id == s.id)
                    .cloned()
            {
                for routine in &mut i.db.schedules {
                    routine.observe_session(&previous);
                }
            }
            s.executions.push(crate::execution::Attempt {
                id: id(),
                request_id: options.request_id.clone(),
                provider: a.provider.clone(),
                account: a.id.clone(),
                owner_host: self.0.boot_id.clone(),
                provider_session: s.provider_id.clone(),
                working_directory: p.path.clone(),
                accepted_at: now(),
                dispatched_at: None,
                finished_at: None,
                state: crate::execution::State::Accepted,
                stop_cause: None,
                effects_uncertain: false,
            });
            s.turn_started_at = Some(now());
            s.status = "starting".into();
            s.pending = None;
            s.error = None;
            s.dismissed_error = None;
            s.updated = now();
            // Queue acceptance already records the send; dispatch must not bump it.
            let from_queue = options.request_id.as_ref().is_some_and(|key| {
                i.db.queues
                    .iter()
                    .any(|q| q.session == s.id && q.messages.iter().any(|m| &m.id == key))
            });
            if !from_queue {
                s.last_user_message_at = Some(s.updated);
            }
            let quotes = attach_quote(&i.root, &s, options.quote.as_ref());
            s.messages.push(Message {
                id: id(),
                role: "user".into(),
                text: prompt.clone().into(),
                attachments: attached,
                origin: Some(launch_origin(&options).into()),
                at: Some(now()),
                full: None,
                quotes,
            });
            // Per turn, never inherited from an earlier one: what this launch asks the reply to quote (often nothing).
            s.pending_reply_quotes = normalize_reply_quotes(&s, &options.reply_quotes);
            if scoped_permission.is_some() {
                s.options.permission_mode = None;
                s.options.schedule_permission_only = false;
            }
            let (tx, rx) = mpsc::channel();
            i.running.insert(s.id.clone(), tx);
            let previous_session = i.db.sessions.iter().find(|x| x.id == s.id).cloned();
            if let Some(old) = i.db.sessions.iter_mut().find(|x| x.id == s.id) {
                *old = s.clone()
            } else {
                i.db.sessions.push(s.clone())
            }
            let root = i.root.clone();
            let launched = s.id.clone();
            self.0.commit_or(i, move |i| {
                i.running.remove(&launched);
                i.db.sessions.retain(|x| x.id != launched);
                if let Some(previous) = previous_session {
                    i.db.sessions.push(previous);
                }
            })?;
            // The stored thread carries neither the one-shot answer nor the scheduled turn's Full Access.
            let mut s = s;
            s.options.carried = options.carried.clone();
            if scoped_permission.is_some() {
                s.options.permission_mode = scoped_permission;
                s.options.schedule_permission_only = true;
            }
            (s, a, p, root, rx, agent_prompt, codex_compact)
        };
        let sid = session.id.clone();
        let rt = self.clone();
        std::thread::spawn(move || {
            // Any exit that skips `finish_turn` (a panic) must not leave a dead `running` entry behind.
            let mut lost_guard = TurnWorkerGuard {
                rt: rt.clone(),
                sid: session.id.clone(),
                armed: true,
            };
            // Declared after `lost_guard` so it drops first (before panic recovery), logging the exit path.
            let mut exit_log = TurnWorkerExitLog {
                root: root.clone(),
                sid: session.id.clone(),
                finished: false,
            };
            worker_path("worker.start");
            WORKER_CHILD_REAPED.with(|c| c.set(None));
            // Shared rules (~/.claude/CLAUDE.md) and shared skills, given to this agent before the turn.
            sync_shared(&rt, &session, &a, &root);
            // Codex compaction is a control command. Commander adds memory only to conversation turns.
            let prepared = if codex_compact {
                preferences_log(
                    &root,
                    &format!(
                        "ev=codex.compact.recognized thread={} chief={}",
                        session.id,
                        p.is_chief()
                    ),
                );
                Ok(agent_prompt)
            } else {
                crate::commander_profile::before_launch_for_query(&rt, &p, &agent_prompt)
            };
            let result = prepared.and_then(|prepared_prompt| {
                #[cfg(test)]
                if let Some(cmd) = test_agent::command(&root) {
                    test_agent::record(&root, &session, &prepared_prompt);
                    return rt.run_protocol(&session, &a, &p, &prepared_prompt, rx, cmd);
                }
                rt.run_turn(&session, &a, &p, &root, &prepared_prompt, rx)
            });
            worker_path(if result.is_ok() {
                "worker.turn_returned_ok"
            } else {
                "worker.turn_returned_err"
            });
            if let Err(e) = result {
                if session.options.carried.is_some() {
                    preferences_log(&root, &format!("ev=approval.carried_over_resume_failed thread={} phase=turn error={e:?}", session.id));
                }
                rt.update(&session.id, |s| {
                    s.status = "failed".into();
                    s.error = Some(e);
                    s.pending = None;
                });
            }
            let (status, error) = {
                let i = rt.0.lock().unwrap();
                i.db.sessions
                    .iter()
                    .find(|x| x.id == session.id)
                    .map(|x| (x.status.clone(), x.error.clone()))
                    .unwrap_or_default()
            };
            if let Some(e) = error.as_deref().filter(|e| crate::usage::is_auth_error(e)) {
                preferences_log(
                    &root,
                    &format!(
                        "ev=auth.expired account={} source=thread error={:?}",
                        session.account, e
                    ),
                );
                set_auth_expired(&session.account, true);
            }
            if codex_compact {
                preferences_log(
                    &root,
                    &format!(
                        "ev=codex.compact.finished thread={} status={}",
                        session.id, status
                    ),
                );
            }
            preferences_log(
                &root,
                &format!(
                    "ev=turn.finish thread={} status={} error={:?}",
                    session.id, status, error
                ),
            );
            worker_path("worker.finish_turn");
            rt.finish_turn(&session.id);
            exit_log.finished = true;
            lost_guard.armed = false;
        });
        Ok(sid)
    }
    /// Model the project asks for when the caller chose none. `"latest"` is resolved now from the
    /// account's provider catalog; failures are logged and noted for the UI, then the provider default is used.
    fn resolve_project_model(
        &self,
        project_id: &str,
        _explicit: Option<&str>,
        _existing: Option<&str>,
        options: &LaunchOptions,
    ) -> Option<String> {
        if options.model.is_some() {
            return None;
        }
        let project = self
            .0
            .lock()
            .unwrap()
            .db
            .projects
            .iter()
            .find(|p| p.id == project_id)?
            .clone();
        let model = project.model.clone()?;
        if model == "latest" {
            Some("freddai-level:normal".into())
        } else {
            Some(model)
        }
    }

    /// A `running` entry exists but nothing is listening on it (worker panicked or exited without
    /// `finish_turn`). Drop the entry, leave the "running" state and log it. Lock-poison tolerant and
    /// never takes `QUEUE_LOCK`, so it is safe from `stop` and from a panicking thread's drop.
    fn recover_lost_turn(
        &self,
        sid: &str,
        event: &str,
        op: &str,
        status: &str,
        error: Option<&str>,
    ) {
        let mut i = self.0.lock().unwrap_or_else(|e| e.into_inner());
        i.running.remove(sid);
        let root = i.root.clone();
        let mut changed = false;
        if let Some(s) = i.db.sessions.iter_mut().find(|s| s.id == sid) {
            if ![
                "done",
                "failed",
                "interrupted",
                "stopped",
                "blocked",
                "archived",
            ]
            .contains(&s.status.as_str())
            {
                s.status = status.into();
                s.pending = None;
                s.pending_reply_quotes.clear();
                if let Some(e) = error {
                    s.error = Some(e.into());
                }
                s.updated = now();
                changed = true;
            }
            if let Some(attempt) = s.executions.last_mut().filter(|a| a.active()) {
                attempt
                    .stop_cause
                    .get_or_insert_with(|| "worker_lost".into());
            }
        }
        preferences_log(
            &root,
            &format!("ev={event} thread={sid} op={op} status_changed={changed}"),
        );
        let _ = self.0.commit(i);
    }
    /// End of a turn: the pending reply quotes go onto the last assistant text of the turn (or are dropped loudly), then clear.
    /// Goes through `update`, so the changed message reaches desktop deltas and the companion like any streamed edit.
    fn apply_reply_quotes(&self, sid: &str) {
        let root = {
            let i = self.0.lock().unwrap();
            if !i
                .db
                .sessions
                .iter()
                .any(|s| s.id == sid && !s.pending_reply_quotes.is_empty())
            {
                return;
            }
            i.root.clone()
        };
        self.update(sid, |s| {
            let pending = std::mem::take(&mut s.pending_reply_quotes);
            if pending.is_empty() {
                return;
            }
            let turn_start = s.messages.iter().rposition(|m| m.role == "user").map_or(0, |n| n + 1);
            let target = s.messages.iter().rposition(|m| m.role == "assistant" && !m.text.trim().is_empty()).filter(|n| *n >= turn_start);
            let (thread, status) = (s.id.clone(), s.status.clone());
            let unattached = |reason: &str, n: usize| preferences_log(&root, &format!("ev=reply_quote_unattached level=warn thread={thread} reason={reason} quotes={n} status={status}"));
            if status != "done" {
                unattached("turn_not_done", pending.len());
                return;
            }
            let Some(target) = target else {
                unattached("no_assistant_text", pending.len());
                return;
            };
            let own = s.messages[target].id.clone();
            let mut attach = Vec::new();
            for q in &pending {
                if q.id == own {
                    unattached("quotes_own_message", 1);
                } else {
                    push_reply_quote(&mut attach, resolve_quote(s, q));
                }
            }
            for q in attach {
                push_reply_quote(&mut s.messages[target].quotes, q);
            }
        });
    }
    /// What the agent's reply to `sid`'s current turn is answering: the owner's latest message when it started the
    /// turn, else (a host notice such as a wake started it) the first quote already pending, else nothing.
    pub fn reply_quote_trigger(&self, sid: &str) -> Option<Quote> {
        let mut guard = self.0.lock().unwrap();
        guard.g.load_transcript(sid).ok()?;
        let session = guard.db.sessions.iter().find(|s| s.id == sid)?;
        match session.messages.iter().rev().find(|m| m.role == "user") {
            Some(m) if message_is_owner(&m.role, &m.id, m.origin.as_deref()) => Some(Quote::of(m)),
            _ => session.pending_reply_quotes.first().cloned(),
        }
    }
    /// Adds `quote` to the quotes `sid`'s next reply carries (deduplicated by id, at most `MAX_REPLY_QUOTES`).
    pub fn add_reply_quote(&self, sid: &str, quote: Quote) {
        if !self
            .0
            .lock()
            .unwrap()
            .db
            .sessions
            .iter()
            .any(|s| s.id == sid && !s.pending_reply_quotes.iter().any(|q| q.id == quote.id))
        {
            return;
        }
        self.update(sid, |s| {
            let resolved = resolve_quote(s, &quote);
            push_reply_quote(&mut s.pending_reply_quotes, resolved);
        });
    }
    /// Quotes `sid`'s next reply carries.
    pub fn pending_reply_quotes(&self, sid: &str) -> Vec<Quote> {
        self.0
            .lock()
            .unwrap()
            .db
            .sessions
            .iter()
            .find(|s| s.id == sid)
            .map(|s| s.pending_reply_quotes.clone())
            .unwrap_or_default()
    }
    /// True when thread `sid` holds a message with this id.
    pub fn thread_has_message(&self, sid: &str, message: &str) -> bool {
        let mut guard = self.0.lock().unwrap();
        guard.g.load_transcript(sid).is_ok()
            && guard
                .db
                .sessions
                .iter()
                .any(|s| s.id == sid && s.messages.iter().any(|m| m.id == message))
    }
    /// `freddai_quote_reply`: the one message of `sid` the next reply should quote. `message_id` wins; else the newest
    /// owner message containing `contains` (case and whitespace insensitive); else the newest owner message.
    pub fn quote_reply_target(
        &self,
        sid: &str,
        message_id: Option<&str>,
        contains: Option<&str>,
    ) -> Result<Quote> {
        let mut guard = self.0.lock().unwrap();
        guard.g.load_transcript(sid)?;
        let session = guard
            .db
            .sessions
            .iter()
            .find(|s| s.id == sid)
            .ok_or("Thread not found")?;
        let owner = |m: &&Message| message_is_owner(&m.role, &m.id, m.origin.as_deref());
        let found = match (message_id.map(str::trim).filter(|v| !v.is_empty()), contains.map(quote_match_text).filter(|v| !v.is_empty())) {
            (Some(id), _) => session.messages.iter().find(|m| m.id == id && matches!(m.role.as_str(), "user" | "assistant"))
                .ok_or_else(|| format!("No user or assistant message with id \"{id}\" in this chat; use contains with a few words of the message instead."))?,
            (None, Some(needle)) => session.messages.iter().rev().filter(owner).find(|m| quote_match_text(&m.text).contains(&needle))
                .ok_or_else(|| format!("No message from the user in this chat contains \"{needle}\"; try different words, or omit contains to quote their latest message."))?,
            (None, None) => session.messages.iter().rev().find(owner).ok_or("The user has not sent a message in this chat yet, so there is nothing to quote.")?,
        };
        Ok(Quote::of(found))
    }
    fn finish_turn(&self, sid: &str) {
        self.apply_reply_quotes(sid);
        {
            let mut i = self.0.lock().unwrap();
            i.running.remove(sid);
            let root = i.root.clone();
            let session = i.db.sessions.iter().find(|s| s.id == sid);
            if !session.is_some_and(|s| s.status == "done") {
                let cause = session
                    .and_then(|s| s.executions.last())
                    .and_then(|a| a.stop_cause.clone());
                let reason = match cause.as_deref() {
                    Some("user") => "user_stop",
                    Some("host_upgrade" | "host_shutdown") => "host_restart",
                    _ => "turn_failed",
                };
                if let Some(q) =
                    i.db.queues
                        .iter_mut()
                        .find(|q| q.session == sid && !q.messages.is_empty())
                {
                    q.pause(&root, reason);
                }
            }
            let _ = self.0.commit(i);
        }
        // A delegated Commander thread ended: flag its to-do and queue the review for Commander.
        crate::commander::on_turn_finished(self, sid);
        // A Scout skill thread ended (resume its proposal) or a Scout triage run ended (close its record).
        crate::scout_auto::on_turn_finished(self, sid);
        // Handoff follows confirmed process cleanup, independent of the schedule timer or UI.
        self.queue_tick();
    }
    pub fn queue_message(
        &self,
        sid: &str,
        prompt: String,
        mut options: LaunchOptions,
    ) -> Result<()> {
        crate::model_levels::level(options.model.as_deref())?;
        options.queue_if_busy = false; // Dispatch must consume the queued request.
        let _guard = QUEUE_LOCK.lock().unwrap();
        if prompt.trim().is_empty() {
            return Err("Enter a message".into());
        }
        let mut i = self.0.lock().unwrap();
        let session =
            i.db.sessions
                .iter()
                .find(|s| s.id == sid)
                .ok_or("Thread not found")?;
        if session.status == "archived" || session.archived || session.deleted_at.is_some() {
            return Err("Restore or unarchive this thread before queueing messages.".into());
        }
        if options
            .agent
            .as_ref()
            .is_some_and(|id| !i.db.accounts.iter().any(|a| &a.id == id))
        {
            return Err("Selected agent is unavailable".into());
        }
        if !i.db.accounts.iter().any(|a| a.id == session.account) {
            return Err("Account was removed".into());
        }
        for attachment in &options.attachments {
            crate::attachments::load(&i.root, attachment)?;
        }
        let key = options.request_id.clone().unwrap_or_else(id);
        if session.requests.contains(&key)
            || i.db
                .queues
                .iter()
                .any(|q| q.messages.iter().any(|m| m.id == key))
        {
            return Ok(());
        }
        options.request_id = Some(key.clone());
        if !i.db.queues.iter().any(|q| q.session == sid) {
            i.db.queues.push(ThreadQueue {
                session: sid.into(),
                paused: false,
                pause_reason: None,
                error: None,
                messages: vec![],
            });
        }
        let background_wake = key.starts_with(crate::commander_autonomy::WAKE_ID_PREFIX)
            || key.starts_with(crate::google::triggers::REQUEST_PREFIX);
        let idle = !i.running.contains_key(sid);
        let root = i.root.clone();
        let queue = i.db.queues.iter_mut().find(|q| q.session == sid).unwrap();
        // Stop pauses the queue even when empty. A fresh user message to an idle
        // empty queue is a new request, not a request to preserve that old pause.
        if !background_wake && queue.messages.is_empty() && idle {
            queue.resume(&root, "new_message");
            queue.paused = false;
            queue.error = None;
        }
        queue.messages.push(QueuedMessage {
            id: key,
            prompt,
            options,
        });
        if !background_wake {
            i.db.sessions
                .iter_mut()
                .find(|s| s.id == sid)
                .unwrap()
                .last_user_message_at = Some(now());
        }
        self.0.commit(i)
    }
    /// `(paused, queued message ids)` for a thread's queue; `(false, [])` when it has none.
    pub fn queue_state(&self, sid: &str) -> (bool, Vec<String>) {
        let i = self.0.lock().unwrap();
        i.db.queues
            .iter()
            .find(|q| q.session == sid)
            .map(|q| (q.paused, q.messages.iter().map(|m| m.id.clone()).collect()))
            .unwrap_or((false, vec![]))
    }
    pub fn edit_queued_message(&self, sid: &str, key: &str, prompt: String) -> Result<()> {
        let _guard = QUEUE_LOCK.lock().unwrap();
        if prompt.trim().is_empty() {
            return Err("Enter a message".into());
        }
        let mut i = self.0.lock().unwrap();
        let message =
            i.db.queues
                .iter_mut()
                .find(|q| q.session == sid)
                .and_then(|q| q.messages.iter_mut().find(|m| m.id == key))
                .ok_or("Queued message was already sent or removed")?;
        message.prompt = prompt;
        self.0.commit(i)
    }
    /// Move queued message `id` immediately before `before` (None or empty = to the end).
    /// Id-anchored so messages hidden by the UI (background wakes) keep their relative place.
    pub fn move_queued_message(&self, sid: &str, id: &str, before: Option<&str>) -> Result<()> {
        let _guard = QUEUE_LOCK.lock().unwrap();
        let mut i = self.0.lock().unwrap();
        let queue =
            i.db.queues
                .iter_mut()
                .find(|q| q.session == sid)
                .ok_or("Queued message was already sent or removed")?;
        let from = queue
            .messages
            .iter()
            .position(|m| m.id == id)
            .ok_or("Queued message was already sent or removed")?;
        let before = before.filter(|b| !b.is_empty());
        if let Some(b) = before {
            if !queue.messages.iter().any(|m| m.id == b) {
                return Err("Queued message to move before was already sent or removed".into());
            }
            if b == id {
                return Ok(());
            }
        }
        let message = queue.messages.remove(from);
        let to = match before {
            Some(b) => queue.messages.iter().position(|m| m.id == b).unwrap(),
            None => queue.messages.len(),
        };
        queue.messages.insert(to, message);
        self.0.commit(i)
    }
    pub fn steer_message(&self, sid: &str, prompt: String, options: LaunchOptions) -> Result<()> {
        if let Some(agent) = &options.agent {
            if self
                .0
                .lock()
                .unwrap()
                .db
                .sessions
                .iter()
                .any(|s| s.id == sid && &s.account != agent)
            {
                return Err("Queue this message to change agents after the current turn.".into());
            }
        }
        let _guard = QUEUE_LOCK.lock().unwrap();
        self.send_steering(
            sid,
            QueuedMessage {
                id: options.request_id.clone().unwrap_or_else(id),
                prompt,
                options,
            },
        )
    }
    /// Stop one running background sub-agent/task of a Claude Code thread without touching the rest of the turn.
    /// Errors name the reason: no live process, not a Claude-binary provider, or not a running task.
    pub fn stop_background_task(&self, sid: &str, task_id: String) -> Result<()> {
        let (tx, rx) = mpsc::channel();
        {
            let i = self.0.lock().unwrap();
            let session =
                i.db.sessions
                    .iter()
                    .find(|s| s.id == sid)
                    .ok_or("Thread not found")?;
            let account =
                i.db.accounts
                    .iter()
                    .find(|a| a.id == session.account)
                    .ok_or("Account was removed")?;
            let capabilities = crate::provider_capabilities::resolve(&account.provider)?;
            if capabilities.protocol != crate::provider_capabilities::Protocol::ClaudeStream {
                return Err(format!("Stopping a single sub-agent is only supported for Claude Code threads; this thread uses {}.", account.provider));
            }
            let sender = i.running.get(sid).ok_or("This thread has no live Claude Code process, so there is no running sub-agent to stop.")?;
            if !session
                .tasks
                .iter()
                .any(|t| t.id == task_id && t.status == "running")
            {
                return Err(format!("Task {task_id} is not a currently running background task in this thread (it may have already finished)."));
            }
            if sender
                .send(Control::StopTask {
                    task_id: task_id.clone(),
                    ack: tx,
                })
                .is_err()
            {
                return Err("This thread's Claude Code process has already ended, so there is no running sub-agent to stop.".into());
            }
        }
        rx.recv_timeout(Duration::from_secs(30))
            .map_err(|error| match error {
                mpsc::RecvTimeoutError::Timeout => {
                    "Stop request timed out. Check the sub-agent's status before retrying."
                        .to_string()
                }
                mpsc::RecvTimeoutError::Disconnected => {
                    "The Claude Code process ended before the stop request was sent.".to_string()
                }
            })?
    }
    fn send_steering(&self, sid: &str, mut message: QueuedMessage) -> Result<()> {
        if message.prompt.trim().is_empty() {
            return Err("Enter a message".into());
        }
        let (tx, rx) = mpsc::channel();
        {
            let i = self.0.lock().unwrap();
            let session =
                i.db.sessions
                    .iter()
                    .find(|s| s.id == sid)
                    .ok_or("Thread not found")?;
            if message
                .options
                .agent
                .as_ref()
                .is_some_and(|agent| agent != &session.account)
            {
                return Err("Queue this message to change agents after the current turn.".into());
            }
            if session.requests.contains(&message.id) {
                return Ok(());
            }
            let account =
                i.db.accounts
                    .iter()
                    .find(|a| a.id == session.account)
                    .ok_or("Account was removed")?;
            if account.provider == "codex" {
                if crate::commands::codex_compact(&message.prompt)? {
                    return Err("Queue /compact to run after the current turn finishes.".into());
                }
                message.prompt = crate::commands::expand_codex_prompt(
                    &message.prompt,
                    crate::commands::default_home("codex", account.config_home.as_deref())
                        .as_deref(),
                )?;
            }
            if session.archived || session.deleted_at.is_some() {
                return Err("Restore or unarchive this thread first".into());
            }
            let sent = i
                .running
                .get(sid)
                .ok_or("No active turn to steer; send or queue the message instead")?
                .send(Control::Steer(message, tx));
            if sent.is_err() {
                drop(i);
                self.recover_lost_turn(sid, "turn.stale_channel", "steer", "interrupted", None);
                return Err("The active turn had already ended, so your message was not delivered. The thread is unlocked; send it again.".into());
            }
        }
        rx.recv_timeout(Duration::from_secs(30)).map_err(|error| match error {
            mpsc::RecvTimeoutError::Timeout => "Steering confirmation timed out. Check the conversation before retrying; the agent may still accept this message.".to_string(),
            mpsc::RecvTimeoutError::Disconnected => "The active turn ended before steering was accepted. Your message has been kept.".to_string(),
        })?
    }
    /// The text a steered message is sent to the provider as: its prompt, prefaced with the quote when it carries one.
    fn steer_prompt(&self, sid: &str, message: &QueuedMessage) -> String {
        if message.options.quote.is_none() {
            return message.prompt.clone();
        }
        let mut i = self.0.lock().unwrap();
        let _ = i.load_transcript(sid);
        match i.db.sessions.iter().find(|s| s.id == sid) {
            Some(session) => {
                with_quote_preface(session, message.options.quote.as_ref(), &message.prompt)
            }
            None => message.prompt.clone(),
        }
    }
    // Record delivery once, for every protocol. Failed handoffs leave queued messages intact.
    fn record_steering(&self, sid: &str, message: QueuedMessage) -> Result<()> {
        let mut i = self.0.lock().unwrap();
        let attached = message
            .options
            .attachments
            .iter()
            .map(|key| crate::attachments::load(&i.root, key).map(|x| x.0))
            .collect::<Result<Vec<_>>>()?;
        i.load_transcript(sid)?;
        let root = i.root.clone();
        let session =
            i.db.sessions
                .iter_mut()
                .find(|s| s.id == sid)
                .ok_or("Thread not found")?;
        if session.requests.contains(&message.id) {
            return Ok(());
        }
        session.requests.push(message.id.clone());
        session.last_user_message_at = Some(now());
        session.updated = now();
        let quotes = attach_quote(&root, session, message.options.quote.as_ref());
        session.messages.push(Message {
            id: message.id.clone(),
            role: "user".into(),
            text: message.prompt.into(),
            attachments: attached,
            origin: Some(launch_origin(&message.options).into()),
            at: Some(now()),
            full: None,
            quotes,
        });
        for q in normalize_reply_quotes(session, &message.options.reply_quotes) {
            push_reply_quote(&mut session.pending_reply_quotes, q);
        }
        if let Some(queue) = i.db.queues.iter_mut().find(|q| q.session == sid) {
            queue.messages.retain(|m| m.id != message.id);
        }
        self.0.commit(i)
    }
    pub fn queue_action(&self, sid: &str, action: &str, message: Option<&str>) -> Result<()> {
        let _guard = QUEUE_LOCK.lock().unwrap();
        if action == "steer" {
            let queued = self
                .0
                .lock()
                .unwrap()
                .db
                .queues
                .iter()
                .find(|q| q.session == sid)
                .and_then(|q| q.messages.iter().find(|m| Some(m.id.as_str()) == message))
                .cloned()
                .ok_or("Queued message was already sent or removed")?;
            return self.send_steering(sid, queued);
        }
        let mut i = self.0.lock().unwrap();
        let root = i.root.clone();
        let accounts: Vec<String> = i.db.accounts.iter().map(|a| a.id.clone()).collect();
        let queue =
            i.db.queues
                .iter_mut()
                .find(|q| q.session == sid)
                .ok_or("Queue not found")?;
        match action {
            "pause" => queue.pause(&root, "user_pause"),
            "resume" => {
                // `message` on resume is the connection the user picked after the thread's own was removed:
                // every queued message is re-targeted to it (a queued message otherwise keeps the stale
                // connection and fails with "Account not found"). Unknown connection: fail loudly, change nothing.
                if let Some(agent) = message.filter(|m| !m.is_empty()) {
                    if !accounts.iter().any(|a| a == agent) {
                        return Err("Selected agent is unavailable".into());
                    }
                    for m in &mut queue.messages {
                        m.options.agent = Some(agent.to_owned());
                    }
                    preferences_log(
                        &root,
                        &format!(
                            "ev=queue.retarget thread={sid} agent={agent} len={}",
                            queue.messages.len()
                        ),
                    );
                }
                queue.resume(&root, "user");
                queue.paused = false;
                queue.error = None;
            }
            "delete" => queue.messages.retain(|m| Some(m.id.as_str()) != message),
            "clear" => queue.messages.clear(),
            _ => return Err("Unknown queue action".into()),
        }
        self.0.commit(i)
    }
    pub fn queue_tick(&self) {
        let _guard = QUEUE_LOCK.lock().unwrap();
        let candidates = {
            let mut i = self.0.lock().unwrap();
            if i.shutting_down {
                return;
            }
            let before = serde_json::to_value(&i.db.queues).unwrap();
            let sessions = i.db.sessions.clone();
            let running: Vec<_> = i.running.keys().cloned().collect();
            let commander =
                i.db.projects
                    .iter()
                    .find(|p| p.is_commander())
                    .map(|p| p.id.clone());
            for q in &mut i.db.queues {
                if let Some(s) = sessions.iter().find(|s| s.id == q.session) {
                    q.messages.retain(|m| {
                        !s.requests.contains(&m.id)
                            && !crate::commander_autonomy::is_completion_card(&m.id)
                    });
                    if commander.as_deref() == Some(s.project.as_str()) {
                        q.messages.retain_mut(|m| {
                            crate::commander_autonomy::revalidate_review(m, &sessions)
                        });
                    }
                }
            }
            let changed = before != serde_json::to_value(&i.db.queues).unwrap();
            i.metadata_changed(changed);
            if changed {
                self.0.request_urgent_persist();
            } // dirty is already set; never write under the lock
            let candidates =
                i.db.queues
                    .iter()
                    .filter(|q| {
                        !q.paused
                            && !running.contains(&q.session)
                            && sessions.iter().any(|s| {
                                s.id == q.session
                                    && !s.archived
                                    && s.deleted_at.is_none()
                                    && s.status != "archived"
                            })
                    })
                    .filter_map(|q| {
                        Some((
                            sessions.iter().find(|s| s.id == q.session)?.clone(),
                            q.messages
                                .iter()
                                .filter(|m| !crate::commander_autonomy::is_completion_card(&m.id))
                                .min_by_key(|m| {
                                    m.id.starts_with(crate::commander_autonomy::WAKE_ID_PREFIX)
                                })?
                                .clone(),
                        ))
                    })
                    .collect::<Vec<_>>();
            // A carried-over request waits for the user: background or host-composed work never
            // fires past it (only the user's own new message moves the thread on, `launch_with`).
            let (held, go): (Vec<_>, Vec<_>) = candidates.into_iter().partition(|(s, m)| {
                crate::carried_request::is_carried(s.pending.as_ref())
                    && (m.options.host_composed
                        || m.options.scheduled
                        || m.options.origin.is_some()
                        || m.id.starts_with(crate::commander_autonomy::WAKE_ID_PREFIX)
                        || m.id.starts_with(crate::google::triggers::REQUEST_PREFIX))
            });
            if !held.is_empty() {
                let root = i.root.clone();
                for (s, _) in &held {
                    if let Some(q) = i.db.queues.iter_mut().find(|q| q.session == s.id) {
                        q.pause(&root, "carried_request");
                    }
                }
                i.metadata_changed(true);
                self.0.request_urgent_persist();
            }
            go
        };
        for (session, message) in candidates {
            let result = self.launch_with(
                session.project,
                None,
                message.prompt,
                Some(session.id.clone()),
                message.options,
            );
            let mut i = self.0.lock().unwrap();
            let root = i.root.clone();
            if let Some(q) = i.db.queues.iter_mut().find(|q| q.session == session.id) {
                match result {
                    Ok(_) => {
                        q.messages.retain(|m| m.id != message.id);
                        preferences_log(
                            &root,
                            &format!(
                                "ev=queue.dispatch thread={} message={} remaining={}",
                                session.id,
                                message.id,
                                q.messages.len()
                            ),
                        );
                    }
                    Err(error) => {
                        q.pause(&root, "launch_error");
                        q.error = Some(error);
                    }
                }
            }
            let _ = self.0.commit(i);
        }
    }
    pub fn stop(&self, sid: &str) -> Result<()> {
        let _guard = QUEUE_LOCK.lock().unwrap();
        {
            let mut i = self.0.lock().unwrap();
            let root = i.root.clone();
            if let Some(q) = i.db.queues.iter_mut().find(|q| q.session == sid) {
                q.pause(&root, "user_stop");
            }
            if let Some(session) = i.db.sessions.iter_mut().find(|s| s.id == sid) {
                Self::record_stop(session, "user");
            }
            // Stop on a thread holding a carried-over request (no process): drop it visibly.
            let carried = !i.running.contains_key(sid)
                && i.db
                    .sessions
                    .iter()
                    .any(|s| s.id == sid && crate::carried_request::is_carried(s.pending.as_ref()));
            if carried {
                i.load_transcript(sid)?;
                if let Some(session) = i.db.sessions.iter_mut().find(|s| s.id == sid) {
                    drop_carried(session, "user_stop", &root);
                    session.updated = now();
                }
                return self.0.commit(i);
            }
            self.0.commit(i)?;
        }
        let sent = {
            let i = self.0.lock().unwrap();
            i.running
                .get(sid)
                .ok_or("No active turn")?
                .send(Control::Cancel)
        };
        if sent.is_err() {
            // Nobody is listening: the turn is already over. Unlock the thread and report success.
            self.recover_lost_turn(sid, "turn.stale_channel", "stop", "interrupted", None);
        }
        Ok(())
    }
    pub fn stop_all(&self) {
        self.1.stop_all();
        {
            let _guard = QUEUE_LOCK.lock().unwrap();
            let mut i = self.0.lock().unwrap();
            let root = i.root.clone();
            for q in &mut i.db.queues {
                q.pause(&root, "host_restart");
            }
            for session in &mut i.db.sessions {
                Self::record_stop(session, "host_shutdown");
            }
            let _ = write_db(&i);
            let lost: Vec<String> = i
                .running
                .iter()
                .filter(|(_, tx)| tx.send(Control::Cancel).is_err())
                .map(|(id, _)| id.clone())
                .collect();
            drop(i);
            drop(_guard);
            for sid in &lost {
                self.recover_lost_turn(sid, "turn.lost_on_stop", "stop_all", "interrupted", None);
            }
        }
        // Quit waits for supervisors to reap process groups, including a bounded auth probe.
        for _ in 0..240 {
            if self.0.lock().unwrap().running.is_empty() {
                return;
            }
            std::thread::sleep(Duration::from_millis(50));
        }
    }
    /// Switch a thread's access mode right now, even mid-turn. Persists the mode, then tells the
    /// running turn (if any) to apply it: approvals already pending are answered "allow" and later
    /// ones are auto-answered by the host (provider-agnostic), and Claude is also switched live.
    pub fn set_permission_mode(&self, sid: &str, mode: PermissionMode) -> Result<()> {
        let mut i = self.0.lock().unwrap();
        let root = i.root.clone();
        let s =
            i.db.sessions
                .iter()
                .find(|s| s.id == sid)
                .ok_or("Thread not found")?;
        let provider =
            i.db.accounts
                .iter()
                .find(|a| a.id == s.account)
                .map(|a| a.provider.clone())
                .ok_or("Account not found")?;
        if mode == PermissionMode::Bypass
            && i.db
                .projects
                .iter()
                .any(|p| p.id == s.project && p.is_chief())
            && !is_claude_provider(&provider)
        {
            // Only Claude's tool permissions are enforced independently of the mode (--disallowedTools); a Codex/ACP chief stays in its read-only sandbox.
            return Err("Master Chief threads on this provider never run with full access.".into());
        }
        if s.options.restricted {
            return Err(
                "This thread is restricted; send a message with Full access to release it.".into(),
            );
        }
        if mode == PermissionMode::Bypass && crate::scout_safeguard::is_guarded(s) {
            return Err("Scout skills and chats always ask before they send or change anything outside Freddai, so they cannot run with Full access.".into());
        }
        if mode == PermissionMode::Bypass {
            crate::provider_capabilities::resolve(&provider)?
                .validate_controls(true, None, None)?;
        }
        let from = s.options.permission_mode.unwrap_or_default();
        let running = i
            .running
            .get(sid)
            .map(|tx| tx.send(Control::PermissionMode(mode)).is_ok());
        let s = i.db.sessions.iter_mut().find(|s| s.id == sid).unwrap();
        s.options.permission_mode = Some(mode);
        preferences_log(&root, &format!(
            "ev=permission.live_change thread={sid} provider={provider} from={from:?} to={mode:?} running={}",
            running.map_or("no".to_string(), |ok| if ok { "yes".into() } else { "send_failed".into() })
        ));
        if running == Some(false) {
            preferences_log(&root, &format!("ev=permission.live_apply_failed thread={sid} provider={provider} reason=turn_channel_closed"));
        }
        // No process is running: a request carried over a restart is answered here (resumes the agent
        // under the new mode) instead of staying in "Needs you".
        let carried = (running.is_none() && mode == PermissionMode::Bypass)
            .then(|| {
                i.db.sessions
                    .iter()
                    .find(|s| s.id == sid)
                    .and_then(|s| s.pending.clone())
            })
            .flatten()
            .filter(|f| crate::carried_request::is_carried(Some(f)));
        self.0.commit(i)?;
        if let Some(f) = carried {
            let key = if f["request_id"].is_null() {
                f["id"].to_string()
            } else {
                f["request_id"].to_string()
            };
            preferences_log(&root, &format!("ev=approval.bypass_auto_accept thread={sid} provider={provider} reason=mode_switched_carried"));
            self.respond_carried(sid, &key, true, json!({}))?;
        }
        Ok(())
    }
    fn session_approval(
        session: &Session,
        provider: &str,
        commander: bool,
        restricted: bool,
        frame: &Value,
    ) -> Result<SessionApproval> {
        if restricted {
            return Err("Restricted runs only allow one request at a time.".into());
        }
        if crate::scout_safeguard::is_guarded(session) {
            return Err("A Scout skill or chat asks before every action, so this cannot be allowed for the whole session.".into());
        }
        if provider == "codex"
            && protocol::codex_mcp_approval_server(frame).is_some()
            && !protocol::codex_mcp_session_scope(frame)
        {
            return Err("Codex only offers one-time approval for this request.".into());
        }
        let kind = protocol::approval_kind(provider, frame)
            .ok_or("Session approval is unavailable for this request.")?;
        if commander
            && !is_claude_provider(provider)
            && (provider != "codex" || protocol::codex_mcp_approval_server(frame).is_none())
        {
            return Err(
                "Master Chief can only remember Codex MCP tool approvals for a session.".into(),
            );
        }
        if is_claude_provider(provider) {
            // Every Claude turn is a fresh `--resume` process that reports a new session_id, so the grant is keyed on the
            // Freddai thread (the outer `session_allow` key) alone.
            return Ok(SessionApproval {
                account: session.account.clone(),
                provider_session: String::new(),
                kind,
            });
        }
        let provider_session = session
            .provider_id
            .as_ref()
            .ok_or("Session approval is unavailable until the provider session starts.")?;
        if frame["params"]["threadId"]
            .as_str()
            .is_some_and(|thread| thread != provider_session)
        {
            return Err("This request belongs to a different provider session.".into());
        }
        Ok(SessionApproval {
            account: session.account.clone(),
            provider_session: provider_session.clone(),
            kind,
        })
    }

    pub(crate) fn show_approval(
        &self,
        sid: &str,
        provider: &str,
        commander: bool,
        restricted: bool,
        mut frame: Value,
    ) {
        self.update(sid, |s| {
            let unavailable = Self::session_approval(
                s,
                provider,
                commander,
                restricted || s.options.restricted,
                &frame,
            )
            .err();
            frame["freddai"] = json!({"session_scope_unavailable":unavailable});
            if crate::scout_safeguard::is_guarded(s) {
                let shown = crate::scout_safeguard::describe(&frame);
                frame["freddai"]["safeguard"] = shown;
                crate::scout_safeguard::log_request("scout.safeguard.held", &s.id, &frame);
            }
            s.pending = Some(frame);
            s.status = "waiting".into();
        });
    }

    /// Evaluate the current thread mode and the grants for its current provider session.
    pub(crate) fn auto_allow(
        &self,
        sid: &str,
        provider: &str,
        commander: bool,
        restricted: bool,
        frame: &Value,
    ) -> Option<(&'static str, String)> {
        let i = self.0.lock().unwrap();
        let session = i.db.sessions.iter().find(|s| s.id == sid)?;
        if crate::scout_safeguard::is_guarded(session) {
            // Scout skill / chat thread: no Full access and no remembered grants. Only the narrow reads run unasked.
            return crate::scout_safeguard::free_decision(&i.root, frame)
                .map(|tool| ("scout_free", tool));
        }
        let restricted = restricted || session.options.restricted;
        if !bypass_blocked(provider, commander, restricted)
            && session.options.permission_mode.unwrap_or_default() == PermissionMode::Bypass
        {
            if let Some(label) =
                protocol::bypass_auto_approve(provider, PermissionMode::Bypass, false, frame)
            {
                return Some(("full_access", label));
            }
        }
        let grant = Self::session_approval(session, provider, commander, restricted, frame).ok()?;
        i.session_allow
            .get(sid)
            .is_some_and(|grants| grants.contains(&grant))
            .then_some(("session_allowlist", grant.kind))
    }
    pub fn respond(&self, sid: &str, request_id: &str, allow: bool, answers: Value) -> Result<()> {
        self.respond_scoped(sid, request_id, allow, answers, false)
    }
    /// `for_session`: also remember this kind of request as allowed for the rest of the thread's
    /// session (provider-native scope where available, plus the host allowlist).
    pub fn respond_scoped(
        &self,
        sid: &str,
        request_id: &str,
        allow: bool,
        answers: Value,
        for_session: bool,
    ) -> Result<()> {
        self.respond_via(sid, request_id, allow, answers, for_session, None)
    }
    /// [`Self::respond_scoped`] with the surface the answer came from (`None` / `"desktop"` = the desktop window). A
    /// request raised by a Scout skill or chat thread can only be answered from the desktop window: the owner's own
    /// click, never the phone companion, an agent, an MCP tool or an automatic mode.
    pub fn respond_via(
        &self,
        sid: &str,
        request_id: &str,
        allow: bool,
        answers: Value,
        for_session: bool,
        via: Option<&str>,
    ) -> Result<()> {
        let mut i = self.0.lock().unwrap();
        let s =
            i.db.sessions
                .iter()
                .find(|s| s.id == sid)
                .ok_or("Thread not found")?;
        let f = s.pending.as_ref().ok_or("Request is no longer pending")?;
        let key = if f["request_id"].is_null() {
            f["id"].to_string()
        } else {
            f["request_id"].to_string()
        };
        if key != request_id {
            return Err("This request has changed; review it again.".into());
        }
        let guarded_frame = crate::scout_safeguard::is_guarded(s).then(|| f.clone());
        if let Some(frame) = &guarded_frame {
            if let Some(origin) = via.filter(|v| *v != "desktop") {
                crate::scout_log::event(
                    &json!({"event": "scout.safeguard.approval_refused", "thread": sid, "origin": origin, "content_hash": crate::scout_safeguard::content_hash(frame)}),
                );
                return Err("This request came from a Scout thread reading email, so it can only be answered in Freddai on your Mac.".into());
            }
        }
        if crate::carried_request::is_carried(Some(f)) {
            if allow && for_session {
                let error = "Session approval is unavailable after a host restart. Allow and resume to answer this request.";
                preferences_log(&i.root, &format!("ev=approval.session_scope_rejected thread={sid} request={request_id} reason={error:?}"));
                return Err(error.into());
            }
            drop(i);
            if let Some(frame) = &guarded_frame {
                crate::scout_safeguard::log_request(
                    if allow {
                        "scout.safeguard.approved"
                    } else {
                        "scout.safeguard.declined"
                    },
                    sid,
                    frame,
                );
            }
            return self.respond_carried(sid, request_id, allow, answers);
        }
        let a =
            i.db.accounts
                .iter()
                .find(|a| a.id == s.account)
                .ok_or("Account not found")?;
        let provider = &a.provider;
        let scope = if allow && for_session {
            "session"
        } else {
            "once"
        };
        preferences_log(&i.root, &format!("ev=approval.responded thread={sid} provider={provider} request={request_id} allow={allow} scope={scope}"));
        let grant = if allow && for_session {
            let commander =
                i.db.projects
                    .iter()
                    .any(|p| p.id == s.project && p.is_chief());
            let grant = match f["freddai"]["session_scope_unavailable"].as_str() {
                Some(reason) => Err(reason.into()),
                None => Self::session_approval(
                    s,
                    provider,
                    commander,
                    s.options.restricted || s.options.schedule_permission_only,
                    f,
                ),
            };
            Some(grant.map_err(|reason| {
                preferences_log(&i.root, &format!("ev=approval.session_scope_rejected thread={sid} provider={provider} request={request_id} reason={reason:?}"));
                reason
            })?)
        } else {
            None
        };
        let frame = if grant.is_some() {
            protocol::approval_response_session(provider, f)?
        } else {
            protocol::approval_response(provider, f, allow, &answers)?
        };
        let sent = i
            .running
            .get(sid)
            .ok_or("Agent is no longer running")?
            .send(Control::Reply { frame, grant });
        if sent.is_err() {
            drop(i);
            self.recover_lost_turn(sid, "turn.stale_channel", "reply", "interrupted", None);
            return Err("The agent had already stopped, so this answer was not delivered.".into());
        }
        if let Some(frame) = &guarded_frame {
            crate::scout_safeguard::log_request(
                if allow {
                    "scout.safeguard.approved"
                } else {
                    "scout.safeguard.declined"
                },
                sid,
                frame,
            );
        }
        let s = i.db.sessions.iter_mut().find(|s| s.id == sid).unwrap();
        s.pending = None;
        s.status = "running".into();
        self.0.commit(i)
    }
    /// Answer a request carried over a host restart (`carried_request`). The process is gone:
    /// Deny clears the card (no process starts); Allow resumes the provider session with a
    /// continuation prompt and, for a tool approval, arms a one-shot exact-match allowance for
    /// that resumed turn only.
    fn respond_carried(
        &self,
        sid: &str,
        request_id: &str,
        allow: bool,
        answers: Value,
    ) -> Result<()> {
        let (project, prompt, allowance, label) = {
            let mut i = self.0.lock().unwrap();
            i.load_transcript(sid)?;
            let root = i.root.clone();
            if i.running.contains_key(sid) {
                return Err("A turn is already running in this conversation.".into());
            }
            let s =
                i.db.sessions
                    .iter()
                    .find(|s| s.id == sid)
                    .ok_or("Thread not found")?;
            let frame = s
                .pending
                .clone()
                .filter(|f| crate::carried_request::is_carried(Some(f)))
                .ok_or("Request is no longer pending")?;
            let label = crate::carried_request::label(&frame);
            let account = i.db.accounts.iter().find(|a| a.id == s.account).cloned();
            let gone = if account.is_none() {
                Some("account_missing")
            } else if s.provider_id.is_none() {
                Some("no_provider_session")
            } else {
                None
            };
            if !allow || gone.is_some() {
                let s = i.db.sessions.iter_mut().find(|s| s.id == sid).unwrap();
                if let Some(reason) = gone {
                    drop_carried(s, reason, &root);
                } else {
                    s.pending = None;
                    if s.error.as_deref() == Some(CARRIED_ERROR) {
                        s.error = None;
                    }
                    s.messages.push(notice(format!(
                        "You declined the request for \"{label}\" that was asked before Freddai restarted. It did not run and the agent was not resumed."
                    )));
                    preferences_log(
                        &root,
                        &format!(
                            "ev=approval.carried_over_declined thread={sid} request={label:?}"
                        ),
                    );
                }
                s.updated = now();
                if let Some(q) = i.db.queues.iter_mut().find(|q| {
                    q.session == sid
                        && q.paused
                        && q.pause_reason.as_deref() == Some("carried_request")
                }) {
                    q.pause(&root, "user_stop");
                }
                self.0.commit(i)?;
                return match gone {
                    Some("account_missing") => Err("This thread's agent account was removed, so the request cannot be resumed. It was dropped.".into()),
                    Some(_) => Err("This thread's agent session cannot be resumed, so the request was dropped. Send a message to continue.".into()),
                    None => Ok(()),
                };
            }
            let account = account.unwrap();
            let (tool, _) = crate::carried_request::claude_tool(&frame)
                .ok_or("Request is no longer pending")?;
            let question = crate::carried_request::is_question(tool);
            // Restricted threads gain nothing: a tool they are denied is never pre-approved.
            let commander =
                i.db.projects
                    .iter()
                    .any(|p| p.id == s.project && p.is_chief());
            let denied = (commander || s.options.restricted)
                && claude_disallowed_tools(s.options.restricted)
                    .split(',')
                    .any(|t| t == tool);
            let allowance = if question || denied {
                None
            } else {
                crate::carried_request::Allowance::from_frame(&frame)
            };
            if denied {
                preferences_log(&root, &format!("ev=approval.carried_over_not_armed thread={sid} reason=tool_disallowed tool={tool}"));
            }
            // A missing CLI keeps the card and says so, instead of failing after the card is gone.
            #[cfg(test)]
            let scripted = test_agent::command(&root).is_some();
            #[cfg(not(test))]
            let scripted = false;
            let check = if scripted {
                Ok(())
            } else {
                command(&account, &root).map(|_| ())
            };
            if let Err(e) = check {
                preferences_log(&root, &format!("ev=approval.carried_over_resume_failed thread={sid} phase=precheck error={e:?}"));
                return Err(format!("Cannot resume the agent: {e}"));
            }
            let prompt = if question {
                crate::carried_request::answers_prompt(&frame, &answers)
            } else {
                crate::carried_request::allow_prompt(&frame)
            };
            (s.project.clone(), prompt, allowance, label)
        };
        let armed = allowance.is_some();
        let options = LaunchOptions {
            host_composed: true,
            carried: Some(crate::carried_request::Resume {
                request: request_id.into(),
                allowance,
            }),
            ..Default::default()
        };
        let root = self.root_dir();
        match self.launch_with(project, None, prompt, Some(sid.into()), options) {
            Ok(_) => {
                preferences_log(&root, &format!("ev=approval.carried_over_resumed thread={sid} armed={armed} request={label:?}"));
                let _guard = QUEUE_LOCK.lock().unwrap();
                let mut i = self.0.lock().unwrap();
                if let Some(q) = i.db.queues.iter_mut().find(|q| {
                    q.session == sid
                        && q.paused
                        && q.pause_reason.as_deref() == Some("carried_request")
                }) {
                    q.resume(&root, "carried_request_answered");
                }
                self.0.commit(i)
            }
            Err(e) => {
                preferences_log(&root, &format!("ev=approval.carried_over_resume_failed thread={sid} phase=launch error={e:?}"));
                Err(format!(
                    "Could not resume the agent; the request is still here. {e}"
                ))
            }
        }
    }
    /// Persist the uncertainty boundary before any user prompt bytes can reach the provider.
    /// If persistence fails, restore the in-memory receipt and do not send the prompt.
    fn record_dispatch(&self, sid: &str) -> Result<()> {
        let mut i = self.0.lock().unwrap();
        let session =
            i.db.sessions
                .iter_mut()
                .find(|s| s.id == sid)
                .ok_or("Thread not found")?;
        let Some(attempt) = session.executions.last_mut() else {
            return Ok(());
        }; // legacy/fixture turn
        let previous = attempt.clone();
        let at = now();
        attempt.dispatch(at)?;
        // The receipt must be on disk before Ok, but the lock is released during the write.
        let sid = sid.to_string();
        self.0.commit_or(i, move |i| {
            // Undo only our own receipt: leave a stop cause or newer state set meanwhile alone.
            if let Some(a) =
                i.db.sessions
                    .iter_mut()
                    .find(|s| s.id == sid)
                    .and_then(|s| s.executions.last_mut())
                    .filter(|a| a.dispatched_at == Some(at))
            {
                a.dispatched_at = previous.dispatched_at;
                a.state = previous.state;
                a.effects_uncertain = previous.effects_uncertain;
            }
        })
    }
    fn record_stop(session: &mut Session, cause: &str) {
        if let Some(attempt) = session.executions.last_mut().filter(|a| a.active()) {
            // A concurrent host shutdown must not turn an explicit Stop into resumable work.
            if attempt.stop_cause.as_deref() != Some("user") {
                attempt.stop_cause = Some(cause.into());
            }
        }
    }
    fn update(&self, sid: &str, f: impl FnOnce(&mut Session)) {
        self.update_timed(sid, f);
    }
    /// Returns (lock_wait_ms, lock_held_ms, write_db_ms).
    /// Streamed edits only mark the database dirty for the debounced persister. A status or
    /// provider-id change (turn start/finish, waiting, resume handle) is written immediately.
    fn update_timed(&self, sid: &str, f: impl FnOnce(&mut Session)) -> (f64, f64, f64) {
        let t0 = std::time::Instant::now();
        let mut guard = self.0.lock().unwrap();
        let wait = crate::timing::ms(t0);
        let held_from = std::time::Instant::now();
        // Bypass Guard::deref_mut: this path tracks exactly which session changed.
        let i: &mut Inner = &mut guard.g;
        // Every change goes to a loaded transcript; a flush never writes an unloaded one.
        if let Err(e) = i.load_transcript(sid) {
            preferences_log(
                &i.root,
                &format!("ev=storage.load_failed phase=update thread={sid} error={e:?}"),
            );
            return (wait, crate::timing::ms(held_from), 0.0);
        }
        let mut critical = false;
        let mut found = false;
        // A new approval/question card the user must answer (told to Commander after the lock is released).
        let mut attention: Option<Value> = None;
        if let Some(s) = i.db.sessions.iter_mut().find(|s| s.id == sid) {
            let (status, provider, tasks) =
                (s.status.clone(), s.provider_id.clone(), s.tasks.clone());
            let pending_before = s.pending.clone();
            let before: HashMap<_, _> = s
                .messages
                .iter()
                .map(|m| (m.id.clone(), m.clone()))
                .collect();
            f(s);
            if s.status != "done" {
                s.dismissed_error = None;
            }
            // A request card is durable as soon as it is shown: stamp when it was asked and write it
            // immediately, so a host restart can bring it back (`carried_request`).
            let pending_changed = s.pending != pending_before;
            if pending_changed {
                if let Some(frame) = s.pending.as_mut() {
                    crate::carried_request::stamp_asked(frame, now());
                }
            }
            if let Some(attempt) = s.executions.last_mut() {
                attempt.observe(&s.status, s.provider_id.as_deref(), now());
            }
            let revisions = i.message_rev.entry(sid.to_string()).or_default();
            let ids: std::collections::HashSet<_> = s.messages.iter().map(|m| &m.id).collect();
            revisions.retain(|id, _| ids.contains(id));
            for message in &s.messages {
                if before.get(&message.id) != Some(message) {
                    revisions.insert(message.id.clone(), i.revision + 1);
                }
            }
            s.updated = now();
            critical = s.status != status
                || s.provider_id != provider
                || s.tasks != tasks
                || pending_changed;
            if pending_changed && s.status == "waiting" {
                attention = s.pending.clone();
            }
            found = true;
        }
        if critical {
            if let Some(session) = i.db.sessions.iter().find(|s| s.id == sid).cloned() {
                if i.db.schedules.iter().any(|s| {
                    s.runs
                        .iter()
                        .any(|r| !r.finished && session.requests.contains(&r.id))
                }) {
                    for schedule in &mut i.db.schedules {
                        schedule.observe_session(&session);
                    }
                    i.floor = i.revision + 1;
                }
            }
        }
        if found {
            i.revision += 1;
            let rev = i.revision;
            i.changes.publish(rev);
            i.session_rev.insert(sid.to_string(), rev);
            i.dirty.store(true, Ordering::SeqCst);
        }
        let held = crate::timing::ms(held_from);
        drop(guard);
        // Never write under the lock: the persister writes it right away (no backoff).
        if critical {
            self.0.request_urgent_persist();
        }
        if let Some(frame) = attention {
            crate::commander::on_attention(self, sid, &frame);
        }
        (wait, held, 0.0)
    }
    fn message(&self, sid: &str, key: String, role: &str, text: String, append: bool) {
        let delta_chars = text.chars().count();
        let msg_id = key.clone();
        let mut new_len = 0usize;
        let (wait, held, write) = self.update_timed(sid, |s| {
            if let Some(m) = s.messages.iter_mut().find(|m| m.id == key) {
                if append {
                    m.text.push_str(&text)
                } else {
                    m.text = text.into()
                }
                // New text replaces any stored preview marker; the next flush re-splits it.
                m.full = None;
                new_len = m.text.chars().count();
            } else {
                new_len = text.chars().count();
                s.messages.push(Message {
                    id: key,
                    role: role.into(),
                    text: text.into(),
                    attachments: vec![],
                    origin: None,
                    at: Some(now()),
                    full: None,
                    quotes: vec![],
                })
            }
        });
        crate::timing::log(
            "host",
            format_args!(
                "ev=delta_applied session={sid} message={msg_id} role={role} append={append} delta_chars={delta_chars} new_text_chars={new_len} lock_wait_ms={wait:.2} lock_held_ms={held:.2} write_db_ms={write:.2}"
            ),
        );
    }
    /// Agent thinking as a `reasoning` message, size-capped (see `reasoning::merge`). Empty replacements never erase text.
    fn reasoning(&self, sid: &str, key: String, text: &str, append: bool) {
        if text.is_empty() && !append {
            return;
        }
        self.update(sid, |s| {
            if let Some(m) = s.messages.iter_mut().find(|m| m.id == key) {
                crate::reasoning::merge(&mut m.text, text, append);
            } else {
                let mut body = String::new();
                crate::reasoning::merge(&mut body, text, true);
                s.messages.push(Message {
                    id: key,
                    role: "reasoning".into(),
                    text: body.into(),
                    attachments: vec![],
                    origin: None,
                    at: Some(now()),
                    full: None,
                    quotes: vec![],
                });
            }
        });
    }
    fn mark_started(&self, sid: &str) {
        let mut i = self.0.lock().unwrap();
        if let Some(s) = i.db.sessions.iter_mut().find(|s| s.id == sid) {
            s.status = "running".into();
            let aid = s.account.clone();
            let pid = s.project.clone();
            if s.options.scheduled {
                return;
            }
            // Master Chief keeps its own agent pick: its turns must not move the global "last used" that ordinary new threads fall back to.
            let commander = i.db.projects.iter().any(|p| p.id == pid && p.is_chief());
            if !commander {
                i.db.preferences.last = Some(aid.clone());
            }
            if let Some(p) = i.db.projects.iter_mut().find(|p| p.id == pid) {
                p.last = Some(aid)
            }
        }
        let _ = self.0.commit(i);
    }
    fn run_turn(
        &self,
        s: &Session,
        a: &Account,
        p: &Project,
        root: &Path,
        prompt: &str,
        control: mpsc::Receiver<Control>,
    ) -> Result<()> {
        if !is_acp(&a.provider) && !self.auth_status(&a.id)? {
            return Err(
                "Sign in to this account in Accounts, then create or resume a thread.".into(),
            );
        }
        if matches!(control.try_recv(), Ok(Control::Cancel)) {
            worker_path("run_turn.cancel_before_launch");
            self.update(&s.id, |s| s.status = "interrupted".into());
            return Ok(());
        }
        if a.provider == "gemini" && !self.auth_status(&a.id)? {
            return Err("Sign in to Gemini in Accounts before starting this thread.".into());
        }
        let mut resolved = s.clone();
        let (config, routing) = {
            let i = self.0.lock().unwrap();
            (
                i.db.preferences.model_configuration.clone(),
                i.db.preferences.task_routing.clone(),
            )
        };
        let chief_model = chief_turn_model(&routing, p, &s.id, root);
        let (model, effort) = crate::model_levels::resolve(
            &config,
            &a.provider,
            chief_model.as_deref().or(s.options.model.as_deref()),
            s.options.effort.as_deref(),
            &|| command(a, root),
        )?;
        if a.provider == "ollama" {
            let catalog = crate::models::ollama()?;
            let rows = catalog.as_array().ok_or("Invalid Ollama catalog")?;
            let selected = model
                .as_deref()
                .or_else(|| rows.first()?.get("model")?.as_str())
                .ok_or("Install a model in Ollama on the host computer first.")?;
            if !rows.iter().any(|row| row["model"] == selected) {
                return Err(format!("Ollama model {selected} is no longer installed."));
            }
            resolved.options.model = Some(selected.into());
        } else if a.provider == crate::openrouter::PROVIDER {
            resolved.options.model = Some(openrouter_model(model)?);
        } else {
            resolved.options.model = model;
        }
        resolved.options.effort = effort;
        let s = &resolved;
        let mut cmd = command(a, root)?;
        if a.provider == crate::openrouter::PROVIDER {
            if let Some(slug) = &s.options.model {
                pin_openrouter_models(&mut cmd, slug);
            }
        }
        cmd.current_dir(&p.path)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());
        let capabilities = crate::provider_capabilities::resolve(&a.provider)?;
        if capabilities.protocol == crate::provider_capabilities::Protocol::ClaudeStream {
            // Restricted runs get the Commander tool restrictions.
            cmd.args(claude_args(s, p.is_chief() || s.options.restricted));
            if apply_commander_compaction(&mut cmd, true, p.is_commander()) {
                preferences_log(
                    root,
                    &format!(
                        "ev=context.auto_compact.configured provider=claude window={} thread={} chief=true",
                        COMMANDER_AUTO_COMPACT_WINDOW, s.id
                    ),
                );
            }
        } else {
            cmd.args(capabilities.launch_arguments);
            if capabilities.model_selection
                == crate::provider_capabilities::ModelSelection::LaunchArgument
            {
                if let Some(model) = &s.options.model {
                    cmd.args(["--model", model]);
                }
            }
            if a.provider == "grok" {
                cmd.arg("stdio");
            }
        }
        crate::agent_mcp::configure(
            &mut cmd,
            &a.provider,
            root,
            &p.id,
            &s.id,
            s.options.restricted,
            p.is_chief(),
            p.is_manager(),
            crate::scout_safeguard::is_guarded(s),
        )?;
        self.run_protocol(s, a, p, prompt, control, cmd)
    }
    fn run_protocol(
        &self,
        s: &Session,
        a: &Account,
        p: &Project,
        prompt: &str,
        control: mpsc::Receiver<Control>,
        mut cmd: Command,
    ) -> Result<()> {
        worker_path("run_protocol.setup");
        let capabilities = crate::provider_capabilities::resolve(&a.provider)?;
        let compact = a.provider == "codex" && crate::commands::codex_compact(prompt)?;
        if compact && !s.options.attachments.is_empty() {
            return Err("Send /compact on its own, without attachments.".into());
        }
        if compact && s.provider_id.is_none() {
            return Err("Start a conversation before using /compact.".into());
        }
        let root = self.0.lock().unwrap().root.clone();
        let attachments = crate::attachments::blocks(&root, &s.options.attachments, &a.provider)?;
        #[cfg(windows)]
        let (mut child, job) =
            crate::windows_process::spawn(&mut cmd).map_err(|e| e.to_string())?;
        #[cfg(windows)]
        let guard = Some(job);
        #[cfg(not(windows))]
        let mut child = cmd.spawn().map_err(|e| e.to_string())?;
        #[cfg(not(windows))]
        let guard = match crate::watchdog::Guard::start(child.id()) {
            Ok(g) => g,
            Err(e) => {
                terminate(&mut child);
                return Err(format!("Cannot supervise agent: {e}"));
            }
        };
        worker_path("run_protocol.spawned");
        WORKER_CHILD_REAPED.with(|c| c.set(Some(false)));
        let mut stdin = child.stdin.take().ok_or("Agent stdin unavailable")?;
        let (tx, rx) = mpsc::channel();
        let stdout = child.stdout.take().unwrap();
        let out = tx.clone();
        std::thread::spawn(move || {
            for line in BufReader::new(stdout).lines() {
                match line {
                    Ok(l) => {
                        if out.send((false, l)).is_err() {
                            break;
                        }
                    }
                    Err(_) => break,
                }
            }
        });
        let stderr = child.stderr.take().unwrap();
        std::thread::spawn(move || {
            for l in BufReader::new(stderr)
                .lines()
                .map_while(std::result::Result::ok)
            {
                if tx.send((true, l)).is_err() {
                    break;
                }
            }
        });
        fn send(w: &mut impl Write, v: Value) -> Result<()> {
            w.write_all(format!("{v}\n").as_bytes())
                .and_then(|_| w.flush())
                .map_err(|e| e.to_string())
        }
        let mut tracker = crate::background_tasks::Tracker::seeded(if a.provider == "codex" {
            vec![]
        } else {
            s.tasks.clone()
        });
        let result = (|| {
            if is_acp(&a.provider) {
                send(&mut stdin, crate::acp::initialize())?;
            } else if a.provider == "codex" {
                send(
                    &mut stdin,
                    json!({"id":1,"method":"initialize","params":{"clientInfo":{"name":"freddai","version":"0.1.0"},"capabilities":{"experimentalApi":true}}}),
                )?;
            } else {
                send(
                    &mut stdin,
                    json!({"type":"control_request","request_id":"init","request":{"subtype":"initialize","hooks":null}}),
                )?;
            }
            let start = std::time::Instant::now();
            let mut ready = false;
            let mut acp_init = Value::Null;
            let mut acp_session = String::new();
            let mut codex_thread = s.provider_id.clone().unwrap_or_default();
            let mut child_reads = std::collections::HashSet::<String>::new();
            let mut children: Vec<_> = s
                .tasks
                .iter()
                .filter(|child| a.provider == "codex" && child.kind.as_deref() == Some("Codex"))
                .cloned()
                .collect();
            let mut last_child_read = std::time::Instant::now();
            let mut codex_turn = String::new();
            let mut codex_compaction = None;
            let mut steering = std::collections::HashMap::<
                String,
                (QueuedMessage, mpsc::Sender<Result<()>>),
            >::new();
            let mut turn_key = id();
            let mut handoff: Option<SteeringHandoff> = None;
            // Claude steering that was written without an interrupt and is not yet confirmed consumed (see `QueuedSteer`).
            let mut queued_steers: Vec<QueuedSteer> = Vec::new();
            // `stop_task` control requests in flight: request_id -> task_id.
            let mut stop_requests = std::collections::HashMap::<String, String>::new();
            let mut stop_seq = 0u32;
            let mut claude_turn_active = true;
            let mut claude_compacting = false;
            let mut last_handoff_sent: Option<std::time::Instant> = None;
            let mut stale_guard_used = false;
            // Stall guard while holding for background sub-agents (see background_tasks.rs module docs).
            let env_secs = |key: &str, default: u64| {
                std::env::var(key)
                    .ok()
                    .and_then(|v| v.trim().parse::<u64>().ok())
                    .unwrap_or(default)
            };
            let stall_after = Duration::from_secs(env_secs("FREDDAI_BACKGROUND_STALL_SECS", 600));
            let wedge_after = Duration::from_secs(env_secs("FREDDAI_BACKGROUND_WEDGE_SECS", 300));
            // How long a steered message may stay unconsumed after the running turn already ended before it is reported lost.
            let steer_consume_after =
                Duration::from_secs(env_secs("FREDDAI_STEER_CONSUME_SECS", 30));
            let mut last_frame_at = std::time::Instant::now();
            let (freeze_secs, freeze_probe_secs) = (
                env_secs("FREDDAI_FREEZE_SECS", 600),
                env_secs("FREDDAI_FREEZE_PROBE_SECS", 60),
            );
            // Tests: a process-global env override would make every parallel fixture agent look frozen, so only the
            // dedicated freeze fixture thread gets short thresholds.
            #[cfg(test)]
            let (freeze_secs, freeze_probe_secs) = if s.id == FREEZE_SESSION {
                (2, 1)
            } else {
                (freeze_secs, freeze_probe_secs)
            };
            let freeze_after = Duration::from_secs(freeze_secs);
            let freeze_probe_every = Duration::from_secs(freeze_probe_secs);
            let mut last_probe: Option<(std::time::Instant, crate::process_health::Probe)> = None;
            let mut nudged_at: Option<std::time::Instant> = None;
            let mut nudged_names: Vec<String> = Vec::new();
            let mut held_session = String::new();
            let mut gate = crate::turn_gate::ResultGate::default();
            let mut acp_prompt_id = 104_u64;
            let mut pending_queue = std::collections::VecDeque::<Value>::new();
            // The user's Allow on a carried-over approval: first permission request of this turn only.
            let mut carried_shot = crate::carried_request::OneShot::new(
                s.options.carried.as_ref().and_then(|r| r.allowance.clone()),
                &root,
                &s.id,
            );
            let mut claude_stream = crate::claude_stream::TextStream::default();
            let mut claude_blocks = crate::claude_stream::BlockIndex::default();
            loop {
                worker_path(if tracker.pending() > 0 {
                    "loop.holding_on_subagents"
                } else {
                    "loop"
                });
                // Expire before sending anything, even when the provider emits a continuous stream.
                if handoff
                    .as_ref()
                    .is_some_and(|h| h.started.elapsed() >= Duration::from_secs(25))
                {
                    let h = handoff.take().unwrap();
                    preferences_log(
                        &root,
                        &format!(
                            "ev=steer.handoff.expired thread={} interrupt_ack={} turn_ended={}",
                            s.id, h.interrupt_ack, h.turn_ended
                        ),
                    );
                    let _ = h.ack.send(Err("The agent did not finish interrupting in time. Your update was not sent; retry when the turn settles.".into()));
                    if h.turn_ended && tracker.pending() == 0 {
                        self.update(&s.id, |s| {
                            s.status = "interrupted".into();
                            s.pending = None;
                        });
                        return Ok(());
                    }
                }
                if handoff.as_ref().is_some_and(|h| {
                    h.interrupt_ack
                        && h.turn_ended
                        && (!h.inferred_idle
                            || h.result_seen
                            || h.ack_at
                                .is_some_and(|t| t.elapsed() >= Duration::from_millis(1500)))
                }) {
                    let h = handoff.take().unwrap();
                    // Clear old permission cards and give the new response separate transcript keys.
                    pending_queue.clear();
                    self.update(&s.id, |s| {
                        s.pending = None;
                        s.status = "running".into();
                        s.error = None;
                    });
                    turn_key = id();
                    claude_stream = crate::claude_stream::TextStream::default();
                    claude_blocks = crate::claude_stream::BlockIndex::default();
                    let result = send(&mut stdin, h.input)
                        .and_then(|_| self.record_steering(&s.id, h.message));
                    let _ = h.ack.send(result.clone());
                    result?;
                    preferences_log(
                        &root,
                        &format!(
                            "ev=steer.handoff.sent thread={} wait_ms={}",
                            s.id,
                            h.started.elapsed().as_millis()
                        ),
                    );
                    last_handoff_sent = Some(std::time::Instant::now());
                    stale_guard_used = false;
                    claude_turn_active = true;
                    gate.prompt_sent();
                }
                match control.try_recv() {
                    Ok(Control::Cancel) => {
                        worker_path("loop.cancel");
                        let provider = a.provider.clone();
                        let root = root.clone();
                        self.update(&s.id, |s| {
                            s.status = "interrupted".into();
                            // Quit or upgrade while a card waits: keep it for the next host (carried over).
                            let host_stop = s.executions.last().is_some_and(|a| {
                                matches!(
                                    a.stop_cause.as_deref(),
                                    Some("host_upgrade" | "host_shutdown")
                                )
                            });
                            if host_stop {
                                carry_over_after_restart(s, &provider, true, &root);
                            } else {
                                s.pending = None;
                            }
                        });
                        return Ok(());
                    }
                    Ok(Control::Steer(message, ack)) => {
                        if compact {
                            let _ = ack
                                .send(Err("Queue your message until compaction finishes.".into()));
                            continue;
                        }
                        // The provider sees the quote; the recorded message keeps what the user typed.
                        let wire_prompt = self.steer_prompt(&s.id, &message);
                        if capabilities.steering
                            == crate::provider_capabilities::Steering::QueueIntoTurn
                        {
                            // Claude Code: no interrupt. The CLI takes the message at the next tool boundary of the running turn
                            // (sub-agents keep running), or starts a turn at once when idle/holding.
                            if !ready {
                                let _ = ack.send(Err(
                                    "The agent is still starting. Try again when it is running."
                                        .into(),
                                ));
                                continue;
                            }
                            let blocks = match crate::attachments::blocks(
                                &root,
                                &message.options.attachments,
                                &a.provider,
                            ) {
                                Ok(blocks) => blocks,
                                Err(error) => {
                                    let _ = ack.send(Err(error));
                                    continue;
                                }
                            };
                            let session = self
                                .snapshot()
                                .sessions
                                .into_iter()
                                .find(|x| x.id == s.id)
                                .and_then(|x| x.provider_id)
                                .unwrap_or_default();
                            let steer_uuid = id();
                            let mut input =
                                protocol::user_message("claude", &wire_prompt, &session);
                            let mut content = vec![json!({"type":"text","text":wire_prompt})];
                            content.extend(blocks);
                            input["message"]["content"] = json!(content);
                            input["uuid"] = json!(steer_uuid);
                            let message_id = message.id.clone();
                            if let Err(error) = send(&mut stdin, input) {
                                preferences_log(
                                    &root,
                                    &format!(
                                        "ev=steer.write_failed level=error thread={} error={:?}",
                                        s.id, error
                                    ),
                                );
                                let _ = ack.send(Err(format!(
                                    "Could not deliver your message to Claude Code: {error}"
                                )));
                                return Err(format!(
                                    "Could not deliver your message to Claude Code: {error}"
                                ));
                            }
                            // A turn blocked on a permission card would never reach a tool boundary: deny open cards.
                            let current = self
                                .snapshot()
                                .sessions
                                .into_iter()
                                .find(|x| x.id == s.id)
                                .and_then(|x| x.pending);
                            for frame in current.into_iter().chain(pending_queue.drain(..)) {
                                send(&mut stdin, steer_denied_permission(&frame)?)?;
                            }
                            self.update(&s.id, |s| {
                                s.pending = None;
                                s.status = "running".into();
                                s.error = None;
                            });
                            let recorded = self.record_steering(&s.id, message);
                            let written = std::time::Instant::now();
                            // Written while the CLI is idle or holding: nothing is running that could reach a tool boundary, so
                            // the message must be consumed promptly and the lost-timer starts now.
                            let idle_at_write = !claude_turn_active;
                            queued_steers.push(QueuedSteer {
                                uuid: steer_uuid,
                                message_id,
                                written,
                                result_deferred: idle_at_write.then_some(written),
                            });
                            preferences_log(&root, &format!("ev=steer.queued thread={} pending={} claude_turn_active={} hold={} outstanding={}", s.id, tracker.pending(), claude_turn_active, tracker.holding(), queued_steers.len()));
                            if let Err(error) = &recorded {
                                preferences_log(
                                    &root,
                                    &format!(
                                        "ev=steer.record_failed level=error thread={} error={:?}",
                                        s.id, error
                                    ),
                                );
                            }
                            let _ = ack.send(recorded);
                        } else if capabilities.steering
                            != crate::provider_capabilities::Steering::NativeTurn
                        {
                            if !ready || handoff.is_some() {
                                let _ = ack.send(Err("The agent is starting or already interrupting. Try again when it is running.".into()));
                                continue;
                            }
                            // Validate attachments before interrupting any work.
                            let blocks = crate::attachments::blocks(
                                &root,
                                &message.options.attachments,
                                &a.provider,
                            );
                            let input = blocks.and_then(|blocks| {
                                if is_acp(&a.provider) {
                                    crate::provider_capabilities::AcpCapabilities::negotiate(
                                        &acp_init,
                                    )?
                                    .validate_prompt(&blocks)?;
                                }
                                let mut content = vec![json!({"type":"text","text":wire_prompt})];
                                content.extend(blocks);
                                if is_acp(&a.provider) {
                                    Ok(crate::acp::request(
                                        acp_prompt_id + 1000,
                                        "session/prompt",
                                        crate::acp::conversation_prompt(&acp_session, content),
                                    ))
                                } else {
                                    let session = self
                                        .snapshot()
                                        .sessions
                                        .into_iter()
                                        .find(|x| x.id == s.id)
                                        .and_then(|x| x.provider_id)
                                        .unwrap_or_default();
                                    let mut input =
                                        protocol::user_message("claude", &wire_prompt, &session);
                                    input["message"]["content"] = json!(content);
                                    input["uuid"] = json!(message.id);
                                    Ok(input)
                                }
                            });
                            let input = match input {
                                Ok(input) => input,
                                Err(error) => {
                                    let _ = ack.send(Err(error));
                                    continue;
                                }
                            };
                            let interrupt = if is_acp(&a.provider) {
                                json!({"jsonrpc":"2.0","method":"session/cancel","params":{"sessionId":acp_session}})
                            } else {
                                json!({"type":"control_request","request_id":format!("interrupt-{}", message.id),"request":{"subtype":"interrupt"}})
                            };
                            send(&mut stdin, interrupt)?;
                            // ACP requires cancelled responses for every outstanding permission.
                            let current = self
                                .snapshot()
                                .sessions
                                .into_iter()
                                .find(|x| x.id == s.id)
                                .and_then(|x| x.pending);
                            for frame in current.into_iter().chain(pending_queue.drain(..)) {
                                send(&mut stdin, cancelled_permission(&a.provider, &frame)?)?;
                            }
                            self.update(&s.id, |s| {
                                s.pending = None;
                                s.status = "running".into();
                            });
                            preferences_log(&root, &format!("ev=steer.handoff.start thread={} inferred_idle={} claude_turn_active={} pending={}", s.id, !is_acp(&a.provider) && !claude_turn_active, claude_turn_active, tracker.pending()));
                            handoff = Some(SteeringHandoff {
                                message,
                                ack,
                                input,
                                started: std::time::Instant::now(),
                                interrupt_ack: is_acp(&a.provider),
                                turn_ended: !is_acp(&a.provider) && !claude_turn_active,
                                inferred_idle: !is_acp(&a.provider) && !claude_turn_active,
                                ack_at: is_acp(&a.provider).then(std::time::Instant::now),
                                result_seen: false,
                            });
                        } else if codex_turn.is_empty() {
                            let _ = ack.send(Err("The Codex turn is still starting or has ended. Try again when it is running.".into()));
                        } else {
                            let input = crate::attachments::blocks(
                                &root,
                                &message.options.attachments,
                                "codex",
                            );
                            match input {
                                Err(error) => {
                                    let _ = ack.send(Err(error));
                                }
                                Ok(blocks) => {
                                    let key = format!("steer-{}", message.id);
                                    let mut input = protocol::user_message(
                                        "codex",
                                        &wire_prompt,
                                        &codex_thread,
                                    )["params"]["input"]
                                        .as_array()
                                        .unwrap()
                                        .clone();
                                    input.extend(blocks);
                                    send(
                                        &mut stdin,
                                        json!({"id":key,"method":"turn/steer","params":{"threadId":codex_thread,"expectedTurnId":codex_turn,"input":input}}),
                                    )?;
                                    steering.insert(key, (message, ack));
                                }
                            }
                        }
                    }
                    Ok(Control::StopTask { task_id, ack }) => {
                        let described = tracker
                            .tasks()
                            .iter()
                            .find(|t| t.id == task_id && t.status == "running")
                            .map(|t| t.description.clone());
                        let Some(description) = described else {
                            preferences_log(
                                &root,
                                &format!(
                                    "ev=task.stop.rejected thread={} task={} reason=not_running",
                                    s.id, task_id
                                ),
                            );
                            let _ = ack.send(Err(format!("Task {task_id} is not a currently running background task in this thread (it may have already finished).")));
                            continue;
                        };
                        stop_seq += 1;
                        let request_id = format!("stop-task-{task_id}-{stop_seq}");
                        match send(
                            &mut stdin,
                            json!({"type":"control_request","request_id":request_id,"request":{"subtype":"stop_task","task_id":task_id}}),
                        ) {
                            Ok(()) => {
                                tracker.request_stop(&task_id);
                                stop_requests.insert(request_id, task_id.clone());
                                preferences_log(&root, &format!("ev=task.stop.sent thread={} task={} description={:?} pending={}", s.id, task_id, description, tracker.pending()));
                                let _ = ack.send(Ok(()));
                            }
                            Err(error) => {
                                preferences_log(&root, &format!("ev=task.stop.failed level=error thread={} task={} error={:?}", s.id, task_id, error));
                                let _ = ack.send(Err(format!(
                                    "Could not send the stop request to Claude Code: {error}"
                                )));
                                return Err(format!(
                                    "Could not send the stop request to Claude Code: {error}"
                                ));
                            }
                        }
                    }
                    Ok(Control::PermissionMode(mode)) => {
                        let via = if capabilities.protocol
                            == crate::provider_capabilities::Protocol::ClaudeStream
                        {
                            send(
                                &mut stdin,
                                json!({"type":"control_request","request_id":format!("perm-mode-{}", id()),"request":{"subtype":"set_permission_mode","mode":mode.claude_mode()}}),
                            )?;
                            "set_permission_mode+host_auto_approve"
                        } else {
                            // Codex applies its approval/sandbox policy at the next turn start; this turn is covered by host auto-approval.
                            "host_auto_approve"
                        };
                        preferences_log(
                            &root,
                            &format!(
                                "ev=permission.live_applied thread={} provider={} to={:?} via={}",
                                s.id, a.provider, mode, via
                            ),
                        );
                        if mode == PermissionMode::Bypass
                            && !bypass_blocked(
                                &a.provider,
                                p.is_chief(),
                                s.options.restricted || crate::scout_safeguard::is_guarded(s),
                            )
                            && handoff.is_none()
                        {
                            let current = self
                                .snapshot()
                                .sessions
                                .into_iter()
                                .find(|x| x.id == s.id)
                                .and_then(|x| x.pending);
                            let mut kept = Vec::new();
                            let mut resolved = 0;
                            for frame in current.into_iter().chain(pending_queue.drain(..)) {
                                let reply =
                                    protocol::bypass_auto_approve(&a.provider, mode, false, &frame)
                                        .map(|label| {
                                            (
                                                label,
                                                protocol::approval_response(
                                                    &a.provider,
                                                    &frame,
                                                    true,
                                                    &json!({}),
                                                ),
                                            )
                                        });
                                match reply {
                                    Some((label, Ok(reply))) => {
                                        send(&mut stdin, reply)?;
                                        resolved += 1;
                                        preferences_log(&root, &format!("ev=approval.bypass_auto_accept thread={} provider={} tool={} reason=mode_switched_pending", s.id, a.provider, label));
                                    }
                                    Some((label, Err(error))) => {
                                        preferences_log(&root, &format!("ev=permission.live_apply_failed thread={} provider={} tool={} reason={:?}", s.id, a.provider, label, error));
                                        kept.push(frame);
                                    }
                                    None => kept.push(frame),
                                }
                            }
                            if resolved > 0 {
                                let mut kept = kept.into_iter();
                                self.update(&s.id, |s| {
                                    s.pending = kept.next();
                                    s.status = if s.pending.is_some() {
                                        "waiting"
                                    } else {
                                        "running"
                                    }
                                    .into();
                                });
                                pending_queue.extend(kept);
                            } else {
                                pending_queue.extend(kept.into_iter().skip(1));
                            }
                        }
                    }
                    Ok(Control::Reply { frame, grant }) => {
                        if handoff.is_some() {
                            continue;
                        }
                        let request = frame
                            .get("id")
                            .unwrap_or(&frame["response"]["request_id"])
                            .to_string();
                        if let Err(error) = send(&mut stdin, frame) {
                            preferences_log(&root, &format!("ev=approval.reply_failed thread={} provider={} request={request} error={error:?}", s.id, a.provider));
                            return Err(error);
                        }
                        preferences_log(
                            &root,
                            &format!(
                                "ev=approval.reply_written thread={} provider={} request={request}",
                                s.id, a.provider
                            ),
                        );
                        if let Some(grant) = grant {
                            preferences_log(&root, &format!("ev=approval.session_allow_granted thread={} provider={} kind={} request={request}", s.id, a.provider, grant.kind));
                            self.0
                                .lock()
                                .unwrap()
                                .session_allow
                                .entry(s.id.clone())
                                .or_default()
                                .insert(grant);
                        }
                        // Requests queued behind this one may now be covered by a session grant or Full access.
                        while let Some(next) = pending_queue.pop_front() {
                            if let Some((reason, label)) = self.auto_allow(
                                &s.id,
                                &a.provider,
                                p.is_chief(),
                                s.options.restricted || s.options.schedule_permission_only,
                                &next,
                            ) {
                                if let Ok(reply) = protocol::approval_response(
                                    &a.provider,
                                    &next,
                                    true,
                                    &json!({}),
                                ) {
                                    preferences_log(&root, &format!("ev=approval.auto_allowed thread={} provider={} kind={} reason={reason}", s.id, a.provider, label));
                                    send(&mut stdin, reply)?;
                                    continue;
                                }
                            }
                            self.show_approval(
                                &s.id,
                                &a.provider,
                                p.is_chief(),
                                s.options.restricted || s.options.schedule_permission_only,
                                next,
                            );
                            break;
                        }
                    }
                    _ => {}
                }
                if !ready && start.elapsed() > Duration::from_secs(45) {
                    worker_path("loop.init_timeout");
                    return Err(
                        "Agent initialization timed out. Check CLI version and sign-in.".into(),
                    );
                }
                if !children.is_empty() && last_child_read.elapsed() >= Duration::from_secs(3) {
                    last_child_read = std::time::Instant::now();
                    for child in children.iter().filter(|child| child.status == "running") {
                        if child_reads.insert(child.id.clone()) {
                            send(
                                &mut stdin,
                                json!({"id":format!("child-read-{}",child.id),"method":"thread/turns/list","params":{"threadId":child.id,"limit":1,"itemsView":"full"}}),
                            )?;
                        }
                    }
                }
                match rx.recv_timeout(Duration::from_millis(50)) {
                    Ok((true, _)) => {} // Provider stderr can contain secrets; never persist it in the workspace.
                    Ok((false, line)) => {
                        let Ok(v) = serde_json::from_str::<Value>(&line) else {
                            continue;
                        };
                        last_frame_at = std::time::Instant::now();
                        last_probe = None;
                        nudged_at = None; // any output means the child is alive; a later stall may nudge again
                        crate::timing::log(
                            "host",
                            format_args!(
                                "ev=provider_line session={} provider={} bytes={} kind={}",
                                s.id,
                                a.provider,
                                line.len(),
                                v["method"]
                                    .as_str()
                                    .or_else(|| v["params"]["update"]["sessionUpdate"].as_str())
                                    .or_else(|| v["type"].as_str())
                                    .unwrap_or("response")
                            ),
                        );
                        if handoff.is_some()
                            && (v["method"] == "session/request_permission"
                                || (v["type"] == "control_request"
                                    && v["request"]["subtype"] == "can_use_tool"))
                        {
                            send(&mut stdin, cancelled_permission(&a.provider, &v)?)?;
                            continue;
                        }
                        if is_acp(&a.provider) {
                            if !v["error"].is_null() {
                                return Err(v["error"]["message"]
                                    .as_str()
                                    .unwrap_or("Agent protocol error")
                                    .into());
                            }
                            if v["id"] == 101 && !v["result"].is_null() {
                                acp_init = v["result"].clone();
                                crate::provider_capabilities::AcpCapabilities::negotiate(
                                    &acp_init,
                                )?
                                .validate_prompt(&attachments)?;
                                if capabilities.authentication
                                    == crate::provider_capabilities::Authentication::CachedSession
                                {
                                    send(
                                        &mut stdin,
                                        crate::acp::session_with_mcp(
                                            &p.path,
                                            s.provider_id.as_deref(),
                                            &acp_init,
                                            crate::agent_mcp::servers_for(
                                                &root,
                                                &p.id,
                                                &s.id,
                                                s.options.restricted,
                                                p.is_manager(),
                                            )?,
                                        )?,
                                    )?;
                                } else {
                                    send(
                                        &mut stdin,
                                        crate::acp::authenticate(&acp_init, &a.provider)?,
                                    )?;
                                }
                            }
                            if v["id"] == 102 && !v["result"].is_null() {
                                send(
                                    &mut stdin,
                                    crate::acp::session_with_mcp(
                                        &p.path,
                                        s.provider_id.as_deref(),
                                        &acp_init,
                                        crate::agent_mcp::servers_for(
                                            &root,
                                            &p.id,
                                            &s.id,
                                            s.options.restricted,
                                            p.is_manager(),
                                        )?,
                                    )?,
                                )?;
                            }
                            if v["id"] == 103 && !v["result"].is_null() {
                                acp_session = v["result"]["sessionId"]
                                    .as_str()
                                    .or(s.provider_id.as_deref())
                                    .ok_or("Missing ACP session ID")?
                                    .into();
                                self.update(&s.id, |s| s.provider_id = Some(acp_session.clone()));
                                if capabilities.model_selection
                                    == crate::provider_capabilities::ModelSelection::SessionConfig
                                {
                                    if let Some(model) = &s.options.model {
                                        send(
                                            &mut stdin,
                                            crate::acp::select_model(
                                                &v["result"],
                                                &acp_session,
                                                model,
                                            )?,
                                        )?;
                                    }
                                }
                            }
                            let session_ready = v["id"] == 103
                                && !((capabilities.model_selection
                                    == crate::provider_capabilities::ModelSelection::SessionConfig)
                                    && s.options.model.is_some());
                            let model_ready = (capabilities.model_selection
                                == crate::provider_capabilities::ModelSelection::SessionConfig)
                                && s.options.model.is_some()
                                && v["id"] == 105;
                            if (session_ready || model_ready) && !v["result"].is_null() {
                                self.record_dispatch(&s.id)?;
                                let mut input = vec![json!({"type":"text","text":prompt})];
                                input.extend(attachments.clone());
                                send(
                                    &mut stdin,
                                    crate::acp::request(
                                        104,
                                        "session/prompt",
                                        crate::acp::conversation_prompt(&acp_session, input),
                                    ),
                                )?;
                                ready = true;
                                self.mark_started(&s.id);
                            }
                            if v["method"] == "session/request_permission" {
                                if v["params"]["sessionId"] != acp_session {
                                    return Err(
                                        "Permission request belongs to another session".into()
                                    );
                                }
                                if let Some((reason, label)) = self.auto_allow(
                                    &s.id,
                                    &a.provider,
                                    p.is_chief(),
                                    s.options.restricted || s.options.schedule_permission_only,
                                    &v,
                                ) {
                                    preferences_log(&root, &format!("ev=approval.auto_allowed thread={} provider={} kind={} reason={reason}", s.id, a.provider, label));
                                    send(
                                        &mut stdin,
                                        protocol::approval_response(
                                            &a.provider,
                                            &v,
                                            true,
                                            &json!({}),
                                        )?,
                                    )?;
                                } else if self
                                    .snapshot()
                                    .sessions
                                    .iter()
                                    .any(|x| x.id == s.id && x.pending.is_some())
                                {
                                    pending_queue.push_back(v.clone())
                                } else {
                                    self.show_approval(
                                        &s.id,
                                        &a.provider,
                                        p.is_chief(),
                                        s.options.restricted || s.options.schedule_permission_only,
                                        v.clone(),
                                    );
                                }
                            } else if v["method"].is_string() && !v["id"].is_null() {
                                send(
                                    &mut stdin,
                                    json!({"jsonrpc":"2.0","id":v["id"],"error":{"code":-32601,"message":"Client capability not supported"}}),
                                )?;
                            }
                            if v["method"] == "session/update"
                                && v["params"]["sessionId"] == acp_session
                                && v["params"]["update"]["sessionUpdate"]
                                    == "available_commands_update"
                            {
                                crate::commands::record_acp(
                                    &s.id,
                                    &a.provider,
                                    &v["params"]["update"]["availableCommands"],
                                );
                            }
                            if ready
                                && v["method"] == "session/update"
                                && v["params"]["sessionId"] == acp_session
                            {
                                let u = &v["params"]["update"];
                                match u["sessionUpdate"].as_str().unwrap_or("") {
                                    "session_info_update" => {
                                        if let Some(title) = u["title"].as_str() {
                                            self.auto_title(&s.id, "acp", title);
                                        }
                                    }
                                    "agent_message_chunk" => {
                                        if let Some(text) = u["content"]["text"].as_str() {
                                            self.message(
                                                &s.id,
                                                format!("{turn_key}-assistant"),
                                                "assistant",
                                                text.into(),
                                                true,
                                            );
                                        }
                                    }
                                    "agent_thought_chunk" => {
                                        if let Some(text) = u["content"]["text"].as_str() {
                                            self.reasoning(
                                                &s.id,
                                                format!("{turn_key}-thought"),
                                                text,
                                                true,
                                            );
                                        }
                                    }
                                    "tool_call" | "tool_call_update" => self.message(
                                        &s.id,
                                        format!(
                                            "{turn_key}-{}",
                                            u["toolCallId"].as_str().unwrap_or("tool")
                                        ),
                                        "tool",
                                        crate::message_media::pretty_stripped(u),
                                        false,
                                    ),
                                    "plan" => self.message(
                                        &s.id,
                                        format!("{turn_key}-plan"),
                                        "tool",
                                        crate::reasoning::acp_plan(u).unwrap_or_else(|| {
                                            serde_json::to_string_pretty(u).unwrap_or_default()
                                        }),
                                        false,
                                    ),
                                    _ => {}
                                }
                            }
                            if v["id"] == acp_prompt_id && !v["result"].is_null() {
                                if let Some(h) = handoff.as_mut() {
                                    h.turn_ended = true;
                                    acp_prompt_id += 1000;
                                    continue;
                                }
                                let reason =
                                    v["result"]["stopReason"].as_str().unwrap_or("unknown");
                                self.update(&s.id, |s| {
                                    s.pending = None;
                                    s.status = if reason == "end_turn" {
                                        "done"
                                    } else if reason == "cancelled" {
                                        "interrupted"
                                    } else {
                                        "failed"
                                    }
                                    .into();
                                    if !["end_turn", "cancelled"].contains(&reason) {
                                        s.error = Some(format!("Agent stopped: {reason}"));
                                    }
                                });
                                return Ok(());
                            }
                        } else if a.provider == "codex" {
                            if let Some(child_id) = v["id"]
                                .as_str()
                                .and_then(|id| id.strip_prefix("child-read-"))
                            {
                                child_reads.remove(child_id);
                                if let Some(child) = children.iter_mut().find(|c| c.id == child_id)
                                {
                                    if let Some(items) = v["result"]["data"][0]["items"].as_array()
                                    {
                                        let mut activity: Vec<String> = items
                                            .iter()
                                            .rev()
                                            .filter_map(|item| {
                                                match item["type"].as_str()? {
                                                    "agentMessage" => item["text"].as_str(),
                                                    "commandExecution" => item["command"].as_str(),
                                                    "mcpToolCall" => item["tool"].as_str(),
                                                    _ => None,
                                                }
                                                .map(|text| text.chars().take(2000).collect())
                                            })
                                            .take(64)
                                            .collect();
                                        activity.reverse();
                                        if child.activity != activity {
                                            child.activity = activity;
                                            self.update(&s.id, |parent| {
                                                if let Some(task) = parent
                                                    .tasks
                                                    .iter_mut()
                                                    .find(|t| t.id == child_id)
                                                {
                                                    task.activity.clone_from(&child.activity);
                                                }
                                            });
                                        }
                                    }
                                }
                                continue;
                            }
                            if let Some((message, ack)) =
                                v["id"].as_str().and_then(|key| steering.remove(key))
                            {
                                if !v["error"].is_null() {
                                    let _ = ack.send(Err(v["error"]["message"]
                                        .as_str()
                                        .unwrap_or("Steering was rejected")
                                        .into()));
                                } else {
                                    let result = self.record_steering(&s.id, message);
                                    let _ = ack.send(result);
                                }
                                continue;
                            }
                            if !v["error"].is_null() {
                                return Err(v["error"]["message"]
                                    .as_str()
                                    .unwrap_or("Codex protocol error")
                                    .into());
                            }
                            if v["id"] == 1 && !v["result"].is_null() {
                                send(&mut stdin, json!({"method":"initialized","params":{}}))?;
                                send(&mut stdin, {
                                    let mut v = protocol::codex_start(
                                        &p.path,
                                        s.provider_id.as_deref(),
                                        effective_permission_mode(s),
                                    );
                                    if let Some(model) = &s.options.model {
                                        v["params"]["model"] = json!(model);
                                    }
                                    apply_codex_speed(&mut v, s.options.speed.as_deref());
                                    v["params"]["developerInstructions"] =
                                        json!(protocol::conversation_instructions(p.is_chief()));
                                    // Restricted runs get the Commander read-only sandbox.
                                    if p.is_chief() || s.options.restricted {
                                        v["params"]["sandbox"] = json!("read-only");
                                        v["params"]["approvalPolicy"] = json!("on-request");
                                    }
                                    v
                                })?;
                            }
                            if v["id"] == 2 && !v["result"].is_null() {
                                let tid = v["result"]["thread"]["id"]
                                    .as_str()
                                    .ok_or("Missing Codex session ID")?;
                                codex_thread = tid.into();
                                self.update(&s.id, |s| s.provider_id = Some(tid.into()));
                                self.record_dispatch(&s.id)?;
                                if compact {
                                    send(
                                        &mut stdin,
                                        json!({"id":3,"method":"thread/compact/start","params":{"threadId":tid}}),
                                    )?;
                                    preferences_log(&root, &format!("ev=codex.compact.dispatched thread={} method=thread/compact/start", s.id));
                                    continue;
                                }
                                send(&mut stdin, {
                                    let mut v = protocol::user_message("codex", prompt, tid);
                                    v["params"]["input"]
                                        .as_array_mut()
                                        .unwrap()
                                        .extend(attachments.clone());
                                    if let Some(e) = &s.options.effort {
                                        v["params"]["effort"] = json!(e);
                                    }
                                    apply_codex_speed(&mut v, s.options.speed.as_deref());
                                    v
                                })?;
                            }
                            if v["id"] == 3 && !v["result"].is_null() {
                                if !compact {
                                    codex_turn =
                                        v["result"]["turn"]["id"].as_str().unwrap_or("").into();
                                }
                                ready = true;
                                self.mark_started(&s.id);
                            }
                            let method = v["method"].as_str().unwrap_or("");
                            let params = &v["params"];
                            if !v["id"].is_null() && !method.is_empty() {
                                if protocol::approval_response("codex", &v, false, &json!({}))
                                    .is_err()
                                {
                                    send(
                                        &mut stdin,
                                        json!({"id":v["id"],"error":{"code":-32601,"message":"This interaction is not supported by Freddai yet"}}),
                                    )?;
                                    self.message(
                                        &s.id,
                                        id(),
                                        "notice",
                                        format!("Unsupported interaction: {method}"),
                                        false,
                                    );
                                } else if let Some(tool) = crate::scout_auto::auto_approve_tool(
                                    s.origin.as_ref().map(|o| o.kind.as_str()),
                                    s.options.restricted,
                                    &v,
                                ) {
                                    // Headless Scout run: nobody can approve; the host already gates the freddai_scout_* tools.
                                    preferences_log(
                                        &root,
                                        &format!(
                                            "ev=scout.auto_approve thread={} tool={}",
                                            s.id, tool
                                        ),
                                    );
                                    let reply =
                                        protocol::approval_response("codex", &v, true, &json!({}))?;
                                    send(&mut stdin, reply)?;
                                } else if let Some((reason, label)) = self.auto_allow(
                                    &s.id,
                                    &a.provider,
                                    p.is_chief(),
                                    s.options.restricted || s.options.schedule_permission_only,
                                    &v,
                                ) {
                                    // Judged against the thread's CURRENT mode and session grants, not the launch snapshot.
                                    preferences_log(&root, &format!("ev=approval.auto_allowed thread={} provider={} kind={} reason={reason}", s.id, a.provider, label));
                                    let reply =
                                        protocol::approval_response("codex", &v, true, &json!({}))?;
                                    send(&mut stdin, reply)?;
                                } else {
                                    if self
                                        .snapshot()
                                        .sessions
                                        .iter()
                                        .any(|x| x.id == s.id && x.pending.is_some())
                                    {
                                        pending_queue.push_back(v.clone());
                                    } else {
                                        self.show_approval(
                                            &s.id,
                                            &a.provider,
                                            p.is_chief(),
                                            s.options.restricted
                                                || s.options.schedule_permission_only,
                                            v.clone(),
                                        );
                                    }
                                }
                            }
                            if v["id"].is_null()
                                && params["threadId"]
                                    .as_str()
                                    .is_some_and(|tid| tid != codex_thread)
                            {
                                continue;
                            }
                            let item = &params["item"];
                            if matches!(method, "item/started" | "item/completed")
                                && item["type"] == "collabAgentToolCall"
                            {
                                for tid in item["receiverThreadIds"]
                                    .as_array()
                                    .into_iter()
                                    .flatten()
                                    .filter_map(Value::as_str)
                                {
                                    if item["tool"] == "spawnAgent"
                                        && !children.iter().any(|c| c.id == tid)
                                    {
                                        children.push(crate::background_tasks::BackgroundTask {
                                            id: tid.into(),
                                            tool_use_id: None,
                                            description: item["prompt"]
                                                .as_str()
                                                .unwrap_or("Sub-agent")
                                                .chars()
                                                .take(160)
                                                .collect(),
                                            kind: Some("Codex".into()),
                                            status: "running".into(),
                                            activity: vec![],
                                            summary: None,
                                            interrupted: false,
                                            parent_task_id: None,
                                        });
                                    }
                                    if let Some(child) = children.iter_mut().find(|c| c.id == tid) {
                                        let state = &item["agentsStates"][tid];
                                        if let Some(status) = state["status"].as_str() {
                                            child.status = match status {
                                                "completed" => "completed",
                                                "errored" | "notFound" => "failed",
                                                "shutdown" | "interrupted" => "stopped",
                                                _ => "running",
                                            }
                                            .into();
                                        }
                                        if let Some(message) = state["message"].as_str() {
                                            child.summary =
                                                Some(message.chars().take(8000).collect());
                                        }
                                        self.update(&s.id, |parent| {
                                            if let Some(task) =
                                                parent.tasks.iter_mut().find(|t| t.id == tid)
                                            {
                                                *task = child.clone();
                                            } else {
                                                parent.tasks.push(child.clone());
                                            }
                                        });
                                    }
                                }
                            }
                            if method == "turn/started" && params["threadId"] == codex_thread {
                                codex_turn = params["turn"]["id"].as_str().unwrap_or("").into();
                            }
                            if method == "thread/name/updated" && params["threadId"] == codex_thread
                            {
                                if let Some(title) = params["threadName"].as_str() {
                                    self.auto_title(&s.id, "codex", title);
                                }
                            }
                            if method == "thread/tokenUsage/updated" {
                                if let Some(usage) =
                                    crate::conversation_usage::codex(params, &codex_thread)
                                {
                                    self.update(&s.id, |s| s.usage = Some(usage));
                                }
                            }
                            // Codex owns the token trigger and compacts within the user's turn.
                            // Only observe the primary thread, and keep the manual notice on its existing path.
                            if p.is_chief()
                                && !compact
                                && !codex_thread.is_empty()
                                && params["threadId"] == codex_thread
                                && params["turnId"] == codex_turn
                                && params["item"]["type"] == "contextCompaction"
                            {
                                match method {
                                    "item/started" => {
                                        codex_compaction =
                                            params["item"]["id"].as_str().map(str::to_owned);
                                    }
                                    "item/completed" if params["item"]["id"].is_string() => {
                                        codex_compaction = None;
                                        preferences_log(&root, &format!("ev=context.auto_compact.completed thread={} provider=codex", s.id));
                                        self.message(
                                            &s.id,
                                            format!("{turn_key}-auto-compact"),
                                            "notice",
                                            "Conversation compacted automatically.".into(),
                                            false,
                                        );
                                    }
                                    _ => {}
                                }
                            }
                            if method == "item/agentMessage/delta" {
                                let key = params["itemId"].as_str().unwrap_or("assistant");
                                self.message(
                                    &s.id,
                                    format!("{turn_key}-{key}"),
                                    "assistant",
                                    params["delta"].as_str().unwrap_or("").into(),
                                    true,
                                );
                            }
                            if method == "turn/plan/updated" {
                                if let Some(plan) = crate::reasoning::codex_plan(params) {
                                    self.message(
                                        &s.id,
                                        format!("{turn_key}-plan"),
                                        "tool",
                                        plan,
                                        false,
                                    );
                                }
                            }
                            if method == "item/reasoning/summaryTextDelta"
                                || method == "item/reasoning/textDelta"
                            {
                                if let Some(delta) = params["delta"].as_str() {
                                    let key = params["itemId"].as_str().unwrap_or("reasoning");
                                    self.reasoning(&s.id, format!("{turn_key}-{key}"), delta, true);
                                }
                            }
                            if method == "item/reasoning/summaryPartAdded"
                                && params["summaryIndex"].as_u64().unwrap_or(0) > 0
                            {
                                let key = params["itemId"].as_str().unwrap_or("reasoning");
                                self.reasoning(&s.id, format!("{turn_key}-{key}"), "\n\n", true);
                            }
                            if method == "item/completed" {
                                let item = &params["item"];
                                let key = item["id"].as_str().unwrap_or("item");
                                let kind = item["type"].as_str().unwrap_or("");
                                if kind == "agentMessage" {
                                    self.message(
                                        &s.id,
                                        format!("{turn_key}-{key}"),
                                        "assistant",
                                        item["text"].as_str().unwrap_or("").into(),
                                        false,
                                    )
                                } else if kind == "reasoning" {
                                    self.reasoning(
                                        &s.id,
                                        format!("{turn_key}-{key}"),
                                        &crate::reasoning::codex_reasoning(item),
                                        false,
                                    )
                                } else if ["commandExecution", "fileChange", "mcpToolCall"]
                                    .contains(&kind)
                                {
                                    self.message(
                                        &s.id,
                                        format!("{turn_key}-{key}"),
                                        "tool",
                                        crate::message_media::pretty_stripped(item),
                                        false,
                                    )
                                }
                            }
                            if method == "turn/completed" {
                                let status = params["turn"]["status"].as_str().unwrap_or("failed");
                                let incomplete_compaction = codex_compaction.is_some();
                                if incomplete_compaction && status != "interrupted" {
                                    preferences_log(&root, &format!("ev=context.auto_compact.incomplete thread={} provider=codex turn_status={status}", s.id));
                                    self.message(
                                        &s.id,
                                        format!("{turn_key}-auto-compact-incomplete"),
                                        "notice",
                                        "Codex did not confirm automatic context compaction."
                                            .into(),
                                        false,
                                    );
                                }
                                self.update(&s.id, |s| {
                                    s.status = if status == "completed" {
                                        "done"
                                    } else if status == "interrupted" {
                                        "interrupted"
                                    } else {
                                        "failed"
                                    }
                                    .into();
                                    s.error = params["turn"]["error"]["message"]
                                        .as_str()
                                        .or((incomplete_compaction && status == "failed")
                                            .then_some(
                                            "Codex automatic context compaction did not finish.",
                                        ))
                                        .map(String::from);
                                    s.pending = None;
                                });
                                if status == "completed" {
                                    if compact {
                                        self.message(
                                            &s.id,
                                            format!("{turn_key}-compact"),
                                            "notice",
                                            "Conversation compacted.".into(),
                                            false,
                                        );
                                    } else {
                                        self.spawn_codex_title(s, a, p, &root);
                                    }
                                }
                                return Ok(());
                            }
                        } else {
                            if v["type"] == "control_response"
                                && handoff.as_ref().is_some_and(|h| {
                                    v["response"]["request_id"]
                                        == format!("interrupt-{}", h.message.id)
                                })
                            {
                                if v["response"]["subtype"] == "error" {
                                    let h = handoff.take().unwrap();
                                    preferences_log(
                                        &root,
                                        &format!(
                                            "ev=steer.handoff.rejected thread={} error={:?}",
                                            s.id,
                                            v["response"]["error"].as_str().unwrap_or("")
                                        ),
                                    );
                                    let _ = h.ack.send(Err(v["response"]["error"].as_str().unwrap_or("The agent rejected interruption; your update was not sent.").into()));
                                    if h.turn_ended {
                                        self.update(&s.id, |s| {
                                            s.status = "interrupted".into();
                                            s.pending = None;
                                        });
                                        return Ok(());
                                    }
                                } else {
                                    let h = handoff.as_mut().unwrap();
                                    h.interrupt_ack = true;
                                    h.ack_at = Some(std::time::Instant::now());
                                    preferences_log(
                                        &root,
                                        &format!("ev=steer.handoff.ack thread={}", s.id),
                                    );
                                }
                                continue;
                            }
                            if v["type"] == "control_response" {
                                if let Some(task_id) = v["response"]["request_id"]
                                    .as_str()
                                    .and_then(|rid| stop_requests.remove(rid))
                                {
                                    if v["response"]["subtype"] == "error" {
                                        let error = v["response"]["error"]
                                            .as_str()
                                            .unwrap_or("Claude Code rejected the stop request.");
                                        tracker.cancel_stop(&task_id);
                                        preferences_log(&root, &format!("ev=task.stop.failed level=error thread={} task={} error={:?}", s.id, task_id, error));
                                        self.message(
                                            &s.id,
                                            format!("stop-task-failed-{}-{}", task_id, id()),
                                            "notice",
                                            format!(
                                                "Could not stop the sub-agent ({task_id}): {error}"
                                            ),
                                            false,
                                        );
                                    } else {
                                        preferences_log(
                                            &root,
                                            &format!(
                                                "ev=task.stop.ack thread={} task={}",
                                                s.id, task_id
                                            ),
                                        );
                                    }
                                    continue;
                                }
                            }
                            // `--replay-user-messages` echoes every stdin user message. These frames are never new input:
                            // they only confirm delivery of a steering message (matched by uuid) and are otherwise inert.
                            if v["type"] == "user" && v["isReplay"] == true {
                                if let Some(at) = v["uuid"]
                                    .as_str()
                                    .and_then(|u| queued_steers.iter().position(|q| q.uuid == u))
                                {
                                    let q = queued_steers.remove(at);
                                    let started_new_turn = !claude_turn_active;
                                    preferences_log(&root, &format!("ev=steer.consumed thread={} message={} wait_ms={} new_turn={} deferred_result={} hold={} pending={} outstanding={}", s.id, q.message_id, q.written.elapsed().as_millis(), started_new_turn, q.result_deferred.is_some(), tracker.holding(), tracker.pending(), queued_steers.len()));
                                    if started_new_turn {
                                        // The CLI is starting a turn for this message (steer during a hold, or the race where the
                                        // previous turn's result came first): judge its result on its own and key its output afresh.
                                        claude_turn_active = true;
                                        gate.prompt_sent();
                                        turn_key = id();
                                        self.update(&s.id, |s| {
                                            if s.pending.is_none() {
                                                s.status = "running".into();
                                            }
                                        });
                                    }
                                }
                                continue;
                            }
                            if matches!(v["type"].as_str(), Some("assistant" | "stream_event"))
                                && v["parent_tool_use_id"].is_null()
                            {
                                claude_turn_active = true;
                            }
                            gate.observe(&v);
                            if p.is_chief()
                                && v["type"] == "system"
                                && v["parent_tool_use_id"].is_null()
                                && s.provider_id
                                    .as_deref()
                                    .is_none_or(|sid| v["session_id"] == sid)
                            {
                                if v["subtype"] == "status" && v["status"] == "compacting" {
                                    claude_compacting = true;
                                }
                                if v["subtype"] == "compact_boundary" {
                                    claude_compacting = false;
                                    if v["compact_metadata"]["trigger"] == "auto" {
                                        preferences_log(&root, &format!("ev=context.auto_compact.completed thread={} provider={}", s.id, a.provider));
                                        self.message(
                                            &s.id,
                                            format!("{turn_key}-auto-compact"),
                                            "notice",
                                            "Conversation compacted automatically.".into(),
                                            false,
                                        );
                                    }
                                }
                            }
                            if tracker.observe(&v, std::time::Instant::now()) {
                                crate::timing::log("host", format_args!("ev=background_tasks.changed session={} pending={} tasks={}", s.id, tracker.pending(), tracker.tasks().len()));
                                self.update(&s.id, |s| s.tasks = tracker.tasks().to_vec());
                            }
                            if let Some((key, text, append)) = claude_stream.accept(&v) {
                                self.message(&s.id, key, "assistant", text, append);
                            }
                            if let Some((key, text, append)) = claude_stream.accept_thinking(&v) {
                                self.reasoning(&s.id, key, &text, append);
                            }
                            if v["type"] == "control_response"
                                && v["response"]["request_id"] == "init"
                            {
                                if v["response"]["subtype"] == "error" {
                                    return Err("Claude initialization rejected".into());
                                }
                                let needs_title = {
                                    let i = self.0.lock().unwrap();
                                    i.db.sessions
                                        .iter()
                                        .find(|session| session.id == s.id)
                                        .is_some_and(|session| {
                                            session.title_manual == Some(false)
                                                && session
                                                    .messages
                                                    .iter()
                                                    .filter(|m| m.role == "user")
                                                    .count()
                                                    <= 1
                                        })
                                };
                                // The metadata helper also receives the user prompt, so persist before either write.
                                self.record_dispatch(&s.id)?;
                                if needs_title {
                                    // Claude's tool-free helper generates metadata independently of the working turn.
                                    // Older CLI versions reject this request; the local fallback remains usable.
                                    crate::timing::log("host", format_args!("ev=thread_title.requested session={} provider=claude route=generate_session_title", s.id));
                                    send(
                                        &mut stdin,
                                        json!({"type":"control_request","request_id":"freddai-title","request":{"subtype":"generate_session_title","description":prompt,"persist":false}}),
                                    )?;
                                }
                                send(&mut stdin, {
                                    let mut v = protocol::user_message(
                                        "claude",
                                        prompt,
                                        s.provider_id.as_deref().unwrap_or(""),
                                    );
                                    let mut content = vec![json!({"type":"text","text":prompt})];
                                    content.extend(attachments.clone());
                                    v["message"]["content"] = json!(content);
                                    v
                                })?;
                                ready = true;
                                gate.prompt_sent();
                            }
                            if v["type"] == "control_response"
                                && v["response"]["request_id"] == "freddai-title"
                            {
                                if let Some(title) = v["response"]["response"]["title"].as_str() {
                                    self.auto_title(&s.id, "claude", title);
                                } else {
                                    crate::timing::log("host", format_args!("ev=thread_title.failed session={} provider=claude reason={:?}", s.id, v["response"]["error"].as_str().unwrap_or("response carried no title")));
                                }
                            }
                            if v["type"] == "system" && v["subtype"] == "session_title_changed" {
                                if let Some(title) = v["title"].as_str() {
                                    self.auto_title(&s.id, "claude", title);
                                }
                            }
                            if v["type"] == "system" && v["subtype"] == "init" {
                                crate::commands::record_claude_init(&s.id, &v["slash_commands"]);
                                if let Some(tid) = v["session_id"].as_str() {
                                    self.update(&s.id, |s| s.provider_id = Some(tid.into()));
                                }
                                self.mark_started(&s.id);
                            }
                            if v["type"] == "assistant" {
                                if let Some(usage) =
                                    crate::conversation_usage::claude(&v["message"])
                                {
                                    self.update(&s.id, |s| s.usage = Some(usage));
                                }
                                if let Some(blocks) = v["message"]["content"].as_array() {
                                    let message_id =
                                        v["message"]["id"].as_str().unwrap_or(&turn_key);
                                    let indexes = claude_blocks.indexes(message_id, blocks.len());
                                    for (n, b) in indexes.zip(blocks.iter()) {
                                        let key = format!("{message_id}-{n}");
                                        if b["type"] == "text" {
                                            self.message(
                                                &s.id,
                                                key,
                                                "assistant",
                                                b["text"].as_str().unwrap_or("").into(),
                                                false,
                                            )
                                        } else if b["type"] == "thinking" {
                                            self.reasoning(
                                                &s.id,
                                                key,
                                                b["thinking"].as_str().unwrap_or(""),
                                                false,
                                            )
                                        } else if b["type"] == "tool_use" {
                                            self.message(
                                                &s.id,
                                                key,
                                                "tool",
                                                crate::message_media::pretty_stripped(b),
                                                false,
                                            )
                                        }
                                    }
                                }
                            }
                            if v["type"] == "user" {
                                if let Some(blocks) = v["message"]["content"].as_array() {
                                    for block in blocks {
                                        if block["type"] == "tool_result" {
                                            let key = format!(
                                                "result-{}",
                                                block["tool_use_id"].as_str().unwrap_or(&turn_key)
                                            );
                                            self.message(
                                                &s.id,
                                                key,
                                                "tool",
                                                crate::message_media::pretty_stripped(block),
                                                false,
                                            );
                                        }
                                    }
                                }
                            }
                            if v["type"] == "control_request" {
                                if protocol::approval_response("claude", &v, false, &json!({}))
                                    .is_err()
                                {
                                    send(
                                        &mut stdin,
                                        json!({"type":"control_response","response":{"subtype":"error","request_id":v["request_id"],"error":"Unsupported request"}}),
                                    )?
                                } else if carried_shot.armed()
                                    && carried_shot.check(&v)
                                        == crate::carried_request::Check::Apply
                                {
                                    // Exact match of the request the user allowed after the restart.
                                    send(
                                        &mut stdin,
                                        protocol::approval_response(
                                            "claude",
                                            &v,
                                            true,
                                            &json!({}),
                                        )?,
                                    )?;
                                } else if let Some((reason, label)) = self.auto_allow(
                                    &s.id,
                                    &a.provider,
                                    p.is_chief(),
                                    s.options.restricted || s.options.schedule_permission_only,
                                    &v,
                                ) {
                                    preferences_log(&root, &format!("ev=approval.auto_allowed thread={} provider={} kind={} reason={reason}", s.id, a.provider, label));
                                    send(
                                        &mut stdin,
                                        protocol::approval_response(
                                            "claude",
                                            &v,
                                            true,
                                            &json!({}),
                                        )?,
                                    )?;
                                } else {
                                    if self
                                        .snapshot()
                                        .sessions
                                        .iter()
                                        .any(|x| x.id == s.id && x.pending.is_some())
                                    {
                                        pending_queue.push_back(v.clone());
                                    } else {
                                        self.show_approval(
                                            &s.id,
                                            &a.provider,
                                            p.is_chief(),
                                            s.options.restricted
                                                || s.options.schedule_permission_only,
                                            v.clone(),
                                        );
                                    }
                                }
                            }
                            if v["type"] == "result" {
                                claude_turn_active = false;
                                if let Some(h) = handoff.as_mut() {
                                    h.turn_ended = true;
                                    h.result_seen = true;
                                    preferences_log(&root, &format!("ev=steer.handoff.result_swallowed thread={} subtype={} is_error={}", s.id, v["subtype"].as_str().unwrap_or(""), v["is_error"]));
                                    continue;
                                }
                                if !stale_guard_used
                                    && last_handoff_sent
                                        .is_some_and(|t| t.elapsed() < Duration::from_secs(5))
                                    && !gate.has_output()
                                    && v["is_error"] == true
                                    && v["subtype"] == "error_during_execution"
                                    && v["result"].as_str().is_none_or(str::is_empty)
                                {
                                    preferences_log(
                                        &root,
                                        &format!(
                                            "ev=steer.stale_result_ignored thread={} subtype={}",
                                            s.id,
                                            v["subtype"].as_str().unwrap_or("")
                                        ),
                                    );
                                    claude_turn_active = false;
                                    stale_guard_used = true;
                                    continue;
                                }
                                if !queued_steers.is_empty() && v["is_error"] != true {
                                    // A steering message was written but the CLI has not echoed it as consumed, so this result
                                    // closes the turn that was already running; the CLI starts another one for the message.
                                    let now = std::time::Instant::now();
                                    for q in queued_steers.iter_mut() {
                                        q.result_deferred = Some(now);
                                    }
                                    last_frame_at = now;
                                    preferences_log(&root, &format!("ev=steer.result_deferred thread={} subtype={} outstanding={} pending={}", s.id, v["subtype"].as_str().unwrap_or(""), queued_steers.len(), tracker.pending()));
                                    continue;
                                }
                                let failed = v["is_error"].as_bool().unwrap_or(true);
                                if s.options.speed.as_deref() == Some("fast")
                                    && v["fast_mode_state"].as_str() != Some("on")
                                {
                                    let reason = v["fast_mode_disabled_reason"]
                                        .as_str()
                                        .unwrap_or("not reported by Claude Code");
                                    preferences_log(&root, &format!("ev=fast_mode.not_applied level=warn thread={} state={} reason={}", s.id, v["fast_mode_state"].as_str().unwrap_or("missing"), reason));
                                    let note = format!("Fast mode was not applied: {reason}");
                                    self.update(&s.id, |s| {
                                        s.messages.push(Message {
                                            id: id(),
                                            role: "assistant".into(),
                                            text: note.into(),
                                            attachments: vec![],
                                            origin: None,
                                            at: None,
                                            full: None,
                                            quotes: vec![],
                                        })
                                    });
                                }
                                let verdict = gate.on_result(
                                    &v,
                                    failed,
                                    tracker.pending(),
                                    std::time::Instant::now(),
                                );
                                preferences_log(&root, &format!("ev=turn.result thread={} provider_session={} subtype={} is_error={} num_turns={} output_seen={} no_response_placeholder={} pending={} ignored={} verdict={:?}", s.id, v["session_id"].as_str().unwrap_or(""), v["subtype"].as_str().unwrap_or(""), v["is_error"], v["num_turns"], gate.has_output(), gate.placeholder_seen(), tracker.pending(), gate.ignored(), verdict));
                                match verdict {
                                    crate::turn_gate::Verdict::Ignore(_) => continue,
                                    crate::turn_gate::Verdict::Finish => {}
                                }
                                if claude_compacting {
                                    claude_compacting = false;
                                    preferences_log(&root, &format!("ev=context.compact.incomplete thread={} provider={} turn_failed={failed}", s.id, a.provider));
                                    self.message(
                                        &s.id,
                                        format!("{turn_key}-compact-incomplete"),
                                        "notice",
                                        "Claude Code did not confirm context compaction.".into(),
                                        false,
                                    );
                                }
                                if !failed
                                    && tracker.on_result() == crate::background_tasks::Settle::Hold
                                {
                                    // Claude Code answered while background sub-agents still run. Keep the process and
                                    // stream open: it wakes the main agent with their notifications, then sends another result.
                                    if let Some(id) = v["session_id"].as_str() {
                                        held_session = id.to_string();
                                    }
                                    last_frame_at = std::time::Instant::now();
                                    crate::timing::log("host", format_args!("ev=background_tasks.hold session={} pending={} names={:?}", s.id, tracker.pending(), tracker.pending_names()));
                                    self.update(&s.id, |s| {
                                        if s.pending.is_none() {
                                            s.status = "running".into()
                                        }
                                    });
                                    continue;
                                }
                                worker_path("loop.result_done");
                                self.update(&s.id, |s| {
                                    s.status = if failed { "failed" } else { "done" }.into();
                                    s.pending = None;
                                    if failed {
                                        let error = v["result"].as_str().filter(|text| !text.trim().is_empty())
                                            .or_else(|| v["errors"].as_array()?.iter().filter_map(Value::as_str).find(|text| !text.trim().is_empty()));
                                        s.error = Some(error.unwrap_or("Claude turn failed. Check account and CLI configuration.").into());
                                    }
                                });
                                return Ok(());
                            }
                        }
                    }
                    Err(mpsc::RecvTimeoutError::Disconnected) => {
                        worker_path("loop.output_channel_disconnected");
                        if gate.has_empty_success() {
                            self.update(&s.id, |s| {
                                s.status = "done".into();
                                s.pending = None;
                                s.error = None;
                            });
                            return Ok(());
                        }
                        return Err("Agent disconnected before confirming completion".into());
                    }
                    Err(mpsc::RecvTimeoutError::Timeout) => {
                        // `steer.lost` timer: runs only while no turn is active (`!claude_turn_active`) AND the CLI turn is known to
                        // have ended with the steer unconsumed (`result_deferred`, or the steer was written while the CLI was idle/holding).
                        // A turn blocked on a permission card or running a tool is active, so it can never trip this.
                        if !claude_turn_active {
                            if let Some(q) = queued_steers.iter().find(|q| {
                                q.result_deferred
                                    .is_some_and(|t| t.elapsed() >= steer_consume_after)
                            }) {
                                preferences_log(&root, &format!("ev=steer.lost level=error thread={} message={} waited_ms={} hold={} pending={}", s.id, q.message_id, q.written.elapsed().as_millis(), tracker.holding(), tracker.pending()));
                                return Err(format!("Claude Code did not pick up your last message within {} seconds after its turn ended, so it was not processed. Send it again.", steer_consume_after.as_secs()));
                            }
                        }
                        if handoff.is_none() {
                            // The nudge already marked the sub-agents failed, so this stage cannot depend on `holding()`.
                            if let Some(at) = nudged_at
                                .filter(|at| last_frame_at < *at && at.elapsed() > wedge_after)
                            {
                                let names = &nudged_names;
                                let mins = at.elapsed().as_secs() / 60;
                                preferences_log(&root, &format!("ev=background_tasks.wedged thread={} silent_secs={} names={:?}", s.id, at.elapsed().as_secs(), names));
                                return Err(format!(
                                    "Claude Code stopped responding while {} background sub-agent(s) were running ({}): no output for {} minutes. Freddai terminated the process.",
                                    names.len(), names.join(", "), mins.max(1)
                                ));
                            }
                        }
                        if handoff.is_none()
                            && (claude_turn_active || tracker.holding())
                            && !is_acp(&a.provider)
                            && last_frame_at.elapsed() >= freeze_after
                            && last_probe
                                .as_ref()
                                .is_none_or(|(at, _)| at.elapsed() >= freeze_probe_every)
                        {
                            let now = crate::process_health::probe(child.id());
                            let prev = last_probe.replace((std::time::Instant::now(), now.clone()));
                            if prev.is_some_and(|(_, prev)| {
                                crate::process_health::looks_frozen(&prev, &now)
                            }) {
                                let silent = last_frame_at.elapsed();
                                let mins = (silent.as_secs() / 60).max(1);
                                let sample = crate::process_health::capture_sample(
                                    child.id(),
                                    &root.join("logs"),
                                );
                                preferences_log(&root, &format!("ev=agent_process.frozen thread={} silent_secs={} cpu={:?} children={} established={} sample={:?}", s.id, silent.as_secs(), now.cpu_ticks, now.children, now.established, sample));
                                let agents = tracker.pending_agents();
                                if !agents.is_empty() {
                                    let ids: Vec<String> =
                                        agents.iter().map(|(id, _, _)| id.clone()).collect();
                                    tracker.fail_ids(
                                        &ids,
                                        "The Claude Code process froze; Freddai terminated it.",
                                    );
                                    self.update(&s.id, |s| s.tasks = tracker.tasks().to_vec());
                                }
                                let shown =
                                    sample.map_or("none".to_string(), |p| p.display().to_string());
                                return Err(format!("Claude Code froze: no output for {mins} minutes, no CPU activity, no child processes and no open connections. Freddai terminated it. Diagnostics: {shown}. Resend your message to continue."));
                            }
                        }
                        if tracker.holding() && handoff.is_none() {
                            let agents = tracker.pending_agents();
                            if nudged_at.is_none() && !agents.is_empty() {
                                let session = if held_session.is_empty() {
                                    self.snapshot()
                                        .sessions
                                        .into_iter()
                                        .find(|x| x.id == s.id)
                                        .and_then(|x| x.provider_id)
                                        .unwrap_or_default()
                                } else {
                                    held_session.clone()
                                };
                                let home = account_home(a, &root);
                                let paths: Vec<PathBuf> = agents
                                    .iter()
                                    .map(|(id, _, _)| {
                                        crate::background_tasks::subagent_transcript(
                                            &home, &p.path, &session, id,
                                        )
                                    })
                                    .collect();
                                let frame_silence = last_frame_at.elapsed();
                                let silence = crate::background_tasks::newest_mtime(&paths)
                                    .and_then(|m| m.elapsed().ok())
                                    .map_or(frame_silence, |f| f.min(frame_silence));
                                if silence >= stall_after {
                                    let secs = silence.as_secs();
                                    let mins = (secs / 60).max(1);
                                    let names = tracker.pending_names();
                                    preferences_log(&root, &format!("ev=background_tasks.stalled thread={} silent_secs={} pending={} names={:?}", s.id, secs, tracker.pending(), names));
                                    let ids: Vec<String> =
                                        agents.iter().map(|(id, _, _)| id.clone()).collect();
                                    tracker.fail_ids(&ids, &format!("No activity for {mins} minutes. Presumed dead; Freddai asked the main agent to reconcile."));
                                    self.update(&s.id, |s| s.tasks = tracker.tasks().to_vec());
                                    let mut text = format!("Freddai has received nothing from these background sub-agents for {mins} minutes and now treats them as dead:\n");
                                    for ((id, desc, kind), path) in agents.iter().zip(&paths) {
                                        let shown = if path.exists() {
                                            path.display().to_string()
                                        } else {
                                            "unknown".into()
                                        };
                                        text.push_str(&format!(
                                            "- {desc} ({kind}, agentId {id}, transcript {shown})\n"
                                        ));
                                    }
                                    text.push_str("Do not wait for them. Inspect each transcript for partial results, relaunch only what is still needed, then answer the original request with what you have.");
                                    send(
                                        &mut stdin,
                                        protocol::user_message("claude", &text, &session),
                                    )?;
                                    claude_turn_active = true;
                                    gate.prompt_sent();
                                    nudged_at = Some(std::time::Instant::now());
                                    nudged_names =
                                        agents.iter().map(|(_, d, _)| d.clone()).collect();
                                }
                            }
                        }
                        if handoff.is_none()
                            && queued_steers.is_empty()
                            && tracker
                                .wake_overdue(Duration::from_secs(90), std::time::Instant::now())
                        {
                            crate::timing::log(
                                "host",
                                format_args!(
                                    "ev=background_tasks.wake_missing session={} tasks={}",
                                    s.id,
                                    tracker.tasks().len()
                                ),
                            );
                            self.update(&s.id, |s| {
                                s.status = "done".into();
                                s.pending = None;
                            });
                            return Ok(());
                        }
                        if gate.has_empty_success()
                            && (gate.overdue(Duration::from_secs(45), std::time::Instant::now())
                                || child.try_wait().map_err(|e| e.to_string())?.is_some())
                        {
                            preferences_log(
                                &root,
                                &format!(
                                    "ev=turn.empty_success thread={} ignored={}",
                                    s.id,
                                    gate.ignored()
                                ),
                            );
                            self.update(&s.id, |s| {
                                s.status = "done".into();
                                s.pending = None;
                                s.error = None;
                            });
                            return Ok(());
                        }
                        if let Some(exit) = child.try_wait().map_err(|e| e.to_string())? {
                            worker_path("loop.child_exited_before_completion");
                            return Err(format!("Agent exited before confirming completion ({exit}). Check sign-in and CLI version."));
                        }
                    }
                }
            }
        })();
        let mut result = result;
        worker_path("run_protocol.post_loop");
        if tracker.pending() > 0 {
            // The agent process is going away with sub-agents unfinished: never leave them "running" or flip the thread to Completed.
            let stopped = self
                .0
                .lock()
                .unwrap()
                .db
                .sessions
                .iter()
                .any(|x| x.id == s.id && x.status == "interrupted");
            let user_stopped = self
                .0
                .lock()
                .unwrap()
                .db
                .sessions
                .iter()
                .find(|x| x.id == s.id)
                .and_then(|x| x.executions.last())
                .is_some_and(|a| a.stop_cause.as_deref() == Some("user"));
            let (status, why) = if stopped && user_stopped {
                ("stopped", "Stopped by the user.")
            } else if stopped {
                (
                    "stopped",
                    "Freddai closed while this sub-agent was running.",
                )
            } else {
                (
                    "failed",
                    "The agent process ended before this sub-agent reported back.",
                )
            };
            let names = tracker.pending_names();
            tracker.fail_pending(status, why);
            crate::timing::log("host", format_args!("ev=background_tasks.lost session={} status={status} count={} names={names:?} turn_error={:?}", s.id, names.len(), result.as_ref().err()));
            self.update(&s.id, |s| s.tasks = tracker.tasks().to_vec());
            if let Err(e) = &result {
                result = Err(format!(
                    "{e} {} background sub-agent(s) did not finish: {}.",
                    names.len(),
                    names.join(", ")
                ));
            }
        }
        if guard.is_some() {
            drop(guard);
            let _ = child.wait();
        } else {
            terminate(&mut child);
        }
        WORKER_CHILD_REAPED.with(|c| c.set(Some(true)));
        worker_path("run_protocol.child_reaped");
        result
    }
}
pub(crate) fn terminate(child: &mut std::process::Child) {
    #[cfg(unix)]
    unsafe {
        libc::kill(-(child.id() as i32), libc::SIGTERM);
    }
    std::thread::sleep(Duration::from_millis(100));
    #[cfg(unix)]
    unsafe {
        libc::kill(-(child.id() as i32), libc::SIGKILL);
    }
    let _ = child.kill();
    let _ = child.wait();
}
/// One session the user chose to import. The file is located by id inside the chosen account's CLI home;
/// the client never supplies a path.
#[derive(Clone, Deserialize)]
pub struct ImportRequest {
    pub provider: String,
    pub session_id: String,
    pub account: String,
    #[serde(default)]
    pub create_project: bool,
}
#[derive(Clone, Serialize, Debug)]
pub struct ImportOutcome {
    pub session_id: String,
    pub thread: Option<String>,
    /// Already owned by Freddai; nothing was changed.
    pub skipped: bool,
    pub truncated: bool,
    pub error: Option<String>,
}
/// Last shared-instructions / shared-skills error shown per thread, so a failing sync says so once,
/// not every turn. Tracked separately: one success never clears the other's error.
static SHARED_INSTRUCTIONS_SHOWN: Mutex<Vec<(String, String)>> = Mutex::new(Vec::new());
static SHARED_SKILLS_SHOWN: Mutex<Vec<(String, String)>> = Mutex::new(Vec::new());
#[cfg(not(test))]
static SHARED_SKIPPED_LOGGED: Mutex<Vec<PathBuf>> = Mutex::new(Vec::new());

/// Pure decision: the user's real home may be written only for a runtime root inside it and outside
/// the temp dir (tests, and Windows where temp lives inside the home). Paths must be canonical.
pub(crate) fn root_allows_home_sync(root: &Path, home: &Path, temp: &Path) -> bool {
    root.starts_with(home) && !root.starts_with(temp)
}
/// Home that holds `.claude/CLAUDE.md` and the shared skills; None when this runtime must not touch it.
/// Unit tests use a folder under the temp root. Integration tests compile the lib without cfg(test),
/// so the real home is guarded by `root_allows_home_sync`.
fn shared_user_home(root: &Path) -> Option<PathBuf> {
    #[cfg(test)]
    {
        Some(root.join("shared-instructions-test-home"))
    }
    #[cfg(not(test))]
    {
        let home = crate::platform::home_dir()?;
        let ok = match (
            fs::canonicalize(root),
            fs::canonicalize(&home),
            fs::canonicalize(std::env::temp_dir()),
        ) {
            (Ok(r), Ok(h), Ok(t)) => root_allows_home_sync(&r, &h, &t),
            _ => false,
        };
        if ok {
            return Some(home);
        }
        let mut logged = SHARED_SKIPPED_LOGGED.lock().unwrap();
        if !logged.iter().any(|r| r == root) {
            logged.push(root.to_path_buf());
            preferences_log(
                root,
                "INFO ev=shared_instructions.skipped reason=root_outside_home",
            );
        }
        None
    }
}
/// Log a failed sync and show it in the thread once per thread per distinct error.
fn report_shared_failure(
    rt: &Runtime,
    session: &Session,
    root: &Path,
    shown: &Mutex<Vec<(String, String)>>,
    ev: &str,
    provider: &str,
    what: &str,
    error: String,
) {
    preferences_log(
        root,
        &format!("ERROR ev={ev}.failed provider={provider} error={error:?}"),
    );
    let fresh = {
        let mut shown = shown.lock().unwrap();
        if shown.iter().any(|(t, e)| t == &session.id && e == &error) {
            false
        } else {
            shown.retain(|(t, _)| t != &session.id);
            shown.push((session.id.clone(), error.clone()));
            true
        }
    };
    if fresh {
        let text = format!("{what} could not be given to {provider}: {error}");
        rt.update(&session.id, |s| s.messages.push(notice(text)));
    }
}
/// Before a turn: give this account's agent the user's shared rules and skills. Never blocks the
/// turn; a failure is logged and shown once per thread per distinct error.
fn sync_shared(rt: &Runtime, session: &Session, a: &Account, root: &Path) {
    let Some(home) = shared_user_home(root) else {
        return;
    };
    let provider = a.provider.as_str();
    let acct_home = account_home(a, root);
    match crate::shared_instructions::sync(
        provider,
        &acct_home,
        &home,
        &root.join("agent-config-backups"),
    ) {
        Ok(list) => {
            SHARED_INSTRUCTIONS_SHOWN
                .lock()
                .unwrap()
                .retain(|(t, _)| t != &session.id);
            for s in list.iter().filter(|s| s.changed) {
                preferences_log(
                    root,
                    &format!(
                        "INFO ev=shared_instructions.synced provider={provider} path={:?}",
                        s.path.display().to_string()
                    ),
                );
            }
        }
        Err(e) => report_shared_failure(
            rt,
            session,
            root,
            &SHARED_INSTRUCTIONS_SHOWN,
            "shared_instructions",
            provider,
            "Your shared rules (~/.claude/CLAUDE.md)",
            e,
        ),
    }
    // Returned notes are informational and not logged per turn.
    match crate::skills::sync_for_provider(root, &home, provider, &acct_home) {
        Ok(_) => SHARED_SKILLS_SHOWN
            .lock()
            .unwrap()
            .retain(|(t, _)| t != &session.id),
        Err(e) => report_shared_failure(
            rt,
            session,
            root,
            &SHARED_SKILLS_SHOWN,
            "shared_skills",
            provider,
            "Your shared skills",
            e,
        ),
    }
}
/// Checks that must pass before a project's folder is moved or re-pointed. Touches nothing.
fn preflight_project_move(i: &Inner, idx: usize, new_path: &str) -> Result<()> {
    use std::path::Path;
    let project = &i.db.projects[idx];
    if project.kind.is_some() {
        return Err("This project's folder is managed by Freddai and can't be moved.".into());
    }
    let new_canonical = fs::canonicalize(new_path).ok();
    if i.db.projects.iter().enumerate().any(|(n, x)| {
        n != idx
            && (x.path == new_path
                || new_canonical
                    .as_ref()
                    .is_some_and(|c| fs::canonicalize(&x.path).ok().as_ref() == Some(c)))
    }) {
        return Err("This folder already has a project.".into());
    }
    if i.db
        .projects
        .iter()
        .any(|x| x.is_manager() && Path::new(&x.path).starts_with(&project.path))
    {
        return Err(
            "A project manager's folder lives inside this project's folder, so it can't be moved."
                .into(),
        );
    }
    let busy = i.db.sessions.iter().any(|s| {
        (s.project == project.id || s.execution_project.as_deref() == Some(project.id.as_str()))
            && (i.running.contains_key(&s.id)
                || ["starting", "running", "waiting"].contains(&s.status.as_str()))
    });
    if busy {
        return Err("Stop the running threads in this project before moving its folder.".into());
    }
    if let Some(d) = &project.dev_server {
        use crate::preview_grants::{status_within, ServerStatus};
        if !matches!(
            status_within(&i.root, d.port, Duration::from_millis(300)),
            ServerStatus::Stopped | ServerStatus::Failed { .. }
        ) {
            return Err("Stop the project's dev server before moving its folder.".into());
        }
    }
    Ok(())
}
/// Claude config homes and `.claude.json` files outside Freddai's own accounts. Empty under test so tests
/// never touch the real home directory.
#[cfg(not(test))]
fn user_claude_locations() -> (Vec<PathBuf>, Vec<PathBuf>) {
    let home = crate::platform::home_dir();
    let mut homes: Vec<PathBuf> = home.iter().map(|h| h.join(".claude")).collect();
    homes.extend(std::env::var_os("CLAUDE_CONFIG_DIR").map(PathBuf::from));
    (homes, home.iter().map(|h| h.join(".claude.json")).collect())
}
#[cfg(test)]
fn user_claude_locations() -> (Vec<PathBuf>, Vec<PathBuf>) {
    (Vec::new(), Vec::new())
}
/// Apply a planned folder change. Only the folder rename itself can fail (nothing has changed then);
/// every later step logs a `project_move.warning` event and reports a sentence, so the record always
/// ends up matching where the folder actually is.
fn migrate_project_folder(
    i: &mut Inner,
    p: &mut Project,
    old: &str,
    plan: &crate::project_move::Plan,
) -> Result<Vec<String>> {
    use crate::project_move as pm;
    let new = plan.new_path.as_str();
    if plan.mode == pm::Mode::Move {
        pm::move_folder(old, new)?;
    }
    let mut warnings = Vec::new();
    let mut warn = |step: &str, found: Vec<String>| {
        for w in found {
            eprintln!(
                "{}",
                json!({"event":"project_move.warning","project":p.id,"step":step,"old":old,"new":new,"reason":w})
            );
            warnings.push(w);
        }
    };
    let (mut homes, mut json_files) = user_claude_locations();
    homes.extend(i.db.accounts.iter().map(|a| account_home(a, &i.root)));
    json_files.extend(homes.iter().map(|h| h.join(".claude.json")));
    let dedupe = |v: &mut Vec<PathBuf>| {
        let mut seen = HashSet::new();
        v.retain(|x| seen.insert(x.clone()));
    };
    dedupe(&mut homes);
    dedupe(&mut json_files);
    warn("session_dirs", pm::migrate_session_dirs(&homes, old, new));
    warn(
        "claude_json",
        pm::migrate_claude_json(&json_files, old, new),
    );
    p.path = new.to_string();
    if let Some(cwd) = p.dev_server.as_mut().and_then(|d| d.cwd.as_mut()) {
        if let Some(r) = pm::rebase(cwd, old, new) {
            *cwd = r;
        }
    }
    let worktrees = i.root.join("worktrees");
    let mut linked = Vec::new();
    for s in
        i.db.sessions
            .iter_mut()
            .filter(|s| s.project == p.id || s.execution_project.as_deref() == Some(p.id.as_str()))
    {
        if let Some(r) = s
            .working_dir
            .as_deref()
            .and_then(|d| pm::rebase(d, old, new))
        {
            s.working_dir = Some(r);
        }
        for a in &mut s.executions {
            if let Some(r) = pm::rebase(&a.working_directory, old, new) {
                a.working_directory = r;
            }
        }
        if let Some(d) = &s.working_dir {
            if Path::new(d).starts_with(&worktrees) && Path::new(d).exists() {
                linked.push(d.clone());
            }
        }
    }
    if let Err(e) = pm::repair_worktrees(new, &linked) {
        warn("worktree_repair", vec![format!("Couldn't repair this project's thread worktrees ({e}). Threads that use their own worktree may need a new worktree.")]);
    }
    Ok(warnings)
}
fn account_home(a: &Account, root: &Path) -> PathBuf {
    a.config_home
        .clone()
        .unwrap_or_else(|| root.join("accounts").join(&a.id))
}
/// The CLI homes a user's own terminal sessions write to (not owned by any Freddai account unless matched).
pub fn default_import_roots() -> Vec<crate::import::ImportRoot> {
    let home = crate::platform::home_dir();
    [
        ("claude", "CLAUDE_CONFIG_DIR", ".claude"),
        ("codex", "CODEX_HOME", ".codex"),
    ]
    .iter()
    .filter_map(|(provider, env, folder)| {
        let dir = std::env::var_os(env)
            .map(PathBuf::from)
            .or_else(|| home.as_ref().map(|h| h.join(folder)))?;
        Some(crate::import::ImportRoot {
            provider: provider.to_string(),
            home: dir,
            account: None,
        })
    })
    .collect()
}
const IMPORT_COLORS: [&str; 6] = [
    "#8ec6a2", "#7aa2f7", "#e0af68", "#bb9af7", "#f7768e", "#73daca",
];
impl Runtime {
    pub fn import_candidates(&self) -> Result<Vec<crate::import::ImportCandidate>> {
        self.import_candidates_with(default_import_roots())
    }
    /// Sessions found in every Freddai account home plus `defaults`, minus those Freddai already owns.
    pub fn import_candidates_with(
        &self,
        defaults: Vec<crate::import::ImportRoot>,
    ) -> Result<Vec<crate::import::ImportCandidate>> {
        let (roots, owned, projects) = {
            let i = self.0.lock().unwrap();
            let mut roots: Vec<crate::import::ImportRoot> =
                i.db.accounts
                    .iter()
                    .filter(|a| matches!(a.provider.as_str(), "claude" | "codex"))
                    .map(|a| crate::import::ImportRoot {
                        provider: a.provider.clone(),
                        home: account_home(a, &i.root),
                        account: Some(a.id.clone()),
                    })
                    .collect();
            roots.extend(defaults);
            let owned: std::collections::HashSet<String> =
                i.db.sessions
                    .iter()
                    .filter_map(|s| s.provider_id.clone())
                    .collect();
            let projects: Vec<(String, String)> =
                i.db.projects
                    .iter()
                    .map(|p| (p.id.clone(), p.path.clone()))
                    .collect();
            (roots, owned, projects)
        };
        // Same directory reached twice (account + default) is scanned once, attributed to the account.
        let mut seen = std::collections::HashSet::new();
        let roots: Vec<_> = roots
            .into_iter()
            .filter(|r| {
                fs::canonicalize(&r.home)
                    .map(|h| seen.insert((r.provider.clone(), h)))
                    .unwrap_or(false)
            })
            .collect();
        let mut found = crate::import::discover(&roots);
        found.retain(|c| !owned.contains(&c.session_id));
        for c in &mut found {
            if let Some(cwd) = &c.cwd {
                let canonical = fs::canonicalize(cwd)
                    .ok()
                    .map(|p| p.to_string_lossy().into_owned());
                c.cwd_exists = canonical.is_some();
                c.project = projects
                    .iter()
                    .find(|(_, path)| path == cwd || Some(path) == canonical.as_ref())
                    .map(|(id, _)| id.clone());
            }
        }
        Ok(found)
    }
    pub fn import_sessions(&self, requests: Vec<ImportRequest>) -> Result<Vec<ImportOutcome>> {
        if requests.is_empty() {
            return Err("Select at least one session to import".into());
        }
        if requests.len() > 200 {
            return Err("Import at most 200 sessions at a time".into());
        }
        Ok(requests
            .into_iter()
            .map(|r| {
                let session_id = r.session_id.clone();
                match self.import_one(&r) {
                    Ok(o) => o,
                    Err(error) => ImportOutcome {
                        session_id,
                        thread: None,
                        skipped: false,
                        truncated: false,
                        error: Some(error),
                    },
                }
            })
            .collect())
    }
    fn import_one(&self, r: &ImportRequest) -> Result<ImportOutcome> {
        let (account, root) = {
            let i = self.0.lock().unwrap();
            if i.shutting_down {
                return Err("Host is upgrading. Try again shortly.".into());
            }
            if let Some(existing) =
                i.db.sessions
                    .iter()
                    .find(|s| s.provider_id.as_deref() == Some(r.session_id.as_str()))
            {
                return Ok(ImportOutcome {
                    session_id: r.session_id.clone(),
                    thread: Some(existing.id.clone()),
                    skipped: true,
                    truncated: false,
                    error: None,
                });
            }
            let a =
                i.db.accounts
                    .iter()
                    .find(|a| a.id == r.account)
                    .cloned()
                    .ok_or("Account not found. Connect this CLI sign-in in Accounts first.")?;
            (a, i.root.clone())
        };
        if account.provider != r.provider {
            return Err(format!(
                "This session belongs to {}, not the selected account's agent.",
                r.provider
            ));
        }
        let home = account_home(&account, &root);
        let path = crate::import::locate(&r.provider, &home, &r.session_id)
            .ok_or("Session file not found in this account's CLI folder. It may have been deleted or moved.")?;
        let head = crate::import::header(&r.provider, &path)
            .ok_or("This file is not an importable session (no user prompt found).")?;
        let cwd = head
            .cwd
            .clone()
            .ok_or("This session does not record its working folder.")?;
        let canonical = fs::canonicalize(&cwd)
            .map_err(|_| format!("The session's folder no longer exists: {cwd}"))?;
        if !canonical.is_dir() {
            return Err(format!("The session's folder is not a directory: {cwd}"));
        }
        let canonical = canonical.to_string_lossy().into_owned();
        let transcript = crate::import::transcript(&r.provider, &path)?;
        let mut i = self.0.lock().unwrap();
        if let Some(existing) =
            i.db.sessions
                .iter()
                .find(|s| s.provider_id.as_deref() == Some(r.session_id.as_str()))
        {
            return Ok(ImportOutcome {
                session_id: r.session_id.clone(),
                thread: Some(existing.id.clone()),
                skipped: true,
                truncated: false,
                error: None,
            });
        }
        let previous = i.db.clone();
        let project = match i
            .db
            .projects
            .iter()
            .find(|p| p.path == canonical)
            .map(|p| p.id.clone())
        {
            Some(id) => id,
            None if r.create_project => {
                let name = Path::new(&canonical)
                    .file_name()
                    .map(|n| n.to_string_lossy().into_owned())
                    .filter(|n| !n.trim().is_empty())
                    .unwrap_or_else(|| canonical.clone());
                let project = Project {
                    id: id(),
                    name,
                    path: canonical.clone(),
                    color: IMPORT_COLORS[i.db.projects.len() % IMPORT_COLORS.len()].into(),
                    policy: "inherit".into(),
                    account: None,
                    last: None,
                    kind: None,
                    manages: None,
                    dashboard_hidden: false,
                    dashboard_pinned: false,
                    ship_prompt: None,
                    dev_server: None,
                    email_accounts: Vec::new(),
                    objective: None,
                    manager_avatar: None,
                    move_warnings: Vec::new(),
                    move_from: None,
                    model: None,
                };
                let pid = project.id.clone();
                i.db.projects.push(project);
                pid
            }
            None => {
                return Err(format!(
                "No Freddai project for {canonical}. Confirm creating it to import this session."
            ))
            }
        };
        let updated = head.updated;
        let session: Session = serde_json::from_value(json!({
            "id": id(), "project": project, "account": account.id, "title": head.title, "title_manual": false,
            "status": "done", "updated": updated, "last_user_message_at": updated,
            // Imported history is not "new": it must not light up unread indicators.
            "read_at": updated,
            "provider_id": r.session_id, "messages": transcript.messages, "pending": null, "error": null,
        })).map_err(|e| e.to_string())?;
        let thread = session.id.clone();
        i.db.sessions.push(session);
        if let Err(e) = write_db(&i) {
            i.db = previous;
            return Err(e);
        }
        Ok(ImportOutcome {
            session_id: r.session_id.clone(),
            thread: Some(thread),
            skipped: false,
            truncated: transcript.truncated,
            error: None,
        })
    }
}
#[cfg(test)]
mod tests {
    /// Remove a test workspace; the persister may still be finishing an asynchronous write into it.
    pub(super) fn cleanup(root: &Path) {
        for _ in 0..40 {
            if fs::remove_dir_all(root).is_ok() || !root.exists() {
                return;
            }
            std::thread::sleep(Duration::from_millis(50));
        }
        fs::remove_dir_all(root).unwrap();
    }
    use super::*;
    use crate::platform::is_executable;
    #[test]
    fn legacy_scout_origin_kinds_are_runs_and_skills_only() {
        assert!(is_legacy_scout_origin("scout_run"));
        assert!(is_legacy_scout_origin("scout_skill"));
        for other in ["commander", "schedule", HIDDEN_ANALYSIS, "scout", ""] {
            assert!(!is_legacy_scout_origin(other), "{other}");
        }
    }
    #[test]
    fn scout_workspace_is_created_once_inside_the_scout_data_folder_and_hidden() {
        let root = std::env::temp_dir().join(id());
        let rt = Runtime::open(root.clone()).unwrap();
        let first = rt.ensure_scout_workspace().unwrap();
        assert_eq!(first, SCOUT_WORKSPACE_ID);
        assert_eq!(rt.ensure_scout_workspace().unwrap(), first);
        let db = rt.snapshot();
        let ws: Vec<_> = db
            .projects
            .iter()
            .filter(|p| p.id == SCOUT_WORKSPACE_ID)
            .collect();
        assert_eq!(ws.len(), 1);
        assert!(ws[0].dashboard_hidden);
        let dir = std::fs::canonicalize(
            root.join(crate::scout_auto::DATA_DIR)
                .join("scout-workspace"),
        )
        .unwrap();
        assert!(dir.is_dir());
        assert_eq!(ws[0].path, dir.to_string_lossy());
        assert!(!rt.is_scout_thread(Some("nope")) && !rt.is_scout_thread(None));
        cleanup(&root);
    }
    #[test]
    fn master_chief_project_list_omits_the_scout_workspace() {
        let root = std::env::temp_dir().join(id());
        let rt = Runtime::open(root.clone()).unwrap();
        rt.ensure_scout_workspace().unwrap();
        let ctx = crate::mcp::Context {
            project: None,
            thread: None,
        };
        let listed = crate::mcp::dispatch(&rt, "freddai_list_projects", json!({}), &ctx).unwrap();
        assert!(
            listed["projects"]
                .as_array()
                .unwrap()
                .iter()
                .all(|p| p["id"] != json!(SCOUT_WORKSPACE_ID)),
            "{listed}"
        );
        cleanup(&root);
    }
    #[test]
    fn persist_backoff_scales_with_write_duration_and_caps() {
        assert_eq!(persist_backoff(Duration::from_millis(10)), PERSIST_INTERVAL);
        assert_eq!(
            persist_backoff(Duration::from_secs(3)),
            Duration::from_secs(30)
        );
        assert_eq!(
            persist_backoff(Duration::from_secs(20)),
            PERSIST_MAX_BACKOFF
        );
    }
    #[test]
    fn urgent_requests_within_the_gap_coalesce_into_one_write() {
        let (rt, root) = delta_runtime();
        rt.flush().unwrap();
        let seq = |rt: &Runtime| rt.0.inner.lock().unwrap().seq.load(Ordering::SeqCst);
        let wait_until = |ok: &dyn Fn() -> bool, what: &str| {
            let deadline = std::time::Instant::now() + Duration::from_millis(1500);
            while !ok() {
                assert!(std::time::Instant::now() < deadline, "{what}");
                std::thread::sleep(Duration::from_millis(20));
            }
        };
        let base = seq(&rt);
        rt.update("a", |s| s.status = "failed".into());
        wait_until(
            &|| on_disk(&root).sessions[0].status == "failed",
            "first urgent write not within 1.5s",
        );
        let after_first = seq(&rt);
        assert_eq!(after_first, base + 1);
        // Two urgent requests inside the gap: one write, delayed until the gap has elapsed.
        rt.update("b", |s| s.status = "failed".into());
        rt.update("c", |s| s.status = "failed".into());
        wait_until(
            &|| on_disk(&root).sessions[2].status == "failed",
            "critical update not on disk within 1.5s",
        );
        std::thread::sleep(Duration::from_millis(300));
        assert_eq!(
            seq(&rt),
            after_first + 1,
            "burst must produce a single write"
        );
        cleanup(&root);
    }
    #[test]
    fn compact_write_round_trips_through_open() {
        let root = std::env::temp_dir().join(id());
        let rt = Runtime::open(root.clone()).unwrap();
        {
            let mut i = rt.0.lock().unwrap();
            i.db.sessions.push(serde_json::from_value(json!({"id":"rt","project":"p","account":"a","title":"Round","status":"idle","updated":7,"provider_id":"saved","messages":[],"pending":null,"error":null})).unwrap());
            write_db(&i).unwrap();
        }
        let raw = crate::workspace_store::read_value(&root)
            .unwrap()
            .to_string();
        assert!(!raw.contains("\n  "), "output should be compact");
        let reopened = Runtime::open(root).unwrap();
        assert_eq!(reopened.snapshot().sessions[0].id, "rt");
    }
    #[test]
    fn import_migrates_inline_media_out_of_tool_messages() {
        // Old tool output with inline base64 media is stripped once, by the storage import.
        let root = std::env::temp_dir().join(id());
        std::fs::create_dir_all(&root).unwrap();
        let big = serde_json::to_string_pretty(&json!({"type":"tool_result","tool_use_id":"t1","content":[
            {"type":"image","source":{"type":"base64","data":"QUJD".repeat(50_000),"media_type":"image/jpeg"}}]})).unwrap();
        let ws = json!({"accounts":[],"projects":[],"preferences":{},"sessions":[{"id":"s","project":"p","account":"a","title":"T","status":"idle","updated":1,"messages":[
            {"id":"big","role":"tool","text":big},{"id":"small","role":"tool","text":"{\"type\":\"tool_use\"}"}],"pending":null,"error":null}]});
        std::fs::write(
            root.join(crate::workspace_store::LEGACY_JSON),
            ws.to_string(),
        )
        .unwrap();
        let rt = Runtime::open(root.clone()).unwrap();
        let msgs = rt.thread_messages("s").unwrap();
        assert!(msgs[0].2.contains("\"type\": \"omitted\""));
        assert!(!msgs[0].2.contains("QUJD"));
        assert_eq!(msgs[1].2, "{\"type\":\"tool_use\"}");
        rt.flush().unwrap();
        let raw = crate::workspace_store::read_value(&root)
            .unwrap()
            .to_string();
        assert!(!raw.contains("QUJDQUJD"));
        assert!(raw.contains("omitted"));
        cleanup(&root);
    }
    #[test]
    fn thread_pins_persist_without_changing_running_work() {
        let root = std::env::temp_dir().join(id());
        let rt = Runtime::open(root.clone()).unwrap();
        {
            let mut i = rt.0.lock().unwrap();
            i.db.sessions.push(serde_json::from_value(json!({"id":"thread","project":"p","account":"a","title":"Keep","status":"running","updated":42,"provider_id":"saved","messages":[],"pending":null,"error":null})).unwrap());
            assert!(!i.db.sessions[0].pinned);
            i.db.queues.push(ThreadQueue {
                pause_reason: None,
                session: "thread".into(),
                paused: false,
                error: None,
                messages: vec![],
            });
        }
        rt.thread_action("thread", "pin", None).unwrap();
        let snapshot = rt.snapshot();
        assert!(snapshot.sessions[0].pinned);
        assert_eq!(snapshot.sessions[0].status, "running");
        assert_eq!(snapshot.sessions[0].updated, 42);
        assert!(!snapshot.queues[0].paused);
        let stored: serde_json::Value = crate::workspace_store::read_value(&root).unwrap();
        assert_eq!(stored["sessions"][0]["pinned"], true);
        rt.thread_action("thread", "unpin", None).unwrap();
        assert!(!rt.snapshot().sessions[0].pinned);
    }
    #[test]
    fn clear_status_keeps_transcript_queue_and_recency() {
        let root = std::env::temp_dir().join(id());
        let rt = Runtime::open(root.clone()).unwrap();
        {
            let mut i = rt.0.lock().unwrap();
            i.db.sessions.push(serde_json::from_value(json!({"id":"thread","project":"p","account":"a","title":"Keep","status":"failed","updated":42,"messages":[{"id":"m","role":"user","text":"History"}],"pending":null,"error":"Failed"})).unwrap());
            i.db.queues.push(ThreadQueue {
                pause_reason: None,
                session: "thread".into(),
                paused: false,
                error: None,
                messages: vec![],
            });
        }
        rt.thread_action("thread", "clear_status", None).unwrap();
        let saved: Value = crate::workspace_store::read_value(&root).unwrap();
        assert_eq!(saved["sessions"][0]["status"], "idle");
        assert_eq!(saved["sessions"][0]["updated"], 42);
        assert_eq!(saved["sessions"][0]["messages"][0]["text"], "History");
        assert!(!rt.snapshot().queues[0].paused);
        rt.0.lock().unwrap().db.sessions[0].status = "waiting".into();
        assert!(rt.thread_action("thread", "clear_status", None).is_err());
    }
    #[test]
    fn dismiss_failure_marks_done_keeps_text_persists_and_reflags_on_new_failure() {
        let root = std::env::temp_dir().join(id());
        let rt = Runtime::open(root.clone()).unwrap();
        {
            let mut i = rt.0.lock().unwrap();
            i.db.sessions.push(serde_json::from_value(json!({"id":"thread","project":"p","account":"a","title":"Keep","status":"failed","updated":42,"messages":[{"id":"m","role":"user","text":"History"}],"pending":null,"error":"Agent disconnected before confirming completion"})).unwrap());
        }
        rt.thread_action("thread", "dismiss_failure", None).unwrap();
        let s = rt.snapshot().sessions[0].clone();
        assert_eq!((s.status.as_str(), s.error.clone()), ("done", None));
        assert_eq!(
            s.dismissed_error.as_deref(),
            Some("Agent disconnected before confirming completion")
        );
        let saved: Value = crate::workspace_store::read_value(&root).unwrap();
        assert_eq!(saved["sessions"][0]["status"], "done");
        assert_eq!(saved["sessions"][0]["messages"][0]["text"], "History");
        // Survives a restart and is not re-derived as failed.
        drop(rt);
        let reopened = Runtime::open(root.clone()).unwrap();
        let s = reopened.snapshot().sessions[0].clone();
        assert_eq!((s.status.as_str(), s.error.clone()), ("done", None));
        assert!(s.dismissed_error.is_some());
        // Only a failed thread can be dismissed.
        assert!(reopened
            .thread_action("thread", "dismiss_failure", None)
            .is_err());
        // A later failure flags again and drops the dismissal.
        reopened.update("thread", |s| {
            s.status = "failed".into();
            s.error = Some("Late failure".into());
        });
        let s = reopened.snapshot().sessions[0].clone();
        assert_eq!(
            (
                s.status.as_str(),
                s.error.as_deref(),
                s.dismissed_error.clone()
            ),
            ("failed", Some("Late failure"), None)
        );
    }
    #[test]
    fn thread_actions_preserve_identity_history_and_execution_folder() {
        let root = std::env::temp_dir().join(id());
        let rt = Runtime::open(root.clone()).unwrap();
        {
            let mut i = rt.0.lock().unwrap();
            i.db.projects = vec![
                project(),
                Project {
                    id: "other".into(),
                    path: "/other".into(),
                    ..project()
                },
            ];
            i.db.sessions.push(serde_json::from_value(json!({"id":"thread","project":"p","account":"a","title":"Keep","status":"done","updated":42,"provider_id":"saved","messages":[{"id":"m","role":"user","text":"History"}],"pending":null,"error":null})).unwrap());
            i.db.queues.push(ThreadQueue {
                pause_reason: None,
                session: "thread".into(),
                paused: false,
                error: None,
                messages: vec![],
            });
        }
        rt.thread_action("thread", "move", Some("other")).unwrap();
        let moved = rt.snapshot().sessions[0].clone();
        assert_eq!(moved.project, "other");
        assert_eq!(moved.execution_project.as_deref(), Some("p"));
        assert_eq!(moved.account, "a");
        assert_eq!(moved.provider_id.as_deref(), Some("saved"));
        assert_eq!(moved.messages[0].text, "History");
        rt.thread_action("thread", "archive", None).unwrap();
        assert!(rt.snapshot().sessions[0].archived);
        assert!(rt.snapshot().queues[0].paused);
        assert!(rt
            .launch(
                "other".into(),
                None,
                "No launch".into(),
                Some("thread".into())
            )
            .is_err());
        rt.thread_action("thread", "unarchive", None).unwrap();
        rt.thread_action("thread", "delete", None).unwrap();
        assert!(rt.snapshot().sessions[0].deleted_at.is_some());
        assert_eq!(rt.snapshot().sessions[0].messages.len(), 1);
        assert!(rt
            .queue_message("thread", "No queue".into(), LaunchOptions::default())
            .is_err());
        rt.thread_action("thread", "restore", None).unwrap();
        assert!(rt.snapshot().sessions[0].deleted_at.is_none());
        let reopened = Runtime::open(root.clone()).unwrap().snapshot();
        assert_eq!(reopened.sessions[0].execution_project.as_deref(), Some("p"));
        assert_eq!(reopened.sessions[0].provider_id.as_deref(), Some("saved"));
        assert!(rt.thread_action("thread", "move", Some("missing")).is_err());
        assert!(rt.thread_action("missing", "delete", None).is_err());
        cleanup(&root);
    }
    #[test]
    fn shared_folder_allows_new_and_moved_conversations_but_not_duplicate_turns() {
        let root = std::env::temp_dir().join(id());
        let rt = Runtime::open(root.clone()).unwrap();
        {
            let mut i = rt.0.lock().unwrap();
            i.db = db();
            // An unsupported provider ensures this test cannot invoke a real CLI or account.
            for account in &mut i.db.accounts {
                account.provider = "offline-concurrency-fixture".into();
            }
            i.db.projects = vec![
                project(),
                Project {
                    id: "other".into(),
                    path: "/other".into(),
                    ..project()
                },
            ];
            for (sid, status) in [("moving", "done"), ("active", "running")] {
                i.db.sessions.push(serde_json::from_value(json!({"id":sid,"project":"p","account":"a","title":"Keep","status":status,"updated":42,"provider_id":"saved","messages":[],"pending":null,"error":null})).unwrap());
            }
            i.running.insert("active".into(), mpsc::channel().0);
        }
        let new = rt
            .launch("p".into(), None, "New conversation".into(), None)
            .unwrap();
        rt.thread_action("moving", "move", Some("other")).unwrap();
        assert_eq!(
            rt.launch(
                "other".into(),
                None,
                "Continue".into(),
                Some("moving".into())
            )
            .unwrap(),
            "moving"
        );
        let error = rt
            .launch("p".into(), None, "Duplicate".into(), Some("active".into()))
            .unwrap_err();
        assert!(
            error.contains("already running in this conversation"),
            "{error}"
        );
        assert!(rt
            .snapshot()
            .sessions
            .iter()
            .find(|s| s.id == "active")
            .unwrap()
            .messages
            .is_empty());
        let deadline = std::time::Instant::now() + Duration::from_secs(5);
        loop {
            let i = rt.0.lock().unwrap();
            if !i.running.contains_key(&new) && !i.running.contains_key("moving") {
                break;
            }
            assert!(
                std::time::Instant::now() < deadline,
                "Offline launches did not finish"
            );
            drop(i);
            std::thread::sleep(Duration::from_millis(10));
        }
        let snapshot = rt.snapshot();
        let moved = snapshot.sessions.iter().find(|s| s.id == "moving").unwrap();
        assert_eq!(moved.execution_project.as_deref(), Some("p"));
        assert_eq!(moved.messages[0].text, "Continue");
        assert!(snapshot.sessions.iter().find(|s| s.id == new).is_some());
        rt.0.lock().unwrap().running.clear();
        rt.flush().unwrap();
        cleanup(&root);
    }
    #[test]
    fn delete_active_or_stale_thread_without_waiting_for_worker() {
        for status in ["starting", "running", "waiting", "failed"] {
            for connected in [true, false] {
                let root = std::env::temp_dir().join(id());
                let rt = Runtime::open(root.clone()).unwrap();
                let (tx, rx) = mpsc::channel();
                {
                    let mut i = rt.0.lock().unwrap();
                    i.db.sessions.push(serde_json::from_value(json!({"id":"thread","project":"p","account":"a","title":"Keep","status":status,"updated":42,"provider_id":"saved","messages":[],"pending":{"id":7},"error":null})).unwrap());
                    if connected {
                        i.running.insert("thread".into(), tx);
                    }
                }
                rt.thread_action("thread", "delete", None).unwrap();
                let session = &rt.snapshot().sessions[0];
                assert!(session.deleted_at.is_some());
                assert_eq!(session.status, "interrupted");
                assert!(session.pending.is_none());
                assert_eq!(session.provider_id.as_deref(), Some("saved"));
                if connected {
                    assert!(matches!(rx.try_recv(), Ok(Control::Cancel)));
                }
                assert!(Runtime::open(root.clone()).unwrap().snapshot().sessions[0]
                    .deleted_at
                    .is_some());
                cleanup(&root);
            }
        }
    }
    fn stale_running_fixture() -> (Runtime, PathBuf) {
        let root = std::env::temp_dir().join(id());
        let rt = Runtime::open(root.clone()).unwrap();
        let account = db().accounts[0].clone();
        let (tx, rx) = mpsc::channel();
        drop(rx);
        {
            let mut i = rt.0.lock().unwrap();
            i.db.sessions.push(serde_json::from_value(json!({"id":"thread","project":"p","account":account.id,"title":"Stale","status":"running","updated":42,"provider_id":null,"messages":[],"pending":null,"error":null})).unwrap());
            i.db.accounts.push(account);
            i.running.insert("thread".into(), tx);
        }
        (rt, root)
    }
    #[test]
    fn stop_on_stale_running_entry_succeeds_and_unlocks_thread() {
        let (rt, root) = stale_running_fixture();
        rt.stop("thread").unwrap();
        let i = rt.0.lock().unwrap();
        assert!(!i.running.contains_key("thread"));
        assert_eq!(i.db.sessions[0].status, "interrupted");
        drop(i);
        cleanup(&root);
    }
    #[test]
    fn steer_on_stale_running_entry_returns_friendly_error_and_unlocks_thread() {
        let (rt, root) = stale_running_fixture();
        let error = rt
            .send_steering(
                "thread",
                QueuedMessage {
                    id: "m1".into(),
                    prompt: "hello".into(),
                    options: LaunchOptions::default(),
                },
            )
            .unwrap_err();
        assert!(!error.contains("closed channel"), "{error}");
        assert!(error.contains("already ended"), "{error}");
        let i = rt.0.lock().unwrap();
        assert!(!i.running.contains_key("thread"));
        assert_eq!(i.db.sessions[0].status, "interrupted");
        drop(i);
        cleanup(&root);
    }
    #[test]
    fn panicking_worker_guard_clears_running_and_fails_thread() {
        let (rt, root) = stale_running_fixture();
        let worker = rt.clone();
        let result = std::thread::spawn(move || {
            let _guard = TurnWorkerGuard {
                rt: worker,
                sid: "thread".into(),
                armed: true,
            };
            panic!("simulated worker panic");
        })
        .join();
        assert!(result.is_err());
        let i = rt.0.lock().unwrap();
        assert!(!i.running.contains_key("thread"));
        assert_eq!(i.db.sessions[0].status, "failed");
        drop(i);
        cleanup(&root);
    }
    #[test]
    fn archive_and_purge_cancel_workers_and_persist_removal() {
        for action in ["archive", "purge"] {
            for status in ["failed", "starting", "running", "waiting"] {
                let root = std::env::temp_dir().join(id());
                let rt = Runtime::open(root.clone()).unwrap();
                let (tx, rx) = mpsc::channel();
                {
                    let mut i = rt.0.lock().unwrap();
                    i.db.sessions.push(serde_json::from_value(json!({"id":"thread","project":"p","account":"missing","title":"Remove","status":status,"updated":42,"provider_id":null,"messages":[],"pending":{"id":7},"error":null})).unwrap());
                    i.db.queues.push(ThreadQueue {
                        pause_reason: None,
                        session: "thread".into(),
                        paused: false,
                        error: None,
                        messages: vec![],
                    });
                    i.running.insert("thread".into(), tx);
                }
                rt.thread_action("thread", action, None).unwrap();
                assert!(matches!(rx.try_recv(), Ok(Control::Cancel)));
                // Late output from a cancelled worker cannot recreate a purged session.
                rt.update("thread", |s| s.error = Some("Late output".into()));
                let snapshot = Runtime::open(root.clone()).unwrap().snapshot();
                if action == "purge" {
                    assert!(snapshot.sessions.is_empty());
                    assert!(snapshot.queues.is_empty());
                } else {
                    assert!(snapshot.sessions[0].archived);
                    assert!(snapshot.sessions[0].pending.is_none());
                    assert!(snapshot.queues[0].paused);
                }
                rt.0.lock().unwrap().running.clear();
                cleanup(&root);
            }
        }
    }
    #[test]
    fn thread_actions_refuse_active_work() {
        let root = std::env::temp_dir().join(id());
        let rt = Runtime::open(root.clone()).unwrap();
        {
            let mut i = rt.0.lock().unwrap();
            i.db.sessions.push(serde_json::from_value(json!({"id":"thread","project":"p","account":"a","title":"Keep","status":"waiting","updated":42,"provider_id":"saved","messages":[],"pending":{"id":7},"error":null})).unwrap());
            i.running.insert("thread".into(), mpsc::channel().0);
        }
        for action in ["move"] {
            assert!(rt
                .thread_action("thread", action, Some("p"))
                .unwrap_err()
                .contains("Stop"));
        }
        assert!(rt.snapshot().sessions[0].pending.is_some());
        rt.0.lock().unwrap().running.clear();
        cleanup(&root);
    }
    #[test]
    fn rename_persists_only_the_title_and_rejects_invalid_requests() {
        let root = std::env::temp_dir().join(id());
        let rt = Runtime::open(root.clone()).unwrap();
        {
            let mut i = rt.0.lock().unwrap();
            i.db.sessions.push(serde_json::from_value(json!({"id":"thread","project":"missing","account":"missing","title":"Original","status":"waiting","updated":42,"provider_id":"saved","messages":[{"id":"message","role":"user","text":"Keep me","time":1}],"pending":null,"error":null})).unwrap());
            write_db(&i).unwrap();
        }
        let before = serde_json::to_value(&rt.snapshot().sessions[0]).unwrap();
        crate::host::dispatch(
            &rt,
            "rename_session",
            json!({"session":"thread","title":"  New title  "}),
        )
        .unwrap();
        let mut expected = before.clone();
        expected["title"] = json!("New title");
        expected["title_manual"] = json!(true);
        assert_eq!(
            serde_json::to_value(&rt.snapshot().sessions[0]).unwrap(),
            expected
        );
        assert!(rt.rename_session("thread", "  ").is_err());
        assert!(rt.rename_session("missing", "Title").is_err());
        let persisted: Value = crate::workspace_store::read_value(&root).unwrap();
        assert_eq!(persisted["sessions"][0], expected);
        let reopened = Runtime::open(root.clone()).unwrap();
        assert_eq!(reopened.snapshot().sessions[0].title, "New title");
        cleanup(&root);
    }

    #[test]
    fn scheduled_identity_survives_auto_titles_rename_and_restart() {
        let root = std::env::temp_dir().join(id());
        let rt = Runtime::open(root.clone()).unwrap();
        {
            let mut i = rt.0.lock().unwrap();
            i.db.sessions.push(
                serde_json::from_value(json!({
                    "id":"scheduled","project":"p","account":"removed",
                    "title":"Morning review","title_manual":true,"schedule_id":"routine",
                    "status":"done","updated":42,"provider_id":null,"messages":[],
                    "pending":null,"error":null
                }))
                .unwrap(),
            );
        }
        rt.auto_title("scheduled", "test", "Prompt summary");
        assert_eq!(rt.snapshot().sessions[0].title, "Morning review");
        rt.rename_session("scheduled", "My review").unwrap();
        let reopened = Runtime::open(root.clone()).unwrap();
        assert_eq!(reopened.snapshot().sessions[0].title, "My review");
        assert_eq!(
            reopened.snapshot().sessions[0].schedule_id.as_deref(),
            Some("routine")
        );
        cleanup(&root);
    }

    #[test]
    fn automatic_titles_preserve_manual_names_and_legacy_custom_names() {
        let root = std::env::temp_dir().join(id());
        let rt = Runtime::open(root.clone()).unwrap();
        {
            let mut i = rt.0.lock().unwrap();
            for (sid, title, flag) in [
                ("auto", "Prompt", json!(false)),
                ("legacy", "Custom", Value::Null),
                ("original", "Prompt", Value::Null),
            ] {
                i.db.sessions.push(serde_json::from_value(json!({"id":sid,"project":"p","account":"a","title":title,"title_manual":flag,"status":"running","updated":42,"provider_id":"provider","messages":[{"id":"m","role":"user","text":"Prompt","time":1}],"pending":null,"error":null})).unwrap());
            }
        }
        rt.auto_title("auto", "test", "  Better title  ");
        rt.auto_title("legacy", "test", "Replacement");
        rt.auto_title("original", "test", "Provider title");
        assert_eq!(rt.snapshot().sessions[0].title, "Better title");
        assert_eq!(rt.snapshot().sessions[1].title, "Custom");
        assert_eq!(rt.snapshot().sessions[2].title, "Provider title");
        rt.rename_session("auto", "My name").unwrap();
        rt.auto_title("auto", "test", "Late provider title");
        let reopened = Runtime::open(root.clone()).unwrap();
        assert_eq!(reopened.snapshot().sessions[0].title, "My name");
        assert_eq!(reopened.snapshot().sessions[0].title_manual, Some(true));
        rt.auto_title("auto", "test", "   ");
        assert_eq!(rt.snapshot().sessions[0].title, "My name");
        cleanup(&root);
    }

    #[test]
    fn recolor_account_validates_and_persists() {
        let root = std::env::temp_dir().join(id());
        let rt = Runtime::open(root.clone()).unwrap();
        {
            let mut i = rt.0.lock().unwrap();
            i.db = db();
            write_db(&i).unwrap();
        }
        crate::host::dispatch(
            &rt,
            "recolor_account",
            json!({"account":"a","color":"  #B59AE9 "}),
        )
        .unwrap();
        let snap = serde_json::to_value(rt.snapshot()).unwrap();
        assert_eq!(snap["accounts"][0]["color"], json!("#b59ae9"));
        for bad in ["b59ae9", "#b59ae", "#b59ae9f", "#gggggg", ""] {
            assert!(
                crate::host::dispatch(&rt, "recolor_account", json!({"account":"a","color":bad}))
                    .is_err(),
                "{bad}"
            );
        }
        assert!(crate::host::dispatch(
            &rt,
            "recolor_account",
            json!({"account":"missing","color":"#b59ae9"})
        )
        .is_err());
        assert_eq!(
            serde_json::to_value(Runtime::open(root.clone()).unwrap().snapshot()).unwrap()
                ["accounts"][0]["color"],
            json!("#b59ae9")
        );
        cleanup(&root);
    }

    #[test]
    fn connection_rename_only_changes_label_and_persists() {
        let root = std::env::temp_dir().join(id());
        let rt = Runtime::open(root.clone()).unwrap();
        {
            let mut i = rt.0.lock().unwrap();
            i.db = db();
            i.db.accounts[0].config_home = Some(root.join("external-cli"));
            i.db.accounts[0].claude_default_config = true;
            write_db(&i).unwrap();
        }
        let before = serde_json::to_value(rt.snapshot()).unwrap();
        crate::host::dispatch(
            &rt,
            "rename_account",
            json!({"account":"a","name":"  Work connection  "}),
        )
        .unwrap();
        let mut expected = before;
        expected["accounts"][0]["name"] = json!("Work connection");
        assert_eq!(serde_json::to_value(rt.snapshot()).unwrap(), expected);
        assert!(
            crate::host::dispatch(&rt, "rename_account", json!({"account":"a","name":"  "}))
                .is_err()
        );
        assert!(crate::host::dispatch(
            &rt,
            "rename_account",
            json!({"account":"missing","name":"Name"})
        )
        .is_err());
        assert_eq!(
            serde_json::to_value(Runtime::open(root.clone()).unwrap().snapshot()).unwrap(),
            expected
        );
        assert!(!root.join("external-cli").exists());
        cleanup(&root);
    }

    #[test]
    fn permission_changes_persist_without_resetting_other_controls() {
        let mut saved = LaunchOptions {
            model: Some("keep".into()),
            permission_mode: Some(PermissionMode::Bypass),
            ..Default::default()
        };
        saved.update_controls(&LaunchOptions::default());
        assert_eq!(saved.permission_mode, Some(PermissionMode::Bypass));
        saved.update_controls(&LaunchOptions {
            permission_mode: Some(PermissionMode::Ask),
            ..Default::default()
        });
        assert_eq!(saved.permission_mode, Some(PermissionMode::Ask));
        assert_eq!(saved.model.as_deref(), Some("keep"));
        let restored: LaunchOptions =
            serde_json::from_value(serde_json::to_value(saved).unwrap()).unwrap();
        assert_eq!(restored.permission_mode, Some(PermissionMode::Ask));
    }
    #[test]
    fn user_full_access_reply_lifts_restriction() {
        let mut saved = LaunchOptions {
            restricted: true,
            permission_mode: Some(PermissionMode::Ask),
            ..Default::default()
        };
        let reply = LaunchOptions {
            update_agent_controls: true,
            permission_mode: Some(PermissionMode::Bypass),
            ..Default::default()
        };
        assert!(saved.lift_restriction_for_user_full_access(&reply));
        assert!(!saved.restricted);
    }
    #[test]
    fn user_ask_reply_keeps_restriction() {
        let mut saved = LaunchOptions {
            restricted: true,
            ..Default::default()
        };
        let reply = LaunchOptions {
            update_agent_controls: true,
            permission_mode: Some(PermissionMode::Ask),
            ..Default::default()
        };
        assert!(!saved.lift_restriction_for_user_full_access(&reply));
        assert!(saved.restricted);
    }
    #[test]
    fn headless_bypass_launch_stays_restricted() {
        let headless = LaunchOptions {
            restricted: true,
            permission_mode: Some(PermissionMode::Bypass),
            origin: Some(Origin {
                kind: "automation".into(),
                thread: None,
            }),
            ..Default::default()
        };
        let mut saved = LaunchOptions {
            restricted: true,
            ..Default::default()
        };
        assert!(!saved.lift_restriction_for_user_full_access(&headless));
        let host = LaunchOptions {
            permission_mode: Some(PermissionMode::Bypass),
            host_composed: true,
            update_agent_controls: true,
            ..Default::default()
        };
        assert!(!saved.lift_restriction_for_user_full_access(&host));
        let sched = LaunchOptions {
            permission_mode: Some(PermissionMode::Bypass),
            scheduled: true,
            update_agent_controls: true,
            ..Default::default()
        };
        assert!(!saved.lift_restriction_for_user_full_access(&sched));
        assert!(saved.restricted);
    }
    #[test]
    fn scheduled_controls_apply_permissions_without_replacing_thread_settings() {
        let mut saved = LaunchOptions {
            permission_mode: Some(PermissionMode::Ask),
            model: Some("keep".into()),
            effort: Some("high".into()),
            worktree: true,
            ..Default::default()
        };
        saved.update_controls(&LaunchOptions {
            scheduled: true,
            permission_mode: Some(PermissionMode::Bypass),
            update_agent_controls: true,
            model: Some("ignore".into()),
            ..Default::default()
        });
        assert_eq!(saved.permission_mode, Some(PermissionMode::Bypass));
        assert_eq!(saved.model.as_deref(), Some("keep"));
        assert_eq!(saved.effort.as_deref(), Some("high"));
        assert!(saved.worktree);
        saved.update_controls(&LaunchOptions {
            scheduled: true,
            ..Default::default()
        });
        assert_eq!(saved.permission_mode, Some(PermissionMode::Bypass));
        saved.update_controls(&LaunchOptions {
            scheduled: true,
            permission_mode: Some(PermissionMode::Ask),
            ..Default::default()
        });
        assert_eq!(saved.permission_mode, Some(PermissionMode::Ask));
    }
    #[test]
    fn speed_is_copied_with_controls_and_maps_to_provider_flags() {
        let mut saved = LaunchOptions {
            speed: Some("fast".into()),
            ..Default::default()
        };
        saved.update_controls(&LaunchOptions {
            scheduled: true,
            ..Default::default()
        });
        assert_eq!(saved.speed.as_deref(), Some("fast"));
        saved.update_controls(&LaunchOptions {
            update_agent_controls: true,
            speed: Some("fast".into()),
            ..Default::default()
        });
        assert_eq!(saved.speed.as_deref(), Some("fast"));
        saved.update_controls(&LaunchOptions {
            update_agent_controls: true,
            ..Default::default()
        });
        assert!(saved.speed.is_none());
        let mut s: Session = serde_json::from_value(json!({"id":"t","project":"p","account":"a","title":"T","status":"starting","updated":1,"provider_id":null,"messages":[],"pending":null,"error":null,"options":{"speed":"fast"}})).unwrap();
        assert!(claude_args(&s, false)
            .windows(2)
            .any(|w| w == ["--fast-mode", "on"]));
        s.options.effort = Some("ultracode".into());
        assert!(claude_args(&s, false)
            .windows(2)
            .any(|w| w == ["--effort", "ultracode"]));
        s.options.speed = None;
        assert!(!claude_args(&s, false).iter().any(|a| a == "--fast-mode"));
        let mut v = protocol::user_message("codex", "hi", "tid");
        apply_codex_speed(&mut v, Some("fast"));
        assert_eq!(v["params"]["serviceTier"], "priority");
        let mut v = protocol::codex_start("/tmp", None, PermissionMode::default());
        apply_codex_speed(&mut v, None);
        assert!(v["params"].get("serviceTier").is_none());
    }
    #[test]
    fn unsupported_speed_is_rejected_for_other_providers_and_values() {
        let (root, rt, target, _) = commander_fixture();
        for account in &mut rt.0.lock().unwrap().db.accounts {
            account.provider = "gemini".into();
        }
        for speed in ["turbo", "fast"] {
            let options = LaunchOptions {
                speed: Some(speed.into()),
                ..Default::default()
            };
            let err = rt
                .launch_with(target.id.clone(), None, "hi".into(), None, options)
                .unwrap_err();
            assert!(err.contains("Unsupported speed"), "{speed}: {err}");
        }
        let _ = fs::remove_dir_all(root);
    }
    #[test]
    fn resumed_controls_preserve_legacy_settings_and_allow_explicit_reset() {
        let mut saved = LaunchOptions {
            model: Some("fixture".into()),
            effort: Some("high".into()),
            worktree: true,
            scheduled: true,
            ..Default::default()
        };
        saved.update_controls(&LaunchOptions::default());
        assert_eq!(saved.model.as_deref(), Some("fixture"));
        saved.update_controls(&LaunchOptions {
            update_agent_controls: true,
            model: Some("other".into()),
            effort: Some("xhigh".into()),
            ..Default::default()
        });
        assert_eq!(saved.model.as_deref(), Some("other"));
        assert_eq!(saved.effort.as_deref(), Some("xhigh"));
        saved.update_controls(&LaunchOptions {
            update_agent_controls: true,
            ..Default::default()
        });
        assert!(saved.model.is_none() && saved.effort.is_none());
        assert!(saved.worktree && saved.scheduled);
    }
    #[test]
    fn dropped_project_folders_are_persisted_with_defaults_and_deduplicated() {
        let root = std::env::temp_dir().join(id());
        let folder = root.join("My project");
        fs::create_dir_all(&folder).unwrap();
        let rt = Runtime::open(root.join("state")).unwrap();
        let imported = rt
            .import_project(folder.to_str().unwrap(), "blue".into())
            .unwrap();
        assert_eq!(imported.name, "My project");
        assert_eq!(
            imported.path,
            fs::canonicalize(&folder).unwrap().to_string_lossy()
        );
        assert_eq!(imported.policy, "inherit");
        assert!(imported.account.is_none() && imported.last.is_none());
        let mut configured = imported.clone();
        configured.name = "Custom name".into();
        configured.policy = "last".into();
        rt.project(configured).unwrap();
        let again = rt
            .import_project(folder.join(".").to_str().unwrap(), "red".into())
            .unwrap();
        assert_eq!(again.id, imported.id);
        assert_eq!(again.name, "Custom name");
        assert_eq!(again.color, "blue");
        assert_eq!(again.policy, "last");
        #[cfg(unix)]
        {
            let alias = root.join("alias");
            std::os::unix::fs::symlink(&folder, &alias).unwrap();
            assert_eq!(
                rt.import_project(alias.to_str().unwrap(), "red".into())
                    .unwrap()
                    .id,
                imported.id
            );
        }
        let file = root.join("file.txt");
        fs::write(&file, "fixture").unwrap();
        assert!(rt
            .import_project(file.to_str().unwrap(), "red".into())
            .err()
            .unwrap()
            .contains("folder"));
        assert!(rt
            .import_project(root.join("missing").to_str().unwrap(), "red".into())
            .is_err());
        assert_eq!(rt.snapshot().projects.len(), 1);
        assert!(rt.snapshot().sessions.is_empty());
        assert!(rt.snapshot().accounts.is_empty());
        drop(rt);
        assert_eq!(
            Runtime::open(root.join("state"))
                .unwrap()
                .snapshot()
                .projects[0]
                .id,
            imported.id
        );
        cleanup(&root);
    }
    fn project() -> Project {
        Project {
            id: "p".into(),
            name: "P".into(),
            path: "/tmp".into(),
            color: "blue".into(),
            policy: "fixed".into(),
            account: Some("a".into()),
            last: Some("b".into()),
            kind: None,
            manages: None,
            dashboard_hidden: false,
            dashboard_pinned: false,
            ship_prompt: None,
            dev_server: None,
            objective: None,
            manager_avatar: None,
            move_warnings: Vec::new(),
            move_from: None,
            model: None,
            email_accounts: Vec::new(),
        }
    }

    #[test]
    fn commander_compaction_env_is_commander_claude_only() {
        let (set, remove) = commander_compaction_env(true, true);
        assert_eq!(
            set,
            vec![("CLAUDE_CODE_AUTO_COMPACT_WINDOW", "200000".to_string())]
        );
        assert_eq!(remove, vec!["DISABLE_AUTO_COMPACT", "DISABLE_COMPACT"]);
        // Managers and normal threads are not commander; non-Claude providers are out of scope.
        let mut manager = project();
        manager.kind = Some("manager".into());
        assert!(manager.is_chief() && !manager.is_commander());
        assert!(!project().is_commander());
        for (stream, commander) in [(true, manager.is_commander()), (true, project().is_commander()), (false, true)] {
            assert_eq!(commander_compaction_env(stream, commander), (vec![], vec![]));
        }
    }

    #[test]
    fn commander_launch_command_gets_compaction_env_and_others_do_not() {
        let envs = |cmd: &Command| -> Vec<(String, Option<String>)> {
            cmd.get_envs()
                .map(|(k, v)| {
                    (
                        k.to_string_lossy().into_owned(),
                        v.map(|v| v.to_string_lossy().into_owned()),
                    )
                })
                .collect()
        };
        let mut chief = Command::new("claude");
        chief.env("DISABLE_AUTO_COMPACT", "1");
        assert!(apply_commander_compaction(&mut chief, true, true));
        let e = envs(&chief);
        assert!(e.contains(&("CLAUDE_CODE_AUTO_COMPACT_WINDOW".into(), Some("200000".into()))));
        assert!(e.contains(&("DISABLE_AUTO_COMPACT".into(), None)));
        assert!(e.contains(&("DISABLE_COMPACT".into(), None)));
        let mut normal = Command::new("claude");
        assert!(!apply_commander_compaction(&mut normal, true, false));
        assert!(envs(&normal).is_empty());
    }
    #[test]
    fn commander_turns_do_not_move_the_global_last_used_agent() {
        let root = std::env::temp_dir().join(id());
        let rt = Runtime::open(root.clone()).unwrap();
        {
            let mut i = rt.0.lock().unwrap();
            i.db = db();
            i.db.preferences.last = Some("a".into());
            let mut chief = project();
            chief.id = "chief".into();
            chief.kind = Some(crate::commander::KIND.into());
            let mut ordinary = project();
            ordinary.id = "ord".into();
            i.db.projects = vec![chief, ordinary];
            for (sid, pid) in [("tc", "chief"), ("to", "ord")] {
                i.db.sessions.push(serde_json::from_value(json!({"id":sid,"project":pid,"account":"b","title":"T","status":"idle","updated":0,"messages":[],"pending":null,"error":null,"options":{}})).unwrap());
            }
        }
        rt.mark_started("tc");
        let snap = rt.snapshot();
        assert_eq!(snap.preferences.last.as_deref(), Some("a"));
        assert_eq!(
            snap.projects
                .iter()
                .find(|p| p.id == "chief")
                .unwrap()
                .last
                .as_deref(),
            Some("b")
        );
        rt.mark_started("to");
        assert_eq!(rt.snapshot().preferences.last.as_deref(), Some("b"));
        cleanup(&root);
    }
    #[test]
    fn new_thread_policies_preserve_explicit_choices_and_project_fallbacks() {
        let mut d = db();
        let mut p = project();
        // last_selected wins under the LastSelected policy and when no policy is stored.
        d.preferences.new_thread_policy = Some(NewThreadPolicy::LastSelected);
        d.preferences.last_selected = Some("b".into());
        assert_eq!(resolve(&d, &p, None).unwrap(), "b");
        assert_eq!(resolve(&d, &p, Some("a".into())).unwrap(), "a");
        d.preferences.new_thread_policy = None;
        assert_eq!(resolve(&d, &p, None).unwrap(), "b");
        // Under the Project policy a fixed project wins over last_selected.
        d.preferences.last_selected = Some("b".into());
        d.preferences.new_thread_policy = Some(NewThreadPolicy::Project);
        assert_eq!(resolve(&d, &p, None).unwrap(), "a");
        // Nothing selected: project rules decide.
        d.preferences.new_thread_policy = Some(NewThreadPolicy::LastSelected);
        d.preferences.last_selected = None;
        assert_eq!(resolve(&d, &p, None).unwrap(), "a");
        p.policy = "last".into();
        assert_eq!(resolve(&d, &p, None).unwrap(), "b");
        p.last = None;
        assert_eq!(resolve(&d, &p, None).unwrap(), "b"); // global: preferences.last
        d.preferences.last = None;
        assert_eq!(resolve(&d, &p, None).unwrap(), "a"); // global: first account
        p.policy = "other".into();
        assert_eq!(resolve(&d, &p, None).unwrap(), "a");
        // A dangling last_selected is ignored rather than trusted.
        d.preferences.last_selected = Some("missing".into());
        assert_eq!(resolve(&d, &p, None).unwrap(), "a");
        // A fixed project pointing at a removed account fails loudly.
        p.policy = "fixed".into();
        p.account = Some("missing".into());
        assert!(resolve(&d, &p, None).is_err());
        // No accounts at all: the error is returned.
        d.accounts.clear();
        p.policy = "other".into();
        let err = resolve(&d, &p, None).unwrap_err().to_string();
        assert_eq!(err, "Choose an agent account in New thread or Settings.");
    }
    #[test]
    fn legacy_preference_json_still_loads() {
        let p: Preferences =
            serde_json::from_value(json!({"new_thread_policy":"default"})).unwrap();
        assert!(p.new_thread_policy == Some(NewThreadPolicy::LastSelected));
        let p: Preferences =
            serde_json::from_value(json!({"prefer_last":true,"fallback":"x","last":"y"})).unwrap();
        assert_eq!(p.last.as_deref(), Some("y"));
    }
    #[test]
    fn preference_patches_merge_and_survive_restart() {
        let root = std::env::temp_dir().join(id());
        let rt = Runtime::open(root.clone()).unwrap();
        rt.0.lock().unwrap().db = db();
        rt.preferences_patch(json!({"new_thread_policy":"last_selected"}))
            .unwrap();
        rt.preferences_patch(json!({"last_selected":"a"})).unwrap();
        rt.preferences_patch(json!({"use_worktree":true})).unwrap();
        assert!(rt
            .preferences_patch(json!({"last_selected":"missing"}))
            .is_err());
        drop(rt);
        let d = Runtime::open(root.clone()).unwrap().snapshot();
        assert!(d.preferences.new_thread_policy == Some(NewThreadPolicy::LastSelected));
        assert_eq!(d.preferences.last_selected.as_deref(), Some("a"));
        assert!(d.preferences.use_worktree);
        let log = fs::read_to_string(root.join("logs/preferences.log")).unwrap();
        assert!(log.contains("preferences.save mode=patch") && log.contains("preferences.load"));
        cleanup(&root);
    }
    #[test]
    fn selected_connection_and_policy_survive_restart_without_launching() {
        let root = std::env::temp_dir().join(id());
        let rt = Runtime::open(root.clone()).unwrap();
        rt.0.lock().unwrap().db = db();
        let mut preferences = rt.snapshot().preferences;
        preferences.new_thread_policy = Some(NewThreadPolicy::LastSelected);
        preferences.last_selected = Some("a".into());
        rt.preferences(preferences).unwrap();
        drop(rt);
        let reopened = Runtime::open(root.clone()).unwrap();
        let d = reopened.snapshot();
        assert_eq!(d.preferences.last_selected.as_deref(), Some("a"));
        assert_eq!(resolve(&d, &project(), None).unwrap(), "a");
        assert!(d.sessions.is_empty());
        drop(reopened);
        cleanup(&root);
    }
    #[test]
    fn queue_completion_handoff_and_restart_preserve_user_intent() {
        for (status, paused, error) in [
            ("done", false, None),
            ("done", true, None),
            ("done", false, Some("Previous dispatch failed")),
            ("failed", false, None),
            ("interrupted", false, None),
            ("running", false, None),
            ("waiting", false, None),
        ] {
            let root = std::env::temp_dir().join(id());
            let rt = Runtime::open(root.clone()).unwrap();
            {
                let mut i = rt.0.lock().unwrap();
                i.db.sessions.push(serde_json::from_value(json!({"id":"thread","project":"missing","account":"missing","title":"Offline","status":status,"updated":0,"messages":[]})).unwrap());
                i.db.queues.push(ThreadQueue {
                    pause_reason: None,
                    session: "thread".into(),
                    paused,
                    error: error.map(str::to_owned),
                    messages: vec![QueuedMessage {
                        id: "next".into(),
                        prompt: "Next".into(),
                        options: LaunchOptions::default(),
                    }],
                });
                let (tx, _rx) = mpsc::channel();
                i.running.insert("thread".into(), tx);
                write_db(&i).unwrap();
            }
            let reopened = Runtime::open(root.clone()).unwrap();
            let eligible = status == "done" && !paused && error.is_none();
            // A turn cut off by this restart (running/waiting) is host-caused: the queue stays enabled.
            let restart_eligible = eligible
                || (["running", "waiting"].contains(&status) && !paused && error.is_none());
            assert_eq!(
                !reopened.snapshot().queues[0].paused,
                restart_eligible,
                "restart: {status}/{paused}/{error:?}"
            );
            // Reproduce completion handoff without a timer, UI, account or provider process.
            if error.is_none() {
                rt.finish_turn("thread");
                assert!(rt.0.lock().unwrap().running.is_empty());
                let q = rt.snapshot().queues[0].clone();
                assert_eq!(
                    q.error.as_deref(),
                    if eligible {
                        Some("Project not found")
                    } else {
                        None
                    },
                    "handoff: {status}/{paused}"
                );
                assert_eq!(q.messages[0].id, "next");
            }
            cleanup(&root);
        }
    }

    #[test]
    fn empty_queue_does_not_gain_an_automatic_pause() {
        for status in ["failed", "interrupted", "running"] {
            let root = std::env::temp_dir().join(id());
            let rt = Runtime::open(root.clone()).unwrap();
            {
                let mut i = rt.0.lock().unwrap();
                i.db.sessions.push(serde_json::from_value(json!({"id":"thread","project":"missing","account":"missing","title":"Offline","status":status,"updated":0,"messages":[]})).unwrap());
                i.db.queues.push(ThreadQueue {
                    pause_reason: None,
                    session: "thread".into(),
                    paused: false,
                    error: None,
                    messages: vec![],
                });
                write_db(&i).unwrap();
            }
            rt.finish_turn("thread");
            assert!(
                !rt.snapshot().queues[0].paused,
                "empty completion: {status}"
            );
            let reopened = Runtime::open(root.clone()).unwrap();
            assert!(
                !reopened.snapshot().queues[0].paused,
                "empty restart: {status}"
            );
            // A subsequent accepted FIFO entry must still reach dispatch without Resume.
            {
                let mut i = reopened.0.lock().unwrap();
                i.db.sessions[0].status = "done".into();
                i.db.queues[0].messages.push(QueuedMessage {
                    id: "phone:next".into(),
                    prompt: "Next".into(),
                    options: LaunchOptions::default(),
                });
            }
            reopened.queue_tick();
            assert_eq!(
                reopened.snapshot().queues[0].error.as_deref(),
                Some("Project not found")
            );
            drop(reopened);
            drop(rt);
            cleanup(&root);
        }
    }

    fn queue_fixture(status: &str, setup: impl FnOnce(&Runtime)) -> (std::path::PathBuf, Runtime) {
        let root = std::env::temp_dir().join(id());
        let rt = Runtime::open(root.clone()).unwrap();
        {
            let mut i = rt.0.lock().unwrap();
            i.db.sessions.push(serde_json::from_value(json!({"id":"thread","project":"missing","account":"missing","title":"Offline","status":status,"updated":0,"messages":[]})).unwrap());
            i.db.queues.push(ThreadQueue {
                session: "thread".into(),
                paused: false,
                pause_reason: None,
                error: None,
                messages: vec![QueuedMessage {
                    id: "next".into(),
                    prompt: "Next".into(),
                    options: LaunchOptions::default(),
                }],
            });
            write_db(&i).unwrap();
        }
        setup(&rt);
        (root, rt)
    }

    #[test]
    fn host_upgrade_pause_clears_on_restart_and_dispatches() {
        let (root, rt) = queue_fixture("done", |_| {});
        rt.force_upgrade().unwrap();
        let q = rt.snapshot().queues[0].clone();
        assert!(q.paused);
        assert_eq!(q.pause_reason.as_deref(), Some("host_restart"));
        let reopened = Runtime::open(root.clone()).unwrap();
        let q = reopened.snapshot().queues[0].clone();
        assert!(
            !q.paused && q.pause_reason.is_none(),
            "host_restart pause must not stick"
        );
        reopened.queue_tick();
        // No account or provider: reaching Project not found proves dispatch was attempted without user action.
        assert_eq!(
            reopened.snapshot().queues[0].error.as_deref(),
            Some("Project not found")
        );
        cleanup(&root);
    }

    #[test]
    fn user_stop_pause_survives_restart() {
        let (root, rt) = queue_fixture("done", |_| {});
        let _ = rt.stop("thread"); // "No active turn" is fine: the pause is recorded first
        assert_eq!(
            rt.snapshot().queues[0].pause_reason.as_deref(),
            Some("user_stop")
        );
        rt.stop_all();
        assert_eq!(
            rt.snapshot().queues[0].pause_reason.as_deref(),
            Some("user_stop"),
            "quit must not downgrade a user stop"
        );
        let reopened = Runtime::open(root.clone()).unwrap();
        assert!(reopened.snapshot().queues[0].paused);
        reopened.queue_tick();
        assert!(reopened.snapshot().queues[0].error.is_none());
        cleanup(&root);
    }

    #[test]
    fn legacy_queue_json_without_pause_reason_loads() {
        let q: ThreadQueue =
            serde_json::from_value(json!({"session":"t","paused":true,"error":null,"messages":[]}))
                .unwrap();
        assert!(q.paused && q.pause_reason.is_none());
    }

    #[test]
    fn host_interrupted_turn_does_not_pause_queue_but_failed_turn_does() {
        let (root, rt) = queue_fixture("interrupted", |_| {});
        {
            let mut i = rt.0.lock().unwrap();
            use crate::execution::{Attempt, State};
            let a = Attempt {
                id: "r".into(),
                request_id: Some("r".into()),
                provider: "fixture".into(),
                account: "a".into(),
                owner_host: "h".into(),
                provider_session: None,
                working_directory: "/w".into(),
                accepted_at: 1,
                dispatched_at: None,
                finished_at: None,
                state: State::Accepted,
                stop_cause: Some("host_upgrade".into()),
                effects_uncertain: false,
            };
            i.db.sessions[0].executions.push(a);
        }
        rt.finish_turn("thread");
        assert_eq!(
            rt.snapshot().queues[0].pause_reason.as_deref(),
            Some("host_restart")
        );
        cleanup(&root);
        let (root, rt) = queue_fixture("failed", |_| {});
        rt.finish_turn("thread");
        assert_eq!(
            rt.snapshot().queues[0].pause_reason.as_deref(),
            Some("turn_failed")
        );
        let reopened = Runtime::open(root.clone()).unwrap();
        assert!(reopened.snapshot().queues[0].paused);
        cleanup(&root);
    }

    #[test]
    fn completed_queue_survives_idle_host_upgrade() {
        let root = std::env::temp_dir().join(id());
        let rt = Runtime::open(root.clone()).unwrap();
        {
            let mut i = rt.0.lock().unwrap();
            i.db.sessions.push(serde_json::from_value(json!({"id":"thread","project":"missing","account":"missing","title":"Offline","status":"done","updated":0,"messages":[]})).unwrap());
            i.db.queues.push(ThreadQueue {
                pause_reason: None,
                session: "thread".into(),
                paused: false,
                error: None,
                messages: vec![QueuedMessage {
                    id: "next".into(),
                    prompt: "Next".into(),
                    options: LaunchOptions::default(),
                }],
            });
            write_db(&i).unwrap();
        }
        // No account or provider: reaching Project not found proves automatic dispatch was attempted.
        let reopened = Runtime::open(root.clone()).unwrap();
        assert!(
            !reopened.snapshot().queues[0].paused,
            "completed FIFO must stay enabled across host restart"
        );
        reopened.queue_tick();
        assert_eq!(
            reopened.snapshot().queues[0].error.as_deref(),
            Some("Project not found")
        );
        cleanup(&root);
    }

    #[test]
    fn queue_controls_persist_and_restart_requires_resume() {
        let root = std::env::temp_dir().join(id());
        let rt = Runtime::open(root.clone()).unwrap();
        {
            let mut i = rt.0.lock().unwrap();
            i.db.queues.push(ThreadQueue {
                pause_reason: None,
                session: "thread".into(),
                paused: false,
                error: None,
                messages: ["first", "second"]
                    .iter()
                    .map(|key| QueuedMessage {
                        id: key.to_string(),
                        prompt: key.to_string(),
                        options: LaunchOptions::default(),
                    })
                    .collect(),
            });
            write_db(&i).unwrap();
        }
        rt.queue_action("thread", "pause", None).unwrap();
        assert!(rt.snapshot().queues[0].paused);
        rt.queue_action("thread", "delete", Some("first")).unwrap();
        assert_eq!(rt.snapshot().queues[0].messages[0].id, "second");
        rt.queue_action("thread", "resume", None).unwrap();
        let reopened = Runtime::open(root.clone()).unwrap();
        assert!(reopened.snapshot().queues[0].paused);
        assert_eq!(reopened.snapshot().queues[0].messages.len(), 1);
        reopened.queue_action("thread", "clear", None).unwrap();
        assert!(reopened.snapshot().queues[0].messages.is_empty());
        assert!(reopened
            .queue_message("missing", "Hello".into(), LaunchOptions::default())
            .is_err());
        cleanup(&root);
    }
    #[test]
    fn move_queued_message_reorders_by_id() {
        let root = std::env::temp_dir().join(id());
        let rt = Runtime::open(root.clone()).unwrap();
        let order = |rt: &Runtime| {
            rt.snapshot().queues[0]
                .messages
                .iter()
                .map(|m| m.id.clone())
                .collect::<Vec<_>>()
        };
        {
            let msgs: Vec<Value> = ["a", "b", "c", "d"]
                .iter()
                .map(|k| json!({"id":k,"prompt":k,"options":{}}))
                .collect();
            let mut i = rt.0.lock().unwrap();
            i.db.queues.push(
                serde_json::from_value(
                    json!({"session":"thread","paused":true,"error":null,"messages":msgs}),
                )
                .unwrap(),
            );
        }
        let ids = |v: &[&str]| v.iter().map(|s| s.to_string()).collect::<Vec<_>>();
        rt.move_queued_message("thread", "d", Some("a")).unwrap();
        assert_eq!(order(&rt), ids(&["d", "a", "b", "c"]));
        rt.move_queued_message("thread", "a", Some("c")).unwrap();
        assert_eq!(order(&rt), ids(&["d", "b", "a", "c"]));
        rt.move_queued_message("thread", "d", None).unwrap();
        assert_eq!(order(&rt), ids(&["b", "a", "c", "d"]));
        rt.move_queued_message("thread", "b", Some("")).unwrap();
        assert_eq!(order(&rt), ids(&["a", "c", "d", "b"]));
        rt.move_queued_message("thread", "c", Some("c")).unwrap();
        assert_eq!(order(&rt), ids(&["a", "c", "d", "b"]));
        assert!(rt
            .move_queued_message("thread", "ghost", None)
            .unwrap_err()
            .contains("already sent or removed"));
        assert!(rt
            .move_queued_message("thread", "a", Some("ghost"))
            .unwrap_err()
            .contains("before was already sent or removed"));
        assert_eq!(order(&rt), ids(&["a", "c", "d", "b"]));
        cleanup(&root);
    }
    #[test]
    fn slash_commands_are_queued_and_edited_instead_of_rejected() {
        let root = std::env::temp_dir().join(id());
        let rt = Runtime::open(root.clone()).unwrap();
        {
            let mut i = rt.0.lock().unwrap();
            i.db.accounts.push(
                serde_json::from_value(
                    json!({"id":"acct","name":"A","provider":"claude","color":"#fff"}),
                )
                .unwrap(),
            );
            i.db.sessions.push(serde_json::from_value(json!({"id":"thread","project":"p","account":"acct","title":"T","status":"done","updated":0,"provider_id":null,"messages":[],"pending":null,"error":null})).unwrap());
        }
        rt.queue_message(
            "thread",
            "/compact keep the tests".into(),
            LaunchOptions::default(),
        )
        .unwrap();
        let key = rt.snapshot().queues[0].messages[0].id.clone();
        assert_eq!(
            rt.snapshot().queues[0].messages[0].prompt,
            "/compact keep the tests"
        );
        rt.edit_queued_message("thread", &key, "/review 12".into())
            .unwrap();
        assert_eq!(rt.snapshot().queues[0].messages[0].prompt, "/review 12");
        assert!(rt
            .queue_message("thread", "   ".into(), LaunchOptions::default())
            .is_err());
        cleanup(&root);
    }
    #[test]
    fn host_queue_dispatches_without_waiting_for_scheduler_and_preserves_pauses() {
        let root = std::env::temp_dir().join(id());
        let rt = Runtime::open(root.clone()).unwrap();
        {
            let mut i = rt.0.lock().unwrap();
            // Offline fixture: absent project guarantees no provider can execute.
            i.db.accounts.push(
                serde_json::from_value(
                    json!({"id":"fixture","name":"Offline","provider":"claude","color":"#fff"}),
                )
                .unwrap(),
            );
            i.db.sessions.push(serde_json::from_value(json!({"id":"thread","project":"missing","account":"fixture","title":"Offline","status":"done","updated":0,"provider_id":null,"messages":[],"pending":null,"error":null})).unwrap());
        }
        crate::host::dispatch(
            &rt,
            "queue_message",
            json!({"session":"thread","prompt":"First","options":{"request_id":"first"}}),
        )
        .unwrap();
        let q = rt.snapshot().queues[0].clone();
        assert_eq!(q.error.as_deref(), Some("Project not found"));
        assert!(q.paused);
        crate::host::dispatch(
            &rt,
            "queue_message",
            json!({"session":"thread","prompt":"Second","options":{"request_id":"second"}}),
        )
        .unwrap();
        crate::host::dispatch(
            &rt,
            "queue_message",
            json!({"session":"thread","prompt":"Second","options":{"request_id":"second"}}),
        )
        .unwrap();
        let q = rt.snapshot().queues[0].clone();
        assert!(q.paused);
        assert_eq!(
            q.messages.iter().map(|m| m.id.as_str()).collect::<Vec<_>>(),
            vec!["first", "second"]
        );
        // Clearing the old paused queue must not trap the next idle user reply.
        rt.queue_action("thread", "clear", None).unwrap();
        rt.queue_message("thread", "Fresh reply".into(), LaunchOptions::default())
            .unwrap();
        assert!(!rt.snapshot().queues[0].paused);
        assert!(rt.snapshot().queues[0].error.is_none());
        rt.queue_action("thread", "pause", None).unwrap();
        crate::host::dispatch(
            &rt,
            "queue_action",
            json!({"session":"thread","action":"resume"}),
        )
        .unwrap();
        // Immediate dispatch reaches validation without any provider being run.
        assert_eq!(
            rt.snapshot().queues[0].error.as_deref(),
            Some("Project not found")
        );
        cleanup(&root);
    }

    #[test]
    fn completion_cards_never_launch_or_block_queued_user_messages() {
        let root = std::env::temp_dir().join(id());
        let rt = Runtime::open(root.clone()).unwrap();
        {
            let mut i = rt.0.lock().unwrap();
            i.db.sessions.push(serde_json::from_value(json!({"id":"thread","project":"missing","account":"missing","title":"Offline fixture","status":"done","updated":0,"provider_id":null,"messages":[],"pending":null,"error":null})).unwrap());
            i.db.queues.push(ThreadQueue {
                pause_reason: None,
                session: "thread".into(),
                paused: false,
                error: None,
                messages: vec![QueuedMessage {
                    id: "commander-completions-fixture-1".into(),
                    prompt: "Completion".into(),
                    options: LaunchOptions::default(),
                }],
            });
        }
        rt.queue_tick();
        let q = rt.snapshot().queues[0].clone();
        assert!(!q.paused);
        assert!(
            q.error.is_none(),
            "passive cards must never reach launch validation"
        );
        assert_eq!(q.messages.len(), 0);
        {
            let mut i = rt.0.lock().unwrap();
            i.db.queues[0].messages.push(QueuedMessage {
                id: "user-message".into(),
                prompt: "Hello".into(),
                options: LaunchOptions::default(),
            });
        }
        rt.queue_tick();
        let q = rt.snapshot().queues[0].clone();
        assert_eq!(
            q.error.as_deref(),
            Some("Project not found"),
            "the user message behind the card reaches launch validation"
        );
        assert_eq!(q.messages.len(), 1);
        rt.flush().unwrap();
        cleanup(&root);
    }

    #[test]
    fn queue_failure_retains_message_and_pauses_without_provider_execution() {
        let root = std::env::temp_dir().join(id());
        let rt = Runtime::open(root.clone()).unwrap();
        {
            let mut i = rt.0.lock().unwrap();
            i.db.sessions.push(serde_json::from_value(json!({"id":"thread","project":"missing","account":"missing","title":"Offline fixture","status":"done","updated":0,"provider_id":null,"messages":[],"pending":null,"error":null})).unwrap());
            i.db.queues.push(ThreadQueue {
                pause_reason: None,
                session: "thread".into(),
                paused: false,
                error: None,
                messages: vec![QueuedMessage {
                    id: "first".into(),
                    prompt: "Hello".into(),
                    options: LaunchOptions::default(),
                }],
            });
        }
        rt.queue_tick();
        let q = rt.snapshot().queues[0].clone();
        assert!(q.paused);
        assert_eq!(q.messages.len(), 1);
        assert_eq!(q.error.as_deref(), Some("Project not found"));
        rt.queue_tick();
        assert_eq!(rt.snapshot().queues[0].messages.len(), 1);
        cleanup(&root);
    }
    fn db() -> Database {
        Database {
            accounts: ["a", "b"]
                .iter()
                .map(|n| Account {
                    id: n.to_string(),
                    name: n.to_string(),
                    provider: "codex".into(),
                    color: "blue".into(),
                    config_home: None,
                    claude_default_config: false,
                })
                .collect(),
            preferences: Preferences {
                model_configuration: Default::default(),
                task_routing: Default::default(),
                workspaces: Vec::new(),
                new_thread_policy: None,
                last_selected: None,
                use_worktree: false,
                last: Some("b".into()),
            },
            ..Default::default()
        }
    }
    #[test]
    fn legacy_schedule_without_stored_mode_runs_in_full_access_only_where_supported() {
        let none = LaunchOptions::default();
        assert_eq!(
            schedule_fire_mode(&none, true, false, "claude"),
            Some((PermissionMode::Bypass, "legacy_default"))
        );
        assert_eq!(
            schedule_fire_mode(&none, true, false, "codex"),
            Some((PermissionMode::Bypass, "legacy_default"))
        );
        assert_eq!(
            schedule_fire_mode(&none, true, false, "gemini"),
            Some((PermissionMode::Ask, "provider_unsupported"))
        );
        let ask = LaunchOptions {
            permission_mode: Some(PermissionMode::Ask),
            ..Default::default()
        };
        assert_eq!(schedule_fire_mode(&ask, true, false, "claude"), None);
        assert_eq!(
            schedule_fire_mode(
                &LaunchOptions {
                    restricted: true,
                    ..Default::default()
                },
                true,
                false,
                "claude"
            ),
            None
        );
        assert_eq!(
            schedule_fire_mode(
                &LaunchOptions {
                    schedule_permission_only: true,
                    ..Default::default()
                },
                true,
                false,
                "claude"
            ),
            None
        );
        assert_eq!(schedule_fire_mode(&none, true, true, "claude"), None);
        assert_eq!(schedule_fire_mode(&none, false, false, "claude"), None);
    }
    #[test]
    fn workspaces_persist_without_changing_other_preferences() {
        let root = std::env::temp_dir().join(id());
        let rt = Runtime::open(root.clone()).unwrap();
        rt.preferences_patch(json!({"use_worktree": true})).unwrap();
        let workspaces = json!([{"id":"personal", "name":"Personal", "color":"#b59ae9", "projects":["p"], "email_accounts":[]}]);
        rt.preferences_patch(json!({"workspaces": workspaces}))
            .unwrap();
        drop(rt);
        let rt = Runtime::open(root.clone()).unwrap();
        assert!(rt.snapshot().preferences.use_worktree);
        assert_eq!(
            serde_json::to_value(rt.snapshot().preferences.workspaces).unwrap(),
            workspaces
        );
        rt.preferences_patch(json!({"workspaces":[]})).unwrap();
        assert!(rt.snapshot().preferences.use_worktree);
        assert!(rt.snapshot().preferences.workspaces.is_empty());
        let _ = fs::remove_dir_all(root);
    }
    #[test]
    fn removing_connection_preserves_history_credentials_and_pinned_routes() {
        let root = std::env::temp_dir().join(id());
        let rt = Runtime::open(root.clone()).unwrap();
        let credentials = root.join("accounts/a/retained-test-file");
        private_dir(credentials.parent().unwrap()).unwrap();
        fs::write(&credentials, "fixture, no credentials").unwrap();
        {
            let mut i = rt.0.lock().unwrap();
            i.db = db();
            i.db.preferences.last = Some("a".into());
            let mut p = project();
            p.last = Some("a".into());
            i.db.projects.push(p);
            i.db.sessions.push(serde_json::from_value(json!({"id":"history","project":"p","account":"a","title":"Kept","status":"done","updated":0,"provider_id":"saved","messages":[],"pending":null,"error":null})).unwrap());
            i.db.schedules.push(serde_json::from_value(json!({"id":"schedule","name":"Kept","project":"p","account":"a","routing":"fixed","cron":"0 9 * * *","timezone":"UTC","prompt":"Check","enabled":true,"next_due":0,"runs":[]})).unwrap());
        }
        crate::host::dispatch(&rt, "remove_account", json!({"account":"a"})).unwrap();
        let saved = rt.snapshot();
        assert_eq!(saved.accounts.len(), 1);
        assert_eq!(saved.accounts[0].id, "b");
        assert!(saved.preferences.last.is_none());
        assert!(saved.projects[0].last.is_none());
        assert_eq!(saved.sessions[0].provider_id.as_deref(), Some("saved"));
        assert_eq!(saved.schedules[0].account, "a");
        assert!(resolve(&saved, &saved.projects[0], None).is_err());
        assert!(rt
            .launch_with(
                "p".into(),
                None,
                "No switch".into(),
                Some("history".into()),
                LaunchOptions::default()
            )
            .is_err());
        assert!(credentials.exists());
        assert_eq!(
            Runtime::open(root.clone())
                .unwrap()
                .snapshot()
                .accounts
                .len(),
            1
        );
        assert!(rt.remove_account("a").is_err());
        cleanup(&root);
    }
    #[test]
    fn removing_connection_refuses_active_work() {
        let root = std::env::temp_dir().join(id());
        let rt = Runtime::open(root.clone()).unwrap();
        {
            let mut i = rt.0.lock().unwrap();
            i.db = db();
            i.db.sessions.push(serde_json::from_value(json!({"id":"active","project":"p","account":"a","title":"Active","status":"waiting","updated":0,"provider_id":null,"messages":[],"pending":null,"error":null})).unwrap());
            i.running.insert("active".into(), mpsc::channel().0);
        }
        assert!(rt.remove_account("a").unwrap_err().contains("active turns"));
        assert_eq!(rt.snapshot().accounts.len(), 2);
        rt.0.lock().unwrap().running.clear();
        cleanup(&root);
    }
    #[test]
    fn thread_with_removed_connection_continues_only_by_choosing_another() {
        let root = std::env::temp_dir().join(id());
        let rt = Runtime::open(root.clone()).unwrap();
        {
            let mut i = rt.0.lock().unwrap();
            i.db = db();
            i.db.projects.push(project());
            // Never established a provider session and has no handoff history: the removed-connection worst case.
            i.db.sessions.push(serde_json::from_value(json!({"id":"orphan","project":"p","account":"removed","title":"Orphan","status":"done","updated":0,"provider_id":null,"messages":[{"id":"u0","role":"user","text":"Earlier question"}],"pending":null,"error":null})).unwrap());
        }
        test_agent::set(&root, &["-c", "pass"]);
        let launch = |agent: Option<&str>| {
            rt.launch_with(
                "p".into(),
                None,
                "Carry on".into(),
                Some("orphan".into()),
                LaunchOptions {
                    agent: agent.map(Into::into),
                    ..Default::default()
                },
            )
        };
        // No replacement, or an unknown one: fails loudly and never falls back to another account.
        assert!(launch(None).is_err());
        assert!(launch(Some("ghost"))
            .unwrap_err()
            .contains("Selected agent is unavailable"));
        let untouched = rt
            .snapshot()
            .sessions
            .into_iter()
            .find(|s| s.id == "orphan")
            .unwrap();
        assert_eq!(untouched.account, "removed");
        assert!(untouched.agent_history.is_empty());
        assert!(test_agent::launches(&root).is_empty());
        // A valid replacement re-pins the thread and replays the transcript into the prompt.
        launch(Some("b")).unwrap();
        let pinned = rt
            .snapshot()
            .sessions
            .into_iter()
            .find(|s| s.id == "orphan")
            .unwrap();
        assert_eq!(pinned.account, "b");
        assert_eq!(pinned.agent_history, vec![("removed".to_string(), None)]);
        for _ in 0..300 {
            if !test_agent::launches(&root).is_empty() {
                break;
            }
            std::thread::sleep(Duration::from_millis(20));
        }
        let launches = test_agent::launches(&root);
        assert_eq!(launches.len(), 1);
        assert!(
            launches[0].1.contains("Earlier question") && launches[0].1.ends_with("Carry on"),
            "{}",
            launches[0].1
        );
        for _ in 0..300 {
            if rt.0.lock().unwrap().running.is_empty() {
                break;
            }
            std::thread::sleep(Duration::from_millis(20));
        }
        cleanup(&root);
    }
    #[test]
    fn resuming_a_queue_paused_on_a_removed_connection_uses_the_picked_one() {
        let root = std::env::temp_dir().join(id());
        let rt = Runtime::open(root.clone()).unwrap();
        {
            let mut i = rt.0.lock().unwrap();
            i.db = db();
            i.db.projects.push(project());
            i.db.sessions.push(serde_json::from_value(json!({"id":"orphan","project":"p","account":"removed","title":"Orphan","status":"done","updated":0,"provider_id":"prov","messages":[{"id":"u0","role":"user","text":"Earlier question"}],"pending":null,"error":null})).unwrap());
            i.db.queues.push(ThreadQueue {
                session: "orphan".into(),
                paused: true,
                pause_reason: Some("launch_error".into()),
                error: Some("Account not found".into()),
                messages: vec![QueuedMessage {
                    id: "q1".into(),
                    prompt: "Queued".into(),
                    options: LaunchOptions::default(),
                }],
            });
        }
        test_agent::set(&root, &["-c", "pass"]);
        // Nothing picked: still fails loudly with the stale account.
        rt.queue_action("orphan", "resume", None).unwrap();
        rt.queue_tick();
        let q = rt
            .snapshot()
            .queues
            .into_iter()
            .find(|q| q.session == "orphan")
            .unwrap();
        assert!(
            q.paused && q.error.as_deref() == Some("Account not found"),
            "{:?}",
            q.error
        );
        assert!(test_agent::launches(&root).is_empty());
        // An unknown pick is refused and changes nothing.
        assert!(rt
            .queue_action("orphan", "resume", Some("ghost"))
            .unwrap_err()
            .contains("Selected agent is unavailable"));
        assert!(rt.snapshot().queues[0].messages[0].options.agent.is_none());
        // A valid pick re-targets the queue and the message is dispatched on it.
        rt.queue_action("orphan", "resume", Some("b")).unwrap();
        assert_eq!(
            rt.snapshot().queues[0].messages[0].options.agent.as_deref(),
            Some("b")
        );
        rt.queue_tick();
        for _ in 0..300 {
            if !test_agent::launches(&root).is_empty() {
                break;
            }
            std::thread::sleep(Duration::from_millis(20));
        }
        assert_eq!(test_agent::launches(&root).len(), 1);
        let pinned = rt
            .snapshot()
            .sessions
            .into_iter()
            .find(|s| s.id == "orphan")
            .unwrap();
        assert_eq!(pinned.account, "b");
        assert!(rt.snapshot().queues[0].messages.is_empty());
        for _ in 0..300 {
            if rt.0.lock().unwrap().running.is_empty() {
                break;
            }
            std::thread::sleep(Duration::from_millis(20));
        }
        cleanup(&root);
    }
    #[test]
    fn deleting_schedule_persists_without_removing_sessions() {
        let root = std::env::temp_dir().join(id());
        let rt = Runtime::open(root.clone()).unwrap();
        {
            let mut i = rt.0.lock().unwrap();
            i.db.sessions.push(serde_json::from_value(json!({"id":"scheduled-thread","project":"removed-project","account":"removed-account","title":"Previous scheduled run","status":"running","updated":0,"provider_id":null,"messages":[{"id":"message","role":"user","text":"Keep this message"}],"pending":null,"error":null})).unwrap());
            i.db.schedules.push(serde_json::from_value(json!({"id":"schedule","name":"Check","project":"removed-project","account":"removed-account","routing":"fixed","cron":"0 9 * * *","timezone":"UTC","prompt":"Check","enabled":false})).unwrap());
        }
        let sessions = serde_json::to_value(rt.snapshot().sessions).unwrap();
        rt.schedule_action("schedule", "delete").unwrap();
        assert!(rt.snapshot().schedules.is_empty());
        assert_eq!(
            serde_json::to_value(rt.snapshot().sessions).unwrap(),
            sessions
        );
        assert!(rt.schedule_action("schedule", "delete").is_err());
        drop(rt);
        assert!(Runtime::open(root.clone())
            .unwrap()
            .snapshot()
            .schedules
            .is_empty());
        cleanup(&root);
    }
    fn acct(id: &str, provider: &str, home: Option<&str>) -> Account {
        Account {
            id: id.into(),
            name: id.into(),
            provider: provider.into(),
            color: "blue".into(),
            config_home: home.map(PathBuf::from),
            claude_default_config: false,
        }
    }
    #[test]
    fn imported_claude_login_is_flagged_until_signin_marker_exists() {
        let root = std::env::temp_dir().join(id());
        fs::create_dir_all(&root).unwrap();
        let independent = acct("c1", "claude", None);
        assert!(has_imported_claude_login(&root, &independent));
        fs::write(root.join("signin-c1.command"), "").unwrap();
        assert!(!has_imported_claude_login(&root, &independent));
        assert!(!has_imported_claude_login(
            &root,
            &acct("c2", "claude", Some("/h/.claude"))
        ));
        assert!(!has_imported_claude_login(
            &root,
            &acct("x1", "codex", None)
        ));
        cleanup(&root);
    }
    #[test]
    fn desktop_snapshot_carries_imported_login_only_when_flagged() {
        let (rt, root, claude, codex) = sequence_runtime("imp");
        {
            let mut i = rt.0.lock().unwrap();
            i.db.accounts.push(acct("signed", "claude", None));
        }
        fs::write(root.join("signin-signed.command"), "").unwrap();
        let (snap, ..) = rt.snapshot_since(0, None);
        let find = |id: &str| {
            snap["accounts"]
                .as_array()
                .unwrap()
                .iter()
                .find(|a| a["id"] == id)
                .unwrap()
                .clone()
        };
        assert_eq!(find(&claude)["imported_login"], json!(true));
        assert!(find("signed").get("imported_login").is_none());
        assert!(find(&codex).get("imported_login").is_none());
        cleanup(&root);
    }
    fn sequence_runtime(tag: &str) -> (Runtime, PathBuf, String, String) {
        let root = std::env::temp_dir().join(id());
        let rt = Runtime::open(root.clone()).unwrap();
        let (a, b) = (format!("{tag}-claude"), format!("{tag}-codex"));
        {
            let mut i = rt.0.lock().unwrap();
            for (id, name, provider) in [(&a, "Claude", "claude"), (&b, "Codex", "codex")] {
                i.db.accounts.push(Account {
                    id: id.clone(),
                    name: name.into(),
                    provider: provider.into(),
                    color: "blue".into(),
                    config_home: None,
                    claude_default_config: false,
                });
            }
            let mut p = project();
            p.account = Some(a.clone());
            i.db.projects.push(p);
        }
        (rt, root, a, b)
    }
    fn sequence_schedule(a: &str, b: &str) -> crate::schedules::Schedule {
        serde_json::from_value(json!({"id":"routine","name":"Check","project":"p","account":a,"routing":"project","cron":"* * * * *","timezone":"UTC","prompt":"Check","enabled":true,
            "options":{"model":"freddai-level:smart"},
            "models":[{"account":a,"model":"freddai-level:smart"},{"account":b,"model":"gpt-5","effort":"low"}]})).unwrap()
    }
    #[test]
    fn schedule_model_sequence_save_validates_entries_and_derives_account() {
        let (rt, root, a, b) = sequence_runtime("save");
        let mut s = sequence_schedule(&a, &b);
        s.id = String::new();
        s.account = "stale".into();
        let saved = rt.save_schedule_returning(s.clone()).unwrap();
        assert_eq!(
            (saved.account.as_str(), saved.routing.as_str()),
            (a.as_str(), "fixed")
        );
        assert_eq!(saved.models.len(), 2);
        let mut too_many = s.clone();
        too_many.models = (0..6)
            .map(|_| crate::schedules::ScheduleModel {
                account: a.clone(),
                ..Default::default()
            })
            .collect();
        assert!(rt
            .save_schedule_returning(too_many)
            .err()
            .unwrap()
            .contains("at most 5"));
        let mut unknown = s.clone();
        unknown.models[1].account = "ghost".into();
        assert!(rt
            .save_schedule_returning(unknown)
            .err()
            .unwrap()
            .starts_with("Model 2: unknown account"));
        let mut bad_level = s.clone();
        bad_level.models[0].model = Some("freddai-level:huge".into());
        assert_eq!(
            rt.save_schedule_returning(bad_level).err().unwrap(),
            "Model 1: Invalid model level"
        );
        let mut bad_effort = s.clone();
        bad_effort.models[1].effort = Some("bogus".into());
        assert!(rt
            .save_schedule_returning(bad_effort)
            .err()
            .unwrap()
            .starts_with("Model 2:"));
        let mut empty_primary_default = s;
        empty_primary_default.models.clear();
        empty_primary_default.account = a.clone();
        empty_primary_default.routing = "fixed".into();
        assert!(rt
            .save_schedule_returning(empty_primary_default)
            .unwrap()
            .models
            .is_empty());
        drop(rt);
        cleanup(&root);
    }
    #[test]
    fn schedule_model_sequence_applies_fallback_entry_and_scopes_windows_to_its_model() {
        let (rt, root, a, b) = sequence_runtime("apply");
        let s = sequence_schedule(&a, &b);
        let db = rt.snapshot();
        let mut options = s.options.clone();
        // The smart level maps to Fable; "Opus only" is another model's window and must be ignored.
        test_usage::set(
            &a,
            test_usage::used(&[("Session", 20.0), ("All models", 94.0), ("Opus only", 99.0)]),
        );
        test_usage::set(&b, test_usage::used(&[("Session", 80.0)]));
        let (account, notice) = rt
            .apply_model_sequence(&db, &s, "routine:1", &mut options, true)
            .unwrap();
        assert_eq!(account, b);
        assert_eq!(
            (
                options.model.as_deref(),
                options.effort.as_deref(),
                options.agent.as_deref()
            ),
            (Some("gpt-5"), Some("low"), Some(b.as_str()))
        );
        assert_eq!(
            notice.as_deref(),
            Some("Claude was at 6% left, so this ran on Codex (gpt-5).")
        );
        // Primary has room: nothing changes and nothing is reported.
        test_usage::set(&a, test_usage::used(&[("All models", 40.0)]));
        let mut options = s.options.clone();
        let (account, notice) = rt
            .apply_model_sequence(&db, &s, "routine:2", &mut options, false)
            .unwrap();
        assert_eq!((account, notice, options.agent), (a.clone(), None, None));
        // Unreadable usage counts as available.
        test_usage::set(&a, Err("provider unreachable".into()));
        let (account, notice) = rt
            .apply_model_sequence(&db, &s, "routine:3", &mut s.options.clone(), false)
            .unwrap();
        assert_eq!((account, notice), (a, None));
        drop(rt);
        cleanup(&root);
    }
    #[test]
    fn scheduler_blocks_when_every_model_reaches_its_limit() {
        let (rt, root, a, b) = sequence_runtime("limits");
        let mut s = sequence_schedule(&a, &b);
        s.models[0].reserve_percent = Some(30);
        s.models[1].reserve_percent = Some(15);
        test_usage::set(&a, test_usage::used(&[("Session", 70.0)]));
        test_usage::set(&b, test_usage::used(&[("Session", 85.0)]));
        s.next_due = now() - 1000;
        rt.0.lock().unwrap().db.schedules.push(s);
        rt.scheduler_tick();
        let db = rt.snapshot();
        let run = &db.schedules[0].runs[0];
        assert_eq!(run.state, "blocked");
        assert!(run.finished && run.session.is_none());
        assert!(run
            .reason
            .as_ref()
            .unwrap()
            .contains("All scheduled models reached"));
        drop(rt);
        cleanup(&root);
    }
    #[test]
    fn scheduler_records_a_visible_notice_when_the_primary_is_low() {
        let (rt, root, a, b) = sequence_runtime("tick");
        test_usage::set(&a, test_usage::used(&[("All models", 94.0)]));
        test_usage::set(&b, test_usage::used(&[("Session", 80.0)]));
        let due = now() - 1000;
        {
            let mut i = rt.0.lock().unwrap();
            let mut s = sequence_schedule(&a, &b);
            s.routing = "fixed".into();
            s.next_due = due;
            i.db.schedules.push(s);
            // The occurrence is already attached to a thread, so dispatch is idempotent and starts no provider work.
            i.db.sessions.push(serde_json::from_value(json!({"id":"existing","project":"p","account":a,"title":"Once","status":"done","updated":0,"provider_id":"original","messages":[],"pending":null,"error":null,"requests":[format!("routine:{due}")]})).unwrap());
        }
        rt.scheduler_tick();
        let db = rt.snapshot();
        let run = &db.schedules[0].runs[0];
        assert_eq!(run.session.as_deref(), Some("existing"));
        assert_eq!(run.notices.len(), 1);
        assert_eq!(
            run.notices[0].body,
            "Claude was at 6% left, so this ran on Codex (gpt-5)."
        );
        assert!(!run.notices[0].delivered);
        assert_eq!(
            run.note.as_deref(),
            Some("Claude was at 6% left, so this ran on Codex (gpt-5).")
        );
        assert_eq!(rt.schedule_notifications().len(), 1);
        // The note is run history: it survives a save of the schedule (runs are host-owned and carried over).
        let mut again = db.schedules[0].clone();
        again.runs.clear();
        let saved = rt.save_schedule_returning(again).unwrap();
        assert_eq!(saved.runs[0].note, run.note);
        drop(rt);
        cleanup(&root);
    }
    #[test]
    fn scheduler_skips_busy_selected_thread_without_starting_provider_work() {
        let root = std::env::temp_dir().join(id());
        let rt = Runtime::open(root.clone()).unwrap();
        {
            let mut i = rt.0.lock().unwrap();
            i.db.sessions.push(serde_json::from_value(json!({"id":"target","project":"p","account":"removed-account","title":"Busy","status":"running","updated":1,"provider_id":"established","messages":[],"pending":null,"error":null})).unwrap());
            i.db.schedules.push(serde_json::from_value(json!({"id":"routine","name":"Check","project":"p","account":"removed-account","routing":"fixed","cron":"* * * * *","timezone":"UTC","prompt":"Check","enabled":true,"next_due":now()-1000,"new_chat":false,"thread":"target"})).unwrap());
        }
        rt.scheduler_tick();
        let db = rt.snapshot();
        assert_eq!(db.sessions.len(), 1);
        assert_eq!(db.sessions[0].status, "running");
        assert_eq!(db.schedules[0].runs[0].state, "skipped");
        assert_eq!(
            db.schedules[0].runs[0].reason.as_deref(),
            Some("The selected thread is busy")
        );
        assert!(db.schedules[0].runs[0].session.is_none());
        drop(rt);
        cleanup(&root);
    }
    #[test]
    fn schedule_notice_outbox_persists_and_acknowledges_without_replay() {
        let root = std::env::temp_dir().join(id());
        let rt = Runtime::open(root.clone()).unwrap();
        {
            let mut i = rt.0.lock().unwrap();
            i.db.sessions.push(serde_json::from_value(json!({"id":"target","project":"p","account":"removed-account","title":"Check","status":"running","updated":1,"provider_id":"established","messages":[],"pending":null,"error":null,"requests":["run"]})).unwrap());
            i.db.schedules.push(serde_json::from_value(json!({"id":"routine","name":"Check","project":"p","account":"removed-account","routing":"fixed","cron":"* * * * *","timezone":"UTC","prompt":"Check","enabled":false,"notifications":"important","runs":[{"id":"run","due":1,"state":"running","session":"target","reason":null}]})).unwrap());
        }
        rt.update("target", |s| {
            s.status = "failed".into();
            s.error = Some("Needs attention".into());
        });
        let notices = rt.schedule_notifications();
        assert_eq!(notices.len(), 1);
        assert_eq!(notices[0].body, "Needs attention");
        rt.flush().unwrap(); // the critical write is asynchronous; make the reopen below deterministic
        drop(rt);
        let restored = Runtime::open(root.clone()).unwrap();
        assert_eq!(restored.schedule_notifications().len(), 1);
        restored
            .acknowledge_schedule_notification(&notices[0].id)
            .unwrap();
        restored.scheduler_tick();
        assert!(restored.schedule_notifications().is_empty());
        drop(restored);
        let final_rt = Runtime::open(root.clone()).unwrap();
        assert!(final_rt.schedule_notifications().is_empty());
        drop(final_rt);
        cleanup(&root);
    }
    #[test]
    fn scheduler_run_limit_survives_restart_and_blocks_manual_runs_until_extended() {
        let root = std::env::temp_dir().join(id());
        let rt = Runtime::open(root.clone()).unwrap();
        {
            let mut i = rt.0.lock().unwrap();
            i.db.schedules.push(serde_json::from_value(json!({"id":"limited","name":"Limited","project":"removed-project","account":"removed-account","routing":"fixed","cron":"* * * * *","timezone":"UTC","prompt":"Never launch","enabled":true,"max_runs":1,"next_due":now()-1000,"run_now":now(),"runs":[{"id":"past","due":1,"state":"done","session":"deleted-session","reason":null}]})).unwrap());
        }
        rt.scheduler_tick();
        let saved = rt.snapshot();
        assert!(!saved.schedules[0].enabled);
        assert_eq!(saved.schedules[0].next_due, 0);
        assert_eq!(saved.schedules[0].runs.len(), 1);
        assert!(saved.schedules[0].run_now.is_none());
        assert!(saved.sessions.is_empty());
        assert!(rt.schedule_action("limited", "run").is_err());
        assert!(rt.schedule_action("limited", "resume").is_err());
        drop(rt);
        let restored = Runtime::open(root.clone()).unwrap();
        assert!(restored.snapshot().schedules[0].run_limit_reached());
        assert!(restored.schedule_action("limited", "run").is_err());
        {
            restored.0.lock().unwrap().db.schedules[0].max_runs = Some(2);
        }
        restored.schedule_action("limited", "resume").unwrap();
        assert!(restored.snapshot().schedules[0].enabled);
        restored.schedule_action("limited", "run").unwrap();
        assert!(restored.snapshot().schedules[0].run_now.is_some());
        drop(restored);
        cleanup(&root);
    }
    #[test]
    fn scheduler_end_date_keeps_final_occurrence_when_no_future_run_remains() {
        let root = std::env::temp_dir().join(id());
        let rt = Runtime::open(root.clone()).unwrap();
        {
            let mut i = rt.0.lock().unwrap();
            let end = chrono::Utc::now().format("%Y-%m-%d").to_string();
            i.db.schedules.push(serde_json::from_value(json!({"id":"final","name":"Final","project":"removed-project","account":"removed-account","routing":"fixed","cron":"0 0 * * *","timezone":"UTC","end_date":end,"prompt":"Never launch","enabled":true,"next_due":now()-120000})).unwrap());
        }
        // Exercise final-occurrence advancement without any provider dispatch.
        rt.scheduler_tick();
        let saved = rt.snapshot();
        assert!(!saved.schedules[0].enabled);
        assert_eq!(saved.schedules[0].next_due, 0);
        assert_eq!(saved.schedules[0].runs.len(), 1);
        assert_eq!(saved.schedules[0].runs[0].state, "missed");
        assert!(saved.sessions.is_empty());
        {
            let mut i = rt.0.lock().unwrap();
            i.db.schedules[0].end_date = None;
        }
        rt.schedule_action("final", "resume").unwrap();
        assert!(rt.snapshot().schedules[0].enabled);
        assert!(rt.snapshot().schedules[0].next_due > now());
        drop(rt);
        cleanup(&root);
    }
    #[test]
    fn scheduler_end_date_expires_without_dispatch_and_stays_expired_after_restart() {
        let root = std::env::temp_dir().join(id());
        let rt = Runtime::open(root.clone()).unwrap();
        {
            let mut i = rt.0.lock().unwrap();
            i.db.schedules.push(serde_json::from_value(json!({"id":"expired","name":"Expired","project":"removed-project","account":"removed-account","routing":"fixed","cron":"* * * * *","timezone":"UTC","end_date":"2000-01-01","prompt":"Never launch","enabled":true,"next_due":now()-1000})).unwrap());
        }
        rt.scheduler_tick();
        let saved = rt.snapshot();
        assert!(!saved.schedules[0].enabled);
        assert_eq!(saved.schedules[0].next_due, 0);
        assert!(saved.schedules[0].runs.is_empty());
        assert!(saved.sessions.is_empty());
        assert!(rt
            .schedule_action("expired", "resume")
            .unwrap_err()
            .contains("ended"));
        drop(rt);
        let restored = Runtime::open(root.clone()).unwrap();
        restored.scheduler_tick();
        assert!(!restored.snapshot().schedules[0].enabled);
        assert!(restored.snapshot().schedules[0].runs.is_empty());
        // Manual action remains explicit and does not enable the routine.
        restored.schedule_action("expired", "run").unwrap();
        assert!(restored.snapshot().schedules[0].run_now.is_some());
        assert!(!restored.snapshot().schedules[0].enabled);
        drop(restored);
        cleanup(&root);
    }
    #[test]
    fn scheduler_recovers_dispatch_and_records_missed_without_replay() {
        let root = std::env::temp_dir().join(id());
        let rt = Runtime::open(root.clone()).unwrap();
        {
            let mut i = rt.0.lock().unwrap();
            let stamp = now() - 120000;
            i.db.sessions.push(serde_json::from_value(json!({"id":"existing","project":"p","account":"a","title":"Recovered","status":"interrupted","updated":stamp,"provider_id":"original","messages":[],"pending":null,"error":null,"requests":["occurrence"]})).unwrap());
            i.db.schedules.push(serde_json::from_value(json!({"id":"schedule","name":"Check","project":"p","account":"a","routing":"fixed","cron":"0 9 * * *","timezone":"UTC","prompt":"Check","enabled":true,"next_due":stamp,"runs":[{"id":"occurrence","due":stamp-60000,"state":"dispatching","session":null,"reason":null}]})).unwrap());
        }
        rt.scheduler_tick();
        let d = rt.snapshot();
        assert_eq!(d.sessions.len(), 1);
        assert_eq!(d.schedules[0].runs[0].session.as_deref(), Some("existing"));
        assert_eq!(d.schedules[0].runs[0].state, "interrupted");
        assert_eq!(d.schedules[0].runs[1].state, "missed");
        rt.scheduler_tick();
        assert_eq!(rt.snapshot().schedules[0].runs.len(), 2);
        rt.schedule_action("schedule", "pause").unwrap();
        rt.schedule_action("schedule", "run").unwrap();
        assert!(!rt.snapshot().schedules[0].enabled);
        assert!(rt.snapshot().schedules[0].run_now.is_some());
        cleanup(&root);
    }
    #[test]
    fn persisted_request_is_idempotent_and_worktrees_default_off() {
        let root = std::env::temp_dir().join(id());
        let rt = Runtime::open(root.clone()).unwrap();
        assert!(!rt.snapshot().preferences.use_worktree);
        {
            let mut i = rt.0.lock().unwrap();
            i.db.projects.push(project());
            i.db.sessions.push(serde_json::from_value(json!({"id":"existing","project":"p","account":"a","title":"Once","status":"done","updated":0,"provider_id":"original","messages":[],"pending":null,"error":null,"requests":["once"]})).unwrap());
        }
        assert_eq!(
            rt.launch_with(
                "p".into(),
                None,
                "Test".into(),
                None,
                LaunchOptions {
                    request_id: Some("once".into()),
                    ..Default::default()
                }
            )
            .unwrap(),
            "existing"
        );
        assert_eq!(rt.snapshot().sessions.len(), 1);
        assert!(!root.join("worktrees").exists());
        cleanup(&root);
    }
    #[test]
    fn explicit_beats_project_and_global() {
        assert_eq!(resolve(&db(), &project(), Some("b".into())).unwrap(), "b");
        assert_eq!(resolve(&db(), &project(), None).unwrap(), "a")
    }
    #[test]
    fn invalid_fixed_does_not_fall_back() {
        let mut p = project();
        p.account = Some("missing".into());
        assert!(resolve(&db(), &p, None).is_err());
    }
    #[test]
    fn durable_receipts_recover_without_replaying_and_preserve_explicit_stop() {
        use crate::execution::{Attempt, State};
        let root = std::env::temp_dir().join(id());
        let rt = Runtime::open(root.clone()).unwrap();
        {
            let mut i = rt.0.lock().unwrap();
            i.db.projects.push(project());
            for name in ["accepted", "sent", "stopped"] {
                let mut attempt = Attempt {
                    id: name.into(),
                    request_id: Some(name.into()),
                    provider: "fixture".into(),
                    account: "a".into(),
                    owner_host: "old-host".into(),
                    provider_session: Some("child-parent-handle".into()),
                    working_directory: "/work".into(),
                    accepted_at: 1,
                    dispatched_at: None,
                    finished_at: None,
                    state: State::Accepted,
                    stop_cause: None,
                    effects_uncertain: false,
                };
                if name != "accepted" {
                    attempt.dispatch(2).unwrap();
                }
                if name == "stopped" {
                    attempt.stop_cause = Some("user".into());
                }
                let mut session: Session = serde_json::from_value(json!({"id":name,"project":"p","account":"a","title":"test","status":"running","updated":1,"provider_id":"child-parent-handle","messages":[],"requests":[name],"tasks":[{"id":"child","description":"work","status":"running"}]})).unwrap();
                session.executions.push(attempt);
                i.db.sessions.push(session);
            }
        }
        rt.flush().unwrap();
        // A failed receipt write must never cross the provider-send boundary.
        crate::workspace_store::fail_writes_for_tests(&root, true);
        assert!(rt.record_dispatch("accepted").is_err());
        assert_eq!(
            rt.snapshot().sessions[0].executions[0].state,
            State::Accepted
        );
        crate::workspace_store::fail_writes_for_tests(&root, false);
        rt.flush().unwrap();
        drop(rt);
        let recovered = Runtime::open(root.clone()).unwrap();
        let snapshot = recovered.snapshot();
        for (name, expected) in [
            ("accepted", State::NotDispatched),
            ("sent", State::Uncertain),
            ("stopped", State::Cancelled),
        ] {
            let session = snapshot.sessions.iter().find(|s| s.id == name).unwrap();
            assert_eq!(session.executions[0].state, expected);
            assert_eq!(session.provider_id.as_deref(), Some("child-parent-handle"));
            assert_eq!(
                session.tasks[0].stopped_by_interruption(),
                name != "stopped"
            );
            assert!(recovered.record_dispatch(name).is_err());
            assert_eq!(
                recovered
                    .launch_with(
                        "p".into(),
                        None,
                        "duplicate".into(),
                        None,
                        LaunchOptions {
                            request_id: Some(name.into()),
                            ..Default::default()
                        }
                    )
                    .unwrap(),
                name
            );
        }
        assert!(recovered.0.lock().unwrap().running.is_empty());
        drop(recovered);
        cleanup(&root);
    }

    #[test]
    fn restart_marks_inflight_interrupted() {
        let root = std::env::temp_dir().join(id());
        let rt = Runtime::open(root.clone()).unwrap();
        {
            let mut i = rt.0.lock().unwrap();
            i.db.sessions.push(Session {
                created_at: None,
                executions: vec![],
                agent_history: vec![],
                archived: false,
                pinned: false,
                deleted_at: None,
                execution_project: None,
                read_at: None,
                id: "s".into(),
                project: "p".into(),
                account: "a".into(),
                title: "t".into(),
                title_manual: Some(false),
                schedule_id: None,
                origin: None,
                status: "waiting".into(),
                updated: 0,
                last_user_message_at: None,
                turn_started_at: None,
                provider_id: Some("provider".into()),
                options: Default::default(),
                working_dir: None,
                requests: vec![],
                tasks: vec![],
                usage: None,
                commander_watch: false,
                commander_pending: vec![],
                commander_watchers: vec![],
                pending_reply_quotes: vec![],
                messages: vec![],
                messages_loaded: true,
                summary: None,
                pending: Some(json!({})),
                error: None,
                dismissed_error: None,
            });
            write_db(&i).unwrap();
        }
        let restored = Runtime::open(root.clone()).unwrap().snapshot();
        assert_eq!(restored.sessions[0].last_user_message_at, Some(0));
        let reopened = Runtime::open(root.clone()).unwrap();
        reopened.update("s", |s| {
            s.status = "done".into();
        });
        assert_eq!(
            reopened.snapshot().sessions[0].last_user_message_at,
            Some(0)
        );
        assert!(reopened.snapshot().sessions[0].updated > 0);
        reopened.flush().unwrap();
        drop(reopened);
        assert_eq!(
            Runtime::open(root.clone()).unwrap().snapshot().sessions[0].last_user_message_at,
            Some(0)
        );
        assert_eq!(restored.sessions[0].status, "interrupted");
        assert!(restored.sessions[0].pending.is_none());
        cleanup(&root);
    }
    #[test]
    fn legacy_profiles_deserialize_as_isolated() {
        let a: Account = serde_json::from_value(
            json!({"id":"a","name":"Work","provider":"codex","color":"blue"}),
        )
        .unwrap();
        assert!(a.config_home.is_none());
    }
    #[cfg(unix)]
    #[test]
    fn antigravity_acp_help_accepts_stderr_and_rejects_failure() {
        for (script, expected) in [
            ("printf 'Usage: agy acp [flags]\\n'", true),
            ("printf 'Usage: agy acp [flags]\\n' >&2", true),
            ("printf 'Usage: agy acp [flags]\\n' >&2; exit 1", false),
            ("printf 'Unknown command' >&2", false),
        ] {
            let output = Command::new("/bin/sh")
                .args(["-c", script])
                .output()
                .unwrap();
            assert_eq!(antigravity_supports_acp(&output), expected);
        }
    }
    fn openrouter_account(root: &Path) -> Account {
        let _ = root;
        Account {
            id: id(),
            name: "OpenRouter".into(),
            provider: "openrouter".into(),
            color: "#8ec6a2".into(),
            config_home: None,
            claude_default_config: false,
        }
    }
    #[test]
    fn openrouter_command_points_claude_at_the_gateway_with_the_stored_key() {
        let root = std::env::temp_dir().join(id());
        let a = openrouter_account(&root);
        crate::openrouter::OpenRouter::new(&root)
            .set_key(Some("sk-or-test"))
            .unwrap();
        let cmd = command_with_resolver(&a, &root, |p| {
            assert_eq!(p, "openrouter");
            Ok(PathBuf::from("unused-test-cli"))
        })
        .unwrap();
        let env = |k: &str| {
            cmd.get_envs()
                .find(|(key, _)| *key == k)
                .and_then(|(_, v)| v)
                .map(|v| v.to_string_lossy().into_owned())
        };
        assert_eq!(
            env("ANTHROPIC_BASE_URL").as_deref(),
            Some("https://openrouter.ai/api")
        );
        assert_eq!(env("ANTHROPIC_AUTH_TOKEN").as_deref(), Some("sk-or-test"));
        assert_eq!(env("ANTHROPIC_API_KEY").as_deref(), Some(""));
        assert_eq!(
            env("CLAUDE_CONFIG_DIR"),
            Some(
                root.join("accounts")
                    .join(&a.id)
                    .to_string_lossy()
                    .into_owned()
            )
        );
        assert_eq!(
            env("CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC").as_deref(),
            Some("1")
        );
        assert_eq!(
            crate::provider_capabilities::resolve("openrouter")
                .unwrap()
                .executable,
            "claude"
        );
        let mut cmd = cmd;
        pin_openrouter_models(&mut cmd, "vendor/m");
        for k in [
            "ANTHROPIC_DEFAULT_OPUS_MODEL",
            "ANTHROPIC_DEFAULT_SONNET_MODEL",
            "ANTHROPIC_DEFAULT_HAIKU_MODEL",
            "CLAUDE_CODE_SUBAGENT_MODEL",
        ] {
            assert_eq!(
                cmd.get_envs()
                    .find(|(key, _)| *key == k)
                    .and_then(|(_, v)| v)
                    .and_then(|v| v.to_str()),
                Some("vendor/m"),
                "{k}"
            );
        }
        cleanup(&root);
    }
    #[test]
    fn openrouter_without_a_key_or_model_fails_loudly() {
        let root = std::env::temp_dir().join(id());
        let a = openrouter_account(&root);
        let err =
            command_with_resolver(&a, &root, |_| Ok(PathBuf::from("unused-test-cli"))).unwrap_err();
        assert_eq!(err, "Add an OpenRouter API key in Settings.");
        assert_eq!(
            openrouter_model(None).unwrap_err(),
            "Choose an OpenRouter model in Settings."
        );
        assert_eq!(
            openrouter_model(Some("  ".into())).unwrap_err(),
            "Choose an OpenRouter model in Settings."
        );
        assert_eq!(
            openrouter_model(Some(" vendor/m ".into())).unwrap(),
            "vendor/m"
        );
        // A level selection with no OpenRouter mapping resolves to no model, so the launch is refused.
        let (model, _) =
            crate::model_levels::resolve(&Default::default(), "openrouter", None, None, &|| {
                Err("no discovery".into())
            })
            .unwrap();
        assert!(openrouter_model(model).is_err());
        let _ = fs::remove_dir_all(&root);
    }
    #[test]
    fn openrouter_account_is_created_once_and_not_by_the_generic_path() {
        let root = std::env::temp_dir().join(id());
        let rt = Runtime::open(root.clone()).unwrap();
        let first = rt.ensure_openrouter_account().unwrap();
        let second = rt.ensure_openrouter_account().unwrap();
        assert_eq!(first.id, second.id);
        assert_eq!(
            rt.snapshot()
                .accounts
                .iter()
                .filter(|a| a.provider == "openrouter")
                .count(),
            1
        );
        assert!(rt
            .account("x".into(), "openrouter".into(), "#000000".into())
            .is_err());
        drop(rt);
        cleanup(&root);
    }
    #[test]
    fn missing_cli_resolution_still_prevents_command_creation() {
        let mut account = db().accounts[0].clone();
        account.config_home = Some(PathBuf::from("/unused/shared-profile"));
        let error = command_with_resolver(&account, Path::new("/unused"), |provider| {
            Err(format!("Install {provider} CLI before using this account."))
        })
        .unwrap_err();
        assert_eq!(error, "Install codex CLI before using this account.");
    }
    #[test]
    fn shared_default_claude_profile_preserves_default_auth_namespace() {
        // Explicit ~/.claude selects a different Keychain namespace from an
        // unset CLAUDE_CONFIG_DIR. Persist that distinction across restarts.
        let a: Account = serde_json::from_value(json!({
            "id":"shared", "name":"Existing", "provider":"claude", "color":"blue",
            "config_home":"/unused/shared-claude", "claude_default_config":true
        }))
        .unwrap();
        let restored: Account = serde_json::from_value(serde_json::to_value(&a).unwrap()).unwrap();
        let cmd = command_with_resolver(&restored, Path::new("/unused/freddai"), |_| {
            Ok(PathBuf::from("unused-test-cli"))
        })
        .unwrap();
        assert!(
            cmd.get_envs()
                .any(|(key, value)| key == "CLAUDE_CONFIG_DIR" && value.is_none()),
            "Default CLI sign-in must not acquire an explicit configuration override"
        );
        assert!(cmd
            .get_envs()
            .any(|(key, value)| key == "ANTHROPIC_API_KEY" && value.is_none()));
    }
    #[test]
    fn claude_discovery_distinguishes_unset_and_explicit_default_directory() {
        let root = std::env::temp_dir().join(id());
        let profile = root.join(".claude");
        fs::create_dir_all(&profile).unwrap();
        for explicit in [false, true] {
            let a = local_account_from_env("claude", |key| match key {
                "HOME" => Some(root.clone().into_os_string()),
                "CLAUDE_CONFIG_DIR" if explicit => Some(profile.clone().into_os_string()),
                _ => None,
            })
            .unwrap();
            assert_eq!(a.claude_default_config, !explicit);
            let restored: Account =
                serde_json::from_value(serde_json::to_value(a).unwrap()).unwrap();
            let cmd = command_with_resolver(&restored, &root.join("unused"), |_| {
                Ok(PathBuf::from("unused-test-cli"))
            })
            .unwrap();
            let setting = cmd
                .get_envs()
                .find(|(key, _)| *key == "CLAUDE_CONFIG_DIR")
                .unwrap()
                .1;
            assert_eq!(
                setting,
                if explicit {
                    Some(profile.as_os_str())
                } else {
                    None
                }
            );
            assert!(!root.join("unused").exists());
        }
        #[cfg(unix)]
        {
            let alias = root.join("claude-alias");
            std::os::unix::fs::symlink(&profile, &alias).unwrap();
            let a = local_account_from_env("claude", |key| match key {
                "CLAUDE_CONFIG_DIR" => Some(alias.clone().into_os_string()),
                _ => None,
            })
            .unwrap();
            assert_eq!(a.config_home.as_deref(), Some(alias.as_path()),
                "Explicit Claude paths must not change their authentication namespace through canonicalization");
        }
        cleanup(&root);
    }
    #[test]
    fn isolated_claude_profile_retains_its_explicit_auth_namespace() {
        let root = std::env::temp_dir().join(id());
        let mut a = db().accounts[0].clone();
        a.provider = "claude".into();
        let cmd =
            command_with_resolver(&a, &root, |_| Ok(PathBuf::from("unused-test-cli"))).unwrap();
        assert_eq!(
            cmd.get_envs()
                .find(|(key, _)| *key == "CLAUDE_CONFIG_DIR")
                .unwrap()
                .1
                .unwrap(),
            root.join("accounts").join(&a.id).as_os_str()
        );
        cleanup(&root);
    }
    #[test]
    fn shared_profiles_preserve_home_permissions_and_credential_storage() {
        let root = std::env::temp_dir().join(id());
        fs::create_dir_all(&root).unwrap();
        #[cfg(unix)]
        fs::set_permissions(&root, fs::Permissions::from_mode(0o755)).unwrap();
        for provider in ["codex", "claude"] {
            let mut a = db().accounts[0].clone();
            a.provider = provider.into();
            a.config_home = Some(root.clone());
            let cmd = command_with_resolver(&a, &root.join("unused"), |_| {
                Ok(PathBuf::from("unused-test-cli"))
            })
            .unwrap();
            let key = if provider == "codex" {
                "CODEX_HOME"
            } else {
                "CLAUDE_CONFIG_DIR"
            };
            assert_eq!(
                cmd.get_envs().find(|(k, _)| *k == key).unwrap().1.unwrap(),
                root.as_os_str()
            );
            assert_eq!(
                cmd.get_args().count(),
                0,
                "shared Codex must respect CLI credential storage"
            );
            assert!(!root.join("unused").exists());
            let restored: Account =
                serde_json::from_value(serde_json::to_value(&a).unwrap()).unwrap();
            assert_eq!(restored.config_home, a.config_home);
        }
        #[cfg(unix)]
        assert_eq!(
            fs::metadata(&root).unwrap().permissions().mode() & 0o777,
            0o755
        );
        cleanup(&root);
    }
    #[test]
    fn shared_profiles_cannot_start_login() {
        let root = std::env::temp_dir().join(id());
        let rt = Runtime::open(root.clone()).unwrap();
        let mut a = db().accounts[0].clone();
        a.config_home = Some(root.join("external"));
        // Codex/Grok may re-run browser login on a shared home; other providers may not.
        a.provider = "claude".into();
        rt.0.lock().unwrap().db.accounts.push(a);
        assert!(rt
            .login("a")
            .unwrap_err()
            .contains("Manage sign-in in the CLI"));
        assert!(!root.join("external").exists());
        cleanup(&root);
    }
    #[test]
    fn existing_claude_sign_in_is_a_shared_account_without_copied_credentials() {
        // connect_existing_named needs the real CLI; this exercises the recording step it delegates to.
        let root = std::env::temp_dir().join(id());
        fs::create_dir_all(root.join(".claude")).unwrap();
        let rt = Runtime::open(root.clone()).unwrap();
        let shared = local_account_from_env("claude", |k| {
            (k == "HOME").then(|| root.clone().into_os_string())
        })
        .unwrap();
        assert!(shared.claude_default_config && shared.config_home.is_some());
        let first = rt
            .add_shared_account(shared.clone(), Some("Personal"), Some("#b59ae9"))
            .unwrap();
        assert!(first.claude_default_config && first.config_home == shared.config_home);
        assert_eq!(
            (first.name.as_str(), first.color.as_str()),
            ("Personal", "#b59ae9")
        );
        let mut again = shared.clone();
        again.id = "other".into();
        let second = rt.add_shared_account(again, Some("Renamed"), None).unwrap();
        assert_eq!(second.id, first.id);
        assert_eq!(second.name, "Personal");
        assert_eq!(
            rt.0.lock()
                .unwrap()
                .db
                .accounts
                .iter()
                .filter(|a| a.provider == "claude")
                .count(),
            1
        );
        for a in &rt.0.lock().unwrap().db.accounts {
            let dir = root.join("accounts").join(&a.id);
            assert!(!dir.join(".credentials.json").exists() && !dir.join(".claude.json").exists());
        }
        cleanup(&root);
    }
    #[cfg(unix)]
    #[test]
    fn auth_checks_only_request_status_and_respect_failure() {
        for (provider, expected) in [("codex", "login"), ("claude", "auth")] {
            let mut cmd = Command::new("/bin/sh");
            cmd.args([
                "-c",
                &format!("test \"$1\" = {expected} && test \"$2\" = status"),
                "fixture",
            ]);
            assert!(check_auth(cmd, provider).unwrap());
            let mut cmd = Command::new("/bin/sh");
            cmd.args(["-c", "exit 1"]);
            assert!(!check_auth(cmd, provider).unwrap());
        }
    }
    #[cfg(unix)]
    #[test]
    fn stalled_auth_check_reports_unknown_status_and_recovery() {
        for (provider, name) in [("codex", "Codex"), ("claude", "Claude Code")] {
            let mut cmd = Command::new("/bin/sh");
            cmd.args(["-c", "exec sleep 30"]).process_group(0);
            let start = std::time::Instant::now();
            let error =
                check_auth_with_timeout(cmd, provider, Duration::from_millis(20)).unwrap_err();
            assert!(error.contains(name), "{error}");
            assert!(error.contains("status is unknown"), "{error}");
            assert!(error.contains("Open Accounts"), "{error}");
            assert!(start.elapsed() < Duration::from_secs(2));
        }
    }
    #[test]
    fn profile_paths_are_unique_and_api_keys_removed() {
        let root = std::env::temp_dir().join(id());
        let mut a = db().accounts[0].clone();
        let first =
            command_with_resolver(&a, &root, |_| Ok(PathBuf::from("unused-test-cli"))).unwrap();
        a.id = "b".into();
        let second =
            command_with_resolver(&a, &root, |_| Ok(PathBuf::from("unused-test-cli"))).unwrap();
        let env = |c: &Command| {
            c.get_envs()
                .find(|(k, _)| *k == "CODEX_HOME")
                .unwrap()
                .1
                .unwrap()
                .to_owned()
        };
        assert_ne!(env(&first), env(&second));
        assert!(first
            .get_envs()
            .any(|(k, v)| k == "OPENAI_API_KEY" && v.is_none()));
        cleanup(&root);
    }
    fn protocol_fixture(provider: &str, cancel: bool) {
        protocol_fixture_action(provider, cancel, false)
    }
    fn protocol_fixture_action(provider: &str, cancel: bool, delete: bool) {
        let root = std::env::temp_dir().join(id());
        let rt = Runtime::open(root.clone()).unwrap();
        let p = project();
        let mut a = db().accounts[0].clone();
        a.provider = provider.into();
        let sample = root.join("sample.txt");
        fs::write(&sample, "ATTACHMENT_FIXTURE_CONTENT").unwrap();
        let attached = rt
            .stage_attachments(vec![sample.to_string_lossy().into()])
            .unwrap();
        fs::remove_file(sample).unwrap();
        let s = Session {
            created_at: None,
            executions: vec![],
            agent_history: vec![],
            archived: false,
            pinned: false,
            deleted_at: None,
            execution_project: None,
            read_at: None,
            id: "test-session".into(),
            project: p.id.clone(),
            account: a.id.clone(),
            title: "Test".into(),
            title_manual: Some(false),
            schedule_id: None,
            origin: None,
            status: "starting".into(),
            updated: 0,
            last_user_message_at: None,
            turn_started_at: None,
            provider_id: if matches!(
                provider,
                "codex" | "antigravity" | "opencode" | "cursor" | "copilot"
            ) {
                Some("provider-session".into())
            } else {
                None
            },
            options: LaunchOptions {
                model: Some("fixture-model".into()),
                effort: Some("xhigh".into()),
                attachments: vec![attached[0].id.clone()],
                ..Default::default()
            },
            working_dir: None,
            requests: vec![],
            tasks: vec![],
            usage: None,
            commander_watch: false,
            commander_pending: vec![],
            commander_watchers: vec![],
            pending_reply_quotes: vec![],
            messages: vec![],
            messages_loaded: true,
            summary: None,
            pending: None,
            error: None,
            dismissed_error: None,
        };
        let (tx, rx) = mpsc::channel();
        {
            let mut i = rt.0.lock().unwrap();
            i.db.accounts.push(a.clone());
            i.db.projects.push(p.clone());
            i.db.sessions.push(s.clone());
            i.running.insert(s.id.clone(), tx);
        }
        let mut cmd = Command::new("python3");
        cmd.args([
            concat!(env!("CARGO_MANIFEST_DIR"), "/tests/fixtures/agent.py"),
            provider,
        ])
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
        #[cfg(unix)]
        cmd.process_group(0);
        let runner = rt.clone();
        let sid = s.id.clone();
        let handle = std::thread::spawn(move || runner.run_protocol(&s, &a, &p, "Test", rx, cmd));
        let mut pending = None;
        for _ in 0..100 {
            let snapshot = rt.snapshot();
            pending = snapshot.sessions[0].pending.clone();
            if pending.is_some() {
                break;
            }
            std::thread::sleep(Duration::from_millis(20));
        }
        let frame = pending.expect("must present a permission card before proceeding");
        assert_eq!(rt.snapshot().sessions[0].status, "waiting");
        assert_eq!(rt.snapshot().sessions[0].title, "Generated title");
        if provider == "claude" {
            assert_eq!(
                rt.snapshot().sessions[0]
                    .messages
                    .first()
                    .map(|m| m.text.as_str()),
                Some("Hello "),
                "partial text must be visible before the provider completes its message"
            );
        }
        if provider == "codex" && !cancel && !delete {
            let options = LaunchOptions {
                request_id: Some("steering-test".into()),
                attachments: vec![attached[0].id.clone()],
                ..Default::default()
            };
            rt.queue_message(&sid, "REJECT_STEERING".into(), options.clone())
                .unwrap();
            assert!(rt
                .queue_action(&sid, "steer", Some("steering-test"))
                .unwrap_err()
                .contains("Synthetic steering rejection"));
            assert_eq!(rt.snapshot().queues[0].messages.len(), 1);
            assert_eq!(rt.snapshot().sessions[0].status, "waiting");
            rt.edit_queued_message(&sid, "steering-test", "Revised direction".into())
                .unwrap();
            assert_eq!(
                rt.snapshot().queues[0].messages[0].options.attachments,
                options.attachments
            );
            rt.queue_action(&sid, "steer", Some("steering-test"))
                .unwrap();
            assert!(rt.snapshot().queues[0].messages.is_empty());
            let snapshot = rt.snapshot();
            let user = snapshot.sessions[0]
                .messages
                .iter()
                .find(|m| m.role == "user")
                .unwrap();
            assert_eq!(user.text, "Revised direction");
            assert_eq!(user.attachments.len(), 1);
            // Retrying an acknowledged request never delivers it twice.
            rt.steer_message(&sid, "Revised direction".into(), options)
                .unwrap();
            assert_eq!(
                rt.snapshot().sessions[0]
                    .messages
                    .iter()
                    .filter(|m| m.role == "user")
                    .count(),
                1
            );
        }
        if delete {
            rt.thread_action(&sid, "delete", None).unwrap();
            assert!(rt.snapshot().sessions[0].deleted_at.is_some());
        } else if cancel {
            rt.stop(&sid).unwrap();
        } else {
            let request = if provider != "claude" {
                frame["id"].to_string()
            } else {
                frame["request_id"].to_string()
            };
            rt.respond(&sid, &request, true, json!({})).unwrap();
        }
        handle.join().unwrap().unwrap();
        let d = rt.snapshot();
        assert_eq!(
            d.sessions[0].status,
            if cancel { "interrupted" } else { "done" }
        );
        assert!(d.sessions[0].pending.is_none());
        if !cancel {
            assert_eq!(
                d.sessions[0]
                    .messages
                    .iter()
                    .filter(|m| m.role == "assistant")
                    .count(),
                1
            );
            assert_eq!(d.sessions[0].messages[0].text, "Hello world");
            assert_eq!(
                d.sessions[0].provider_id.as_deref(),
                Some("provider-session")
            );
            assert_eq!(d.preferences.last.as_deref(), Some("a"));
            if provider == "codex" || provider == "claude" {
                let usage = d.sessions[0]
                    .usage
                    .as_ref()
                    .expect("project usage events into the session");
                assert_eq!(
                    usage.cached_input_tokens,
                    Some(if provider == "codex" { 300 } else { 80 })
                );
                rt.flush().unwrap(); // terminal writes are asynchronous (urgent persister wake)
                let reopened = Runtime::open(root.clone()).unwrap().snapshot();
                assert_eq!(
                    reopened.sessions[0]
                        .usage
                        .as_ref()
                        .unwrap()
                        .cached_input_tokens,
                    usage.cached_input_tokens
                );
            }
        }
        rt.flush().unwrap();
        cleanup(&root);
    }
    #[test]
    fn interrupt_then_prompt_steering_interrupts_and_continues_same_session() {
        // Claude Code (claude/ollama/openrouter) queues steering into the running turn instead: see the `queue_steer_*` tests.
        for provider in [
            "gemini",
            "antigravity",
            "grok",
            "opencode",
            "cursor",
            "copilot",
        ] {
            steering_fixture(provider, "normal");
        }
        // The agent never acknowledges the cancel: the handoff expires loudly and nothing is sent.
        steering_fixture("gemini", "timeout");
    }
    fn steering_fixture(provider: &str, scenario: &str) {
        let root = std::env::temp_dir().join(id());
        let rt = Runtime::open(root.clone()).unwrap();
        let p = project();
        let mut a = db().accounts[0].clone();
        a.provider = provider.into();
        let sample = root.join("sample.txt");
        fs::write(&sample, "ATTACHMENT_FIXTURE_CONTENT").unwrap();
        let attached = rt
            .stage_attachments(vec![sample.to_string_lossy().into()])
            .unwrap();
        fs::remove_file(sample).unwrap();
        let s = Session {
            created_at: None,
            executions: vec![],
            agent_history: vec![],
            archived: false,
            pinned: false,
            deleted_at: None,
            execution_project: None,
            read_at: None,
            id: "test-session".into(),
            project: p.id.clone(),
            account: a.id.clone(),
            title: "Test".into(),
            title_manual: Some(false),
            schedule_id: None,
            origin: None,
            status: "starting".into(),
            updated: 0,
            last_user_message_at: None,
            turn_started_at: None,
            provider_id: if matches!(
                provider,
                "codex" | "antigravity" | "opencode" | "cursor" | "copilot"
            ) {
                Some("provider-session".into())
            } else {
                None
            },
            options: LaunchOptions {
                model: Some("fixture-model".into()),
                effort: Some("xhigh".into()),
                attachments: vec![attached[0].id.clone()],
                ..Default::default()
            },
            working_dir: None,
            requests: vec![],
            tasks: vec![],
            usage: None,
            commander_watch: false,
            commander_pending: vec![],
            commander_watchers: vec![],
            pending_reply_quotes: vec![],
            messages: vec![],
            messages_loaded: true,
            summary: None,
            pending: None,
            error: None,
            dismissed_error: None,
        };
        let (tx, rx) = mpsc::channel();
        {
            let mut i = rt.0.lock().unwrap();
            i.db.accounts.push(a.clone());
            i.db.projects.push(p.clone());
            i.db.sessions.push(s.clone());
            i.running.insert(s.id.clone(), tx);
        }
        let mut cmd = Command::new("python3");
        cmd.args([
            concat!(
                env!("CARGO_MANIFEST_DIR"),
                "/tests/fixtures/steering_agent.py"
            ),
            provider,
            scenario,
        ])
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
        #[cfg(unix)]
        cmd.process_group(0);
        let runner = rt.clone();
        let sid = s.id.clone();
        let handle = std::thread::spawn(move || runner.run_protocol(&s, &a, &p, "Test", rx, cmd));

        for _ in 0..100 {
            if rt.snapshot().sessions[0].pending.is_some() {
                break;
            }
            std::thread::sleep(Duration::from_millis(20));
        }
        assert!(rt.snapshot().sessions[0].pending.is_some());
        let invalid = rt.steer_message(
            &sid,
            "Do not interrupt".into(),
            LaunchOptions {
                attachments: vec!["missing-attachment".into()],
                ..Default::default()
            },
        );
        assert!(invalid.is_err());
        assert!(
            rt.snapshot().sessions[0].pending.is_some(),
            "validation must happen before interruption"
        );
        let options = LaunchOptions {
            request_id: Some("redirect".into()),
            attachments: vec![attached[0].id.clone()],
            ..Default::default()
        };
        rt.queue_message(&sid, "Revised direction".into(), options.clone())
            .unwrap();
        let outcome = rt.queue_action(&sid, "steer", Some("redirect"));
        if outcome.is_err() {
            assert_eq!(rt.snapshot().queues[0].messages.len(), 1);
            assert!(!rt.snapshot().sessions[0]
                .requests
                .contains(&"redirect".to_string()));
            rt.stop(&sid).unwrap();
            handle.join().unwrap().unwrap();
        } else {
            // Acknowledged retries must not interrupt or deliver a second time.
            rt.steer_message(&sid, "Revised direction".into(), options)
                .unwrap();
            for _ in 0..100 {
                if rt.snapshot().sessions[0].pending.is_some() {
                    break;
                }
                std::thread::sleep(Duration::from_millis(20));
            }
            let snapshot = rt.snapshot();
            let session = &snapshot.sessions[0];
            assert_eq!(session.provider_id.as_deref(), Some("provider-session"));
            let frame = session.pending.as_ref().expect("new turn permission");
            let key = &frame["id"];
            rt.respond(&sid, &key.to_string(), true, json!({})).unwrap();
            handle.join().unwrap().unwrap();
            let snapshot = rt.snapshot();
            assert_eq!(snapshot.sessions[0].status, "done");
            assert!(snapshot.queues[0].messages.is_empty());
            let users: Vec<_> = snapshot.sessions[0]
                .messages
                .iter()
                .filter(|m| m.role == "user")
                .collect();
            assert_eq!(users.len(), 1);
            assert_eq!(users[0].text, "Revised direction");
            assert_eq!(users[0].attachments.len(), 1);
            let replies: Vec<_> = snapshot.sessions[0]
                .messages
                .iter()
                .filter(|m| m.role == "assistant")
                .map(|m| m.text.as_str())
                .collect();
            assert_eq!(replies, ["Before interruption", "After interruption"]);
        }
        cleanup(&root);
        if scenario == "timeout" {
            assert!(outcome.unwrap_err().contains("did not finish interrupting"));
        } else {
            assert!(outcome.is_ok(), "{provider}: {outcome:?}");
        }
    }

    /// Start a Claude stream-json worker on `tests/fixtures/queue_steer_agent.py` (no interrupt allowed, `isReplay` echoes).
    fn cli_fixture(
        scenario: &str,
        provider: &str,
    ) -> (PathBuf, Runtime, std::thread::JoinHandle<Result<()>>) {
        let root = std::env::temp_dir().join(id());
        let rt = Runtime::open(root.clone()).unwrap();
        let p = project();
        let mut a = db().accounts[0].clone();
        a.provider = provider.into();
        let s: Session = serde_json::from_value(json!({"id":"q-session","project":p.id,"account":a.id,"title":"Test","title_manual":true,"status":"starting","updated":0,"messages":[],"pending":null,"error":null,"options":{}})).unwrap();
        let (tx, rx) = mpsc::channel();
        {
            let mut i = rt.0.lock().unwrap();
            i.db.accounts.push(a.clone());
            i.db.projects.push(p.clone());
            i.db.sessions.push(s.clone());
            i.running.insert(s.id.clone(), tx);
        }
        let mut cmd = Command::new("python3");
        cmd.args([
            concat!(
                env!("CARGO_MANIFEST_DIR"),
                "/tests/fixtures/queue_steer_agent.py"
            ),
            scenario,
        ])
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
        #[cfg(unix)]
        cmd.process_group(0);
        let runner = rt.clone();
        let handle = std::thread::spawn(move || runner.run_protocol(&s, &a, &p, "Test", rx, cmd));
        (root, rt, handle)
    }
    fn poll_until(what: &str, mut ok: impl FnMut() -> bool) {
        for _ in 0..250 {
            if ok() {
                return;
            }
            std::thread::sleep(Duration::from_millis(20));
        }
        panic!("timed out waiting for {what}");
    }
    fn fixture_session(rt: &Runtime) -> Session {
        rt.snapshot()
            .sessions
            .into_iter()
            .find(|s| s.id == "q-session")
            .unwrap()
    }
    fn assistant_texts(rt: &Runtime) -> Vec<String> {
        fixture_session(rt)
            .messages
            .iter()
            .filter(|m| m.role == "assistant")
            .map(|m| m.text.as_str().to_string())
            .collect()
    }
    fn steer_fixture(rt: &Runtime, prompt: &str, request: &str) {
        rt.steer_message(
            "q-session",
            prompt.into(),
            LaunchOptions {
                request_id: Some(request.into()),
                ..Default::default()
            },
        )
        .unwrap();
    }
    #[test]
    fn queue_steer_mid_turn_is_one_turn_without_interrupt() {
        for provider in ["claude", "ollama", "openrouter"] {
            let (root, rt, handle) = cli_fixture("mid-turn", provider);
            poll_until("permission card", || fixture_session(&rt).pending.is_some());
            steer_fixture(&rt, "Revised direction", "r1");
            // Acknowledged retry must not write a second message.
            steer_fixture(&rt, "Revised direction", "r1");
            handle.join().unwrap().unwrap();
            let s = fixture_session(&rt);
            assert_eq!(s.status, "done", "{provider}");
            assert!(s.pending.is_none());
            assert_eq!(assistant_texts(&rt), ["Working", "Steered"]);
            let users: Vec<_> = s
                .messages
                .iter()
                .filter(|m| m.role == "user")
                .map(|m| m.text.as_str())
                .collect();
            assert_eq!(
                users,
                ["Revised direction"],
                "the replayed prompt echoes must not become user messages"
            );
            cleanup(&root);
        }
    }
    #[test]
    fn queue_steer_during_hold_starts_a_turn_and_keeps_the_sub_agent() {
        let (root, rt, handle) = cli_fixture("hold", "claude");
        poll_until("permission card", || fixture_session(&rt).pending.is_some());
        steer_fixture(&rt, "First steer", "h1");
        poll_until("hold after first result", || {
            assistant_texts(&rt).contains(&"Steered".to_string())
        });
        let running = |rt: &Runtime| {
            fixture_session(rt)
                .tasks
                .iter()
                .any(|t| t.id == "sub" && t.status == "running")
        };
        assert!(running(&rt), "steering must not stop sub-agents");
        assert_ne!(fixture_session(&rt).status, "done", "held on the sub-agent");
        // Steer while holding: a new turn starts at once, with its own result; the hold continues afterwards.
        steer_fixture(&rt, "Second steer", "h2");
        poll_until("hold turn", || {
            assistant_texts(&rt).contains(&"Hold turn 2".to_string())
        });
        std::thread::sleep(Duration::from_millis(300));
        assert!(
            running(&rt),
            "hold must survive the turn started by a steer"
        );
        assert_ne!(fixture_session(&rt).status, "done");
        steer_fixture(&rt, "Finish up", "h3");
        handle.join().unwrap().unwrap();
        let s = fixture_session(&rt);
        assert_eq!(s.status, "done");
        assert!(
            s.tasks.iter().all(|t| t.status == "completed"),
            "{:?}",
            s.tasks
        );
        assert_eq!(
            assistant_texts(&rt),
            [
                "Working",
                "Steered",
                "Hold turn 2",
                "Hold turn 3",
                "Sub-agent finished"
            ]
        );
        cleanup(&root);
    }
    #[test]
    fn queue_steer_race_result_first_does_not_finish_the_thread() {
        let (root, rt, handle) = cli_fixture("race", "claude");
        poll_until("first output", || {
            assistant_texts(&rt).contains(&"Working".to_string())
        });
        steer_fixture(&rt, "Late message", "c1");
        handle.join().unwrap().unwrap();
        let s = fixture_session(&rt);
        assert_eq!(s.status, "done");
        assert_eq!(
            assistant_texts(&rt),
            ["Working", "Second turn"],
            "the second turn's output must land in the transcript"
        );
        cleanup(&root);
    }
    static STEER_ENV: Mutex<()> = Mutex::new(());
    #[test]
    fn queue_steer_card_arriving_before_the_replay_is_a_normal_card_and_never_trips_the_lost_timer()
    {
        let _env = STEER_ENV.lock().unwrap_or_else(|e| e.into_inner());
        std::env::set_var("FREDDAI_STEER_CONSUME_SECS", "1");
        let (root, rt, handle) = cli_fixture("card-after-steer", "claude");
        poll_until("first output", || {
            assistant_texts(&rt).contains(&"Working".to_string())
        });
        steer_fixture(&rt, "Change course", "k1");
        // A sub-agent permission request arrives while the steer is still unconsumed: a visible card, not an automatic answer.
        poll_until("normal card", || fixture_session(&rt).pending.is_some());
        // Well past the (1s) lost timer: the turn is still active, so nothing may fail.
        std::thread::sleep(Duration::from_millis(2500));
        let s = fixture_session(&rt);
        assert_eq!(s.pending.as_ref().unwrap()["request_id"], "permission-2");
        assert_eq!(s.status, "waiting");
        assert!(
            !handle.is_finished(),
            "worker must still be waiting on the card"
        );
        rt.respond("q-session", "\"permission-2\"", true, json!({}))
            .unwrap();
        let outcome = handle.join().unwrap();
        std::env::remove_var("FREDDAI_STEER_CONSUME_SECS");
        outcome.unwrap();
        assert_eq!(assistant_texts(&rt), ["Working", "Steered"]);
        assert_eq!(fixture_session(&rt).status, "done");
        cleanup(&root);
    }
    #[test]
    fn queue_steer_that_is_never_consumed_fails_loudly() {
        let _env = STEER_ENV.lock().unwrap_or_else(|e| e.into_inner());
        std::env::set_var("FREDDAI_STEER_CONSUME_SECS", "1");
        let (root, rt, handle) = cli_fixture("lost", "claude");
        poll_until("first output", || {
            assistant_texts(&rt).contains(&"Working".to_string())
        });
        steer_fixture(&rt, "Nobody reads this", "l1");
        let error = handle.join().unwrap().unwrap_err();
        std::env::remove_var("FREDDAI_STEER_CONSUME_SECS");
        assert!(
            error.contains("did not pick up your last message"),
            "{error}"
        );
        cleanup(&root);
    }
    #[test]
    fn stop_background_task_stops_only_that_row_and_releases_the_hold() {
        let (root, rt, handle) = cli_fixture("stop", "claude");
        poll_until("sub-agent held", || {
            fixture_session(&rt)
                .tasks
                .iter()
                .any(|t| t.id == "sub" && t.status == "running")
                && assistant_texts(&rt).contains(&"Working".to_string())
        });
        let unknown = rt
            .stop_background_task("q-session", "nope".into())
            .unwrap_err();
        assert!(
            unknown.contains("not a currently running background task"),
            "{unknown}"
        );
        rt.stop_background_task("q-session", "sub".into()).unwrap();
        handle.join().unwrap().unwrap();
        let s = fixture_session(&rt);
        assert_eq!(
            s.status, "done",
            "the stopped last task releases the hold and the wake-up turn finishes the thread"
        );
        let row = s.tasks.iter().find(|t| t.id == "sub").unwrap();
        assert_eq!(
            (row.status.as_str(), row.summary.as_deref(), row.interrupted),
            ("stopped", Some("Stopped by you."), false)
        );
        assert_eq!(assistant_texts(&rt), ["Working", "Sub-agent was stopped"]);
        cleanup(&root);
    }
    #[test]
    fn stop_background_task_error_response_is_surfaced_and_keeps_the_task_running() {
        let (root, rt, handle) = cli_fixture("stop-error", "claude");
        poll_until("sub-agent held", || {
            fixture_session(&rt)
                .tasks
                .iter()
                .any(|t| t.id == "sub" && t.status == "running")
                && assistant_texts(&rt).contains(&"Working".to_string())
        });
        rt.stop_background_task("q-session", "sub".into()).unwrap();
        poll_until("error notice", || {
            fixture_session(&rt)
                .messages
                .iter()
                .any(|m| m.role == "notice" && m.text.contains("Task is not stoppable"))
        });
        let s = fixture_session(&rt);
        assert!(s
            .tasks
            .iter()
            .any(|t| t.id == "sub" && t.status == "running" && t.summary.is_none()));
        rt.stop("q-session").unwrap();
        let _ = handle.join().unwrap();
        cleanup(&root);
    }
    #[test]
    fn stop_background_task_names_why_it_cannot_run() {
        let root = std::env::temp_dir().join(id());
        let rt = Runtime::open(root.clone()).unwrap();
        let p = project();
        let mut gemini = db().accounts[0].clone();
        gemini.id = "gem".into();
        gemini.provider = "gemini".into();
        let mut claude = db().accounts[0].clone();
        claude.provider = "claude".into();
        let session = |id: &str, account: &str| -> Session {
            serde_json::from_value(json!({"id":id,"project":p.id,"account":account,"title":"T","status":"running","updated":0,"messages":[],"pending":null,"error":null,"options":{},
            "tasks":[{"id":"sub","description":"Sub","status":"running"}]})).unwrap()
        };
        {
            let mut i = rt.0.lock().unwrap();
            i.db.accounts.extend([gemini.clone(), claude.clone()]);
            i.db.projects.push(p.clone());
            i.db.sessions.push(session("acp", &gemini.id));
            i.db.sessions.push(session("idle", &claude.id));
        }
        let acp = rt.stop_background_task("acp", "sub".into()).unwrap_err();
        assert!(
            acp.contains("only supported for Claude Code") && acp.contains("gemini"),
            "{acp}"
        );
        let idle = rt.stop_background_task("idle", "sub".into()).unwrap_err();
        assert!(idle.contains("no live Claude Code process"), "{idle}");
        cleanup(&root);
    }
    // ---- Real Claude Code end-to-end (ignored: needs a signed-in CLI, network and a few minutes) ----
    // Rerun: CLAUDE_CONFIG_DIR=<signed-in config dir> cargo test -p freddai-core --lib real_cli_ -- --ignored --nocapture --test-threads=1
    const REAL_SUB: &str = "python3 -c \"import time; time.sleep(45); print('SUBAGENT_DONE')\"";
    fn real_cli(prompt: String) -> (PathBuf, Runtime, String, String) {
        let config = std::env::var("CLAUDE_CONFIG_DIR")
            .expect("set CLAUDE_CONFIG_DIR to a signed-in Claude config directory");
        let root = std::env::temp_dir().join(format!("freddai-e2e-{}", id()));
        let rt = Runtime::open(root.clone()).unwrap();
        let a = Account {
            id: "e2e-claude".into(),
            name: "E2E".into(),
            provider: "claude".into(),
            color: "blue".into(),
            config_home: Some(PathBuf::from(&config)),
            claude_default_config: false,
        };
        rt.0.lock().unwrap().db.accounts.push(a.clone());
        fs::create_dir_all("/tmp/claude-steer-probe-cwd").unwrap();
        let project = rt
            .import_project("/tmp/claude-steer-probe-cwd", "blue".into())
            .unwrap();
        let options = LaunchOptions {
            model: Some("sonnet".into()),
            permission_mode: Some(PermissionMode::Bypass),
            ..Default::default()
        };
        let sid = rt
            .launch_with(project.id, Some(a.id), prompt, None, options)
            .unwrap();
        eprintln!(
            "e2e account config dir = {config}, model = sonnet, root = {}",
            root.display()
        );
        (root, rt, sid, config)
    }
    fn real_session(rt: &Runtime, sid: &str) -> Session {
        rt.snapshot()
            .sessions
            .into_iter()
            .find(|s| s.id == sid)
            .unwrap()
    }
    fn real_wait(
        what: &str,
        secs: u64,
        rt: &Runtime,
        sid: &str,
        mut ok: impl FnMut(&Session) -> bool,
    ) {
        let end = std::time::Instant::now() + Duration::from_secs(secs);
        loop {
            let s = real_session(rt, sid);
            if ok(&s) {
                return;
            }
            if matches!(s.status.as_str(), "failed" | "interrupted") {
                panic!(
                    "thread {} while waiting for {what}: {:?}",
                    s.status, s.error
                );
            }
            assert!(
                std::time::Instant::now() < end,
                "timed out waiting for {what}; status={} tasks={:?}",
                s.status,
                s.tasks
            );
            std::thread::sleep(Duration::from_millis(250));
        }
    }
    fn real_ev(root: &Path) -> String {
        let log = fs::read_to_string(root.join("logs/preferences.log")).unwrap_or_default();
        let lines: Vec<&str> = log
            .lines()
            .filter(|l| {
                [
                    "ev=steer.",
                    "ev=task.stop",
                    "ev=turn.result",
                    "ev=background_tasks.hold",
                ]
                .iter()
                .any(|k| l.contains(k))
            })
            .collect();
        let text = lines.join("\n");
        eprintln!("---- ev lines ----\n{text}\n------------------");
        text
    }
    fn real_texts(s: &Session, role: &str) -> String {
        s.messages
            .iter()
            .filter(|m| m.role == role)
            .map(|m| m.text.as_str().to_string())
            .collect::<Vec<_>>()
            .join("\n")
    }
    fn main_tool_running(s: &Session) -> bool {
        s.messages
            .iter()
            .any(|m| m.role == "tool" && m.text.as_str().contains("MAIN_DONE"))
    }
    /// Samples the thread until it finishes; a finished thread while a sub-agent still runs is a failure.
    fn real_finish(rt: &Runtime, sid: &str, secs: u64) {
        real_wait("thread to finish", secs, rt, sid, |s| {
            assert!(
                !(s.status == "done" && s.tasks.iter().any(|t| t.status == "running")),
                "thread finished while a sub-agent still ran: {:?}",
                s.tasks
            );
            s.status == "done"
        });
    }
    #[test]
    #[ignore]
    fn real_cli_1_steer_mid_turn_keeps_subagent_and_finishes() {
        let (root, rt, sid, _) = real_cli(format!("Do these steps in order. Step 1: use the Agent tool with run_in_background true to start a sub-agent whose task is: run the Bash command `{REAL_SUB}` and report its output. Step 2: yourself, run the Bash command `python3 -c \"import time; time.sleep(25); print('MAIN_DONE')\"` and report its output. Then finish."));
        real_wait(
            "sub-agent running and main tool running",
            120,
            &rt,
            &sid,
            |s| s.tasks.iter().any(|t| t.status == "running") && main_tool_running(s),
        );
        std::thread::sleep(Duration::from_secs(2));
        let busy_at_steer = real_session(&rt, &sid);
        assert!(
            matches!(busy_at_steer.status.as_str(), "running" | "waiting"),
            "{}",
            busy_at_steer.status
        );
        rt.steer_message(
            &sid,
            "Also reply with the word PINEAPPLE.".into(),
            LaunchOptions {
                request_id: Some("e2e-steer-1".into()),
                ..Default::default()
            },
        )
        .unwrap();
        real_finish(&rt, &sid, 240);
        let s = real_session(&rt, &sid);
        let ev = real_ev(&root);
        assert!(ev.contains("ev=steer.queued"), "{ev}");
        assert!(
            !ev.contains("ev=steer.handoff") && !ev.contains("steer.lost"),
            "{ev}"
        );
        assert!(
            real_texts(&s, "tool").contains("MAIN_DONE")
                && real_texts(&s, "assistant").contains("MAIN_DONE"),
            "main sleep must complete"
        );
        assert!(real_texts(&s, "assistant")
            .to_uppercase()
            .contains("PINEAPPLE"));
        assert!(
            s.tasks
                .iter()
                .filter(|t| t.kind.as_deref() != Some("bash"))
                .all(|t| t.status == "completed" && !t.interrupted),
            "{:?}",
            s.tasks
        );
        assert_eq!(
            s.messages
                .iter()
                .filter(|m| m.role == "user" && m.text.as_str().contains("PINEAPPLE"))
                .count(),
            1
        );
        cleanup(&root);
    }
    #[test]
    #[ignore]
    fn real_cli_2_steer_during_hold_starts_a_turn_and_keeps_subagent() {
        let (root, rt, sid, _) = real_cli(format!("Use the Agent tool with run_in_background true to start a sub-agent whose task is: run the Bash command `{REAL_SUB}` and report its output. Then immediately end your turn by replying just \"started\". Do not wait or poll."));
        real_wait("held on the sub-agent", 120, &rt, &sid, |s| {
            s.tasks.iter().any(|t| t.status == "running")
                && real_texts(s, "assistant")
                    .to_lowercase()
                    .contains("started")
        });
        std::thread::sleep(Duration::from_secs(2));
        assert_eq!(
            real_session(&rt, &sid).status,
            "running",
            "held, not finished"
        );
        rt.steer_message(
            &sid,
            "Reply with the word PINEAPPLE.".into(),
            LaunchOptions {
                request_id: Some("e2e-steer-2".into()),
                ..Default::default()
            },
        )
        .unwrap();
        real_wait("PINEAPPLE reply", 90, &rt, &sid, |s| {
            real_texts(s, "assistant")
                .to_uppercase()
                .contains("PINEAPPLE")
        });
        let after = real_session(&rt, &sid);
        assert!(
            after.tasks.iter().any(|t| t.status == "running"),
            "sub-agent must survive the steer: {:?}",
            after.tasks
        );
        assert_ne!(after.status, "done");
        real_finish(&rt, &sid, 240);
        let s = real_session(&rt, &sid);
        let ev = real_ev(&root);
        assert!(
            ev.contains("ev=steer.queued")
                && ev.contains("ev=steer.consumed")
                && !ev.contains("ev=steer.handoff"),
            "{ev}"
        );
        assert!(
            s.tasks
                .iter()
                .filter(|t| t.kind.as_deref() != Some("bash"))
                .all(|t| t.status == "completed" && !t.interrupted),
            "{:?}",
            s.tasks
        );
        assert_eq!(
            s.messages
                .iter()
                .filter(|m| m.role == "user" && m.text.as_str().contains("PINEAPPLE"))
                .count(),
            1
        );
        cleanup(&root);
    }
    #[test]
    #[ignore]
    fn real_cli_3_stop_one_of_two_subagents() {
        let b = REAL_SUB.replace("SUBAGENT_DONE", "B_DONE");
        let a = REAL_SUB.replace("SUBAGENT_DONE", "A_DONE");
        let (root, rt, sid, _) = real_cli(format!("Do these steps in order. Step 1: use the Agent tool with run_in_background true to start a sub-agent whose task is: run the Bash command `{a}` and report its output. Step 2: use the Agent tool with run_in_background true to start a second sub-agent whose task is: run the Bash command `{b}` and report its output. Step 3: yourself, run the Bash command `python3 -c \"import time; time.sleep(25); print('MAIN_DONE')\"` and report its output. Then finish."));
        real_wait(
            "two sub-agents and main tool running",
            150,
            &rt,
            &sid,
            |s| {
                s.tasks
                    .iter()
                    .filter(|t| t.kind.as_deref() != Some("bash") && t.status == "running")
                    .count()
                    == 2
                    && main_tool_running(s)
            },
        );
        let first = real_session(&rt, &sid)
            .tasks
            .iter()
            .find(|t| t.kind.as_deref() != Some("bash"))
            .unwrap()
            .id
            .clone();
        eprintln!("stopping {first}");
        rt.stop_background_task(&sid, first.clone()).unwrap();
        real_wait("row stopped", 30, &rt, &sid, |s| {
            s.tasks
                .iter()
                .any(|t| t.id == first && t.status == "stopped")
        });
        let row = real_session(&rt, &sid)
            .tasks
            .into_iter()
            .find(|t| t.id == first)
            .unwrap();
        assert_eq!(
            (row.summary.as_deref(), row.interrupted),
            (Some("Stopped by you."), false),
            "{row:?}"
        );
        real_finish(&rt, &sid, 240);
        let s = real_session(&rt, &sid);
        let ev = real_ev(&root);
        assert!(
            ev.contains("ev=task.stop.sent") && ev.contains("ev=task.stop.ack"),
            "{ev}"
        );
        assert!(
            s.tasks
                .iter()
                .filter(|t| t.parent_task_id.as_deref() == Some(first.as_str()))
                .all(|t| t.status != "running"),
            "phantom child row: {:?}",
            s.tasks
        );
        let others: Vec<_> = s
            .tasks
            .iter()
            .filter(|t| t.id != first && t.kind.as_deref() != Some("bash"))
            .collect();
        assert_eq!(others.len(), 1, "{:?}", s.tasks);
        assert!(
            others
                .iter()
                .all(|t| t.status == "completed" && !t.interrupted),
            "{:?}",
            s.tasks
        );
        assert!(
            real_texts(&s, "tool").contains("MAIN_DONE")
                && real_texts(&s, "assistant").contains("MAIN_DONE")
        );
        cleanup(&root);
    }
    #[test]
    fn delete_waiting_session_reaps_fixture_process() {
        for provider in ["codex", "claude", "grok"] {
            protocol_fixture_action(provider, true, true);
        }
    }
    #[test]
    fn managers_continue_same_thread_through_native_auto_compaction() {
        for provider in ["codex", "claude"] {
            for project_manager in [false, true] {
                let (root, rt, target, chief) = commander_fixture();
                let project = if project_manager {
                    rt.ensure_manager(&target.id).unwrap()
                } else {
                    chief
                };
                let sid = "manager-auto-compact";
                {
                    let mut i = rt.0.lock().unwrap();
                    i.db.accounts[0].provider = provider.into();
                    i.db.accounts[0].config_home = Some(root.join(provider));
                    i.db.sessions.push(serde_json::from_value(json!({
                        "id": sid, "project": project.id, "account": "a", "title": "Test manager",
                        "title_manual": true, "status": "done", "updated": 0, "provider_id": "compact-thread",
                        "messages": [{"id": "old", "role": "assistant", "text": "Keep visible history"}],
                    })).unwrap());
                }
                let release = root.join("release-compaction");
                let scenario = format!("{provider}-auto");
                let fixture = concat!(env!("CARGO_MANIFEST_DIR"), "/tests/fixtures/compact.py");
                test_agent::set(
                    &rt.root_dir(),
                    &[fixture, &scenario, release.to_str().unwrap()],
                );
                let session = || {
                    rt.snapshot()
                        .sessions
                        .into_iter()
                        .find(|s| s.id == sid)
                        .unwrap()
                };
                let submit = |prompt: &str| {
                    assert_eq!(
                        crate::host::dispatch(
                            &rt,
                            "launch",
                            json!({
                                "project": project.id, "existing": sid, "prompt": prompt,
                                "options": {"queue_if_busy": true, "request_id": prompt},
                            })
                        )
                        .unwrap(),
                        sid
                    );
                };
                let wait_for_reply = |prompt: &str| {
                    let expected = format!("Same thread: {prompt}");
                    wait_for(prompt, || {
                        let s = session();
                        assert_ne!(s.status, "failed", "{:?}", s.error);
                        s.status == "done"
                            && s.messages.iter().any(|m| m.text == expected.as_str())
                            && !rt.0.lock().unwrap().running.contains_key(sid)
                    });
                };
                let notices = || {
                    session()
                        .messages
                        .iter()
                        .filter(|m| m.text == "Conversation compacted automatically.")
                        .count()
                };

                submit("Below threshold");
                wait_for_reply("Below threshold");
                assert_eq!(notices(), 0);
                submit("Above threshold");
                if provider == "codex" {
                    wait_for("high token usage", || {
                        session().usage.and_then(|u| u.context_tokens) == Some(950)
                    });
                    submit("Follow up");
                    assert_eq!(rt.queue_state(sid), (false, vec!["Follow up".into()]));
                    assert_eq!(notices(), 0);
                    fs::write(&release, "").unwrap();
                    wait_for_reply("Follow up");
                } else {
                    wait_for_reply("Above threshold");
                    submit("Follow up");
                    wait_for_reply("Follow up");
                }
                let continued = session();
                assert_eq!(notices(), 1);
                assert_eq!(continued.project, project.id);
                assert_eq!(continued.provider_id.as_deref(), Some("compact-thread"));
                assert_eq!(continued.messages[0].text, "Keep visible history");
                assert_eq!(
                    continued
                        .messages
                        .iter()
                        .filter(|m| m.text == "Follow up")
                        .count(),
                    1
                );
                assert!(continued
                    .messages
                    .iter()
                    .any(|m| m.text == "Same thread: Above threshold"));
                assert!(continued.messages.iter().all(|m| m.text != "/compact"));
                assert_eq!(rt.queue_state(sid), (false, vec![]));
                let instructions =
                    fs::read_to_string(Path::new(&project.path).join("CLAUDE.md")).unwrap();
                assert!(instructions.contains("## Compact Instructions"));
                if project_manager {
                    assert!(!instructions.contains("## Projects"));
                    assert!(instructions.contains(&format!("- id: {}", target.id)));
                }

                if provider == "codex" {
                    fs::remove_file(&release).unwrap();
                    submit("Compaction fails");
                    wait_for("second high token usage", || {
                        session().usage.and_then(|u| u.context_tokens) == Some(950)
                    });
                    submit("Keep this queued");
                    fs::write(&release, "").unwrap();
                    wait_for("queue paused after failure", || rt.queue_state(sid).0);
                    let failed = session();
                    assert_eq!(failed.error.as_deref(), Some("Provider compaction failed"));
                    assert!(failed
                        .messages
                        .iter()
                        .any(|m| m.text == "Codex did not confirm automatic context compaction."));
                    assert_eq!(rt.queue_state(sid), (true, vec!["Keep this queued".into()]));
                } else {
                    submit("Compaction fails");
                    wait_for("Claude compaction failure", || {
                        session().status == "failed"
                            && !rt.0.lock().unwrap().running.contains_key(sid)
                    });
                    let failed = session();
                    assert_eq!(
                        failed.error.as_deref(),
                        Some("Autocompact is thrashing: the fixture context refilled.")
                    );
                    assert!(failed
                        .messages
                        .iter()
                        .any(|m| m.text == "Claude Code did not confirm context compaction."));
                }
                cleanup(&root);
            }
        }
    }
    #[test]
    fn codex_compact_from_master_chief_resumes_same_thread() {
        let (root, rt, _, chief) = commander_fixture();
        let state = rt.root_dir();
        let session = "chief-compact";
        {
            let mut i = rt.0.lock().unwrap();
            i.db.accounts[0].provider = "codex".into();
            i.db.accounts[0].config_home = Some(root.join("codex"));
            i.db.sessions.push(serde_json::from_value(json!({
                "id": session, "project": chief.id, "account": "a", "title": "Master Chief",
                "title_manual": true, "status": "done", "updated": 0, "provider_id": "compact-thread",
                "messages": [{"id": "old", "role": "assistant", "text": "Keep visible history"}],
            })).unwrap());
        }
        let fixture = concat!(env!("CARGO_MANIFEST_DIR"), "/tests/fixtures/compact.py");
        let snapshot = || {
            rt.snapshot()
                .sessions
                .into_iter()
                .find(|s| s.id == session)
                .unwrap()
        };
        let send =
            |prompt: &str, request: &str| {
                let result = crate::host::dispatch(&rt, "launch", json!({
                "project": chief.id, "existing": session, "prompt": prompt,
                "options": {"queue_if_busy": true, "request_id": request, "attachments": []},
            })).unwrap();
                assert_eq!(result, session);
                wait_for("Chief turn worker to finish", || {
                    !rt.0.lock().unwrap().running.contains_key(session)
                });
                snapshot()
            };
        test_agent::set(&state, &[fixture, "completed"]);
        let compacted = send("/compact", "compact-click");
        assert_eq!(compacted.status, "done", "{:?}", compacted.error);
        assert_eq!(compacted.provider_id.as_deref(), Some("compact-thread"));
        assert_eq!(compacted.messages[0].text, "Keep visible history");
        assert!(compacted
            .messages
            .iter()
            .any(|m| m.role == "user" && m.text == "/compact"));
        assert!(compacted
            .messages
            .iter()
            .any(|m| m.role == "notice" && m.text == "Conversation compacted."));

        test_agent::set(&state, &[fixture, "unsupported"]);
        let failed = send(" /compact\n", "typed-compact");
        assert_eq!(failed.status, "failed");
        assert_eq!(failed.error.as_deref(), Some("Compaction unsupported"));
        assert_eq!(
            failed
                .messages
                .iter()
                .filter(|m| m.role == "notice" && m.text == "Conversation compacted.")
                .count(),
            1
        );

        test_agent::set(&state, &[fixture, "continue"]);
        let continued = send("Follow up", "follow-up");
        assert_eq!(continued.status, "done", "{:?}", continued.error);
        assert_eq!(continued.error, None);
        assert_eq!(continued.provider_id.as_deref(), Some("compact-thread"));
        assert!(continued
            .messages
            .iter()
            .any(|m| m.role == "assistant" && m.text == "Same thread continued."));
        let log = fs::read_to_string(state.join("logs/preferences.log")).unwrap();
        for event in [
            "ev=codex.compact.recognized thread=chief-compact chief=true",
            "ev=codex.compact.dispatched thread=chief-compact method=thread/compact/start",
            "ev=codex.compact.finished thread=chief-compact status=done",
            "ev=codex.compact.finished thread=chief-compact status=failed",
        ] {
            assert!(log.contains(event), "missing {event}");
        }
        cleanup(&root);
    }
    #[test]
    fn codex_compact_uses_endpoint_and_waits_for_completion() {
        for scenario in ["completed", "failed", "interrupted", "unsupported"] {
            let root = std::env::temp_dir().join(id());
            let rt = Runtime::open(root.clone()).unwrap();
            let p = project();
            let mut a = db().accounts[0].clone();
            a.provider = "codex".into();
            let s: Session = serde_json::from_value(json!({"id":"compact-session","project":p.id,"account":a.id,"title":"Test","title_manual":true,"status":"starting","updated":0,"provider_id":"compact-thread","messages":[{"id":"old","role":"assistant","text":"Keep visible history"}],"pending":null,"error":null})).unwrap();
            let (_tx, rx) = mpsc::channel();
            {
                let mut i = rt.0.lock().unwrap();
                i.db.accounts.push(a.clone());
                i.db.projects.push(p.clone());
                i.db.sessions.push(s.clone());
            }
            let mut cmd = Command::new("python3");
            cmd.args([
                concat!(env!("CARGO_MANIFEST_DIR"), "/tests/fixtures/compact.py"),
                scenario,
            ])
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());
            #[cfg(unix)]
            cmd.process_group(0);
            let result = rt.run_protocol(&s, &a, &p, "/compact", rx, cmd);
            if scenario == "unsupported" {
                assert!(result.unwrap_err().contains("Compaction unsupported"));
            } else {
                result.unwrap();
                let snapshot = rt.snapshot();
                let actual = &snapshot.sessions[0];
                assert_eq!(
                    actual.status,
                    if scenario == "completed" {
                        "done"
                    } else {
                        scenario
                    }
                );
                assert_eq!(actual.provider_id.as_deref(), Some("compact-thread"));
                assert_eq!(actual.messages[0].text, "Keep visible history");
                assert_eq!(
                    actual
                        .messages
                        .iter()
                        .any(|m| m.text == "Conversation compacted."),
                    scenario == "completed"
                );
                assert!(
                    actual.usage.is_some(),
                    "must consume events after the empty acknowledgement"
                );
            }
            let _ = fs::remove_dir_all(root);
        }
    }
    #[test]
    fn codex_process_roundtrip_and_approval() {
        protocol_fixture("codex", false)
    }
    #[test]
    fn new_harnesses_resume_approve_and_cancel() {
        for provider in ["opencode", "cursor", "copilot"] {
            protocol_fixture(provider, false);
            protocol_fixture(provider, true);
        }
    }
    #[test]
    fn antigravity_process_roundtrip_and_approval() {
        protocol_fixture("antigravity", false)
    }
    #[test]
    fn antigravity_stop_while_waiting() {
        protocol_fixture("antigravity", true)
    }
    #[test]
    fn gemini_process_roundtrip_and_approval() {
        protocol_fixture("gemini", false)
    }
    #[test]
    fn grok_process_roundtrip_and_approval() {
        protocol_fixture("grok", false)
    }
    #[test]
    fn acp_stop_while_waiting() {
        protocol_fixture("grok", true)
    }
    fn background_fixture(
        scenario: &str,
    ) -> (Runtime, PathBuf, std::thread::JoinHandle<Result<()>>) {
        let root = std::env::temp_dir().join(id());
        let rt = Runtime::open(root.clone()).unwrap();
        let p = project();
        let mut a = db().accounts[0].clone();
        a.provider = "claude".into();
        let s: Session = serde_json::from_value(json!({"id":(if scenario == "freeze" { FREEZE_SESSION } else { "bg-session" }),"project":p.id,"account":a.id,"title":"Test","title_manual":true,"status":"starting","updated":0,"provider_id":null,"messages":[],"pending":null,"error":null})).unwrap();
        let (tx, rx) = mpsc::channel();
        {
            let mut i = rt.0.lock().unwrap();
            i.db.accounts.push(a.clone());
            i.db.projects.push(p.clone());
            i.db.sessions.push(s.clone());
            i.running.insert(s.id.clone(), tx);
        }
        let mut cmd = Command::new("python3");
        cmd.args([
            concat!(env!("CARGO_MANIFEST_DIR"), "/tests/fixtures/agent.py"),
            "claude",
            scenario,
        ])
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
        #[cfg(unix)]
        cmd.process_group(0);
        let runner = rt.clone();
        let handle = std::thread::spawn(move || runner.run_protocol(&s, &a, &p, "Test", rx, cmd));
        (rt, root, handle)
    }
    fn session_state(rt: &Runtime) -> (String, Vec<String>, Option<String>) {
        let s = rt.snapshot().sessions[0].clone();
        (
            s.status,
            s.tasks.iter().map(|t| t.status.clone()).collect(),
            s.error,
        )
    }
    #[test]
    fn silent_provider_success_is_done_but_failures_remain_errors() {
        for scenario in [
            "silent-compact",
            "silent-repeat",
            "silent-exit",
            "silent-error",
            "silent-disconnect",
        ] {
            let (rt, root, handle) = background_fixture(scenario);
            let result = handle.join().unwrap();
            if scenario == "silent-disconnect" {
                assert!(result.is_err(), "disconnect without success must fail");
            } else {
                result.unwrap();
                let (status, _, error) = session_state(&rt);
                if scenario == "silent-error" {
                    assert_eq!(status, "failed");
                    assert!(error.is_some());
                } else {
                    assert_eq!(status, "done", "{scenario}");
                    assert!(error.is_none(), "{scenario}: {error:?}");
                }
            }
            cleanup(&root);
        }
    }

    #[test]
    fn thread_stays_running_while_background_agent_runs_then_completes_after_main_agent_replies() {
        let (rt, root, handle) = background_fixture("bg-complete");
        // The fixture sends `result` immediately after launching the agent, then waits ~1s before notifying.
        let deadline = std::time::Instant::now() + Duration::from_secs(5);
        while rt.snapshot().sessions[0].tasks.is_empty() {
            assert!(std::time::Instant::now() < deadline);
            std::thread::sleep(Duration::from_millis(20));
        }
        std::thread::sleep(Duration::from_millis(400));
        assert_eq!(
            session_state(&rt),
            ("running".into(), vec!["running".into()], None),
            "first result must not complete the thread"
        );
        assert_eq!(
            rt.snapshot().sessions[0].tasks[0].description,
            "Fixture agent"
        );
        handle.join().unwrap().unwrap();
        let (status, tasks, error) = session_state(&rt);
        assert_eq!(
            (status.as_str(), tasks, error),
            ("done", vec!["completed".to_string()], None)
        );
        let texts: Vec<_> = rt.snapshot().sessions[0]
            .messages
            .iter()
            .filter(|m| m.role == "assistant")
            .map(|m| m.text.to_string())
            .collect();
        assert_eq!(
            texts,
            ["Started the agent.", "The agent finished."],
            "split assistant frames must not duplicate streamed text"
        );
        cleanup(&root);
    }
    #[test]
    fn background_bash_holds_the_thread_running_then_completes_after_the_agent_continues() {
        let (rt, root, handle) = background_fixture("bg-bash");
        let deadline = std::time::Instant::now() + Duration::from_secs(5);
        while rt.snapshot().sessions[0].tasks.is_empty() {
            assert!(std::time::Instant::now() < deadline);
            std::thread::sleep(Duration::from_millis(20));
        }
        std::thread::sleep(Duration::from_millis(400));
        assert_eq!(
            session_state(&rt),
            ("running".into(), vec!["running".into()], None),
            "a result with a background command running must not complete the thread"
        );
        let task = rt.snapshot().sessions[0].tasks[0].clone();
        assert_eq!(
            (task.description.as_str(), task.kind.as_deref()),
            ("Fixture command", Some("bash"))
        );
        handle.join().unwrap().unwrap();
        let (status, tasks, error) = session_state(&rt);
        assert_eq!(
            (status.as_str(), tasks, error),
            ("done", vec!["completed".to_string()], None)
        );
        cleanup(&root);
    }
    #[test]
    fn stop_ends_a_turn_held_on_a_never_ending_background_command() {
        let (rt, root, handle) = background_fixture("bg-bash-hang");
        let deadline = std::time::Instant::now() + Duration::from_secs(5);
        while rt.snapshot().sessions[0].tasks.is_empty() {
            assert!(std::time::Instant::now() < deadline);
            std::thread::sleep(Duration::from_millis(20));
        }
        std::thread::sleep(Duration::from_millis(300));
        assert_eq!(rt.snapshot().sessions[0].status, "running");
        rt.stop("bg-session").unwrap();
        handle.join().unwrap().unwrap();
        let s = rt.snapshot().sessions[0].clone();
        assert_eq!(s.status, "interrupted");
        assert_eq!(s.tasks[0].status, "stopped");
        cleanup(&root);
    }
    /// The thresholds are process-global env vars; 2s stays above the ~1s holds of the other background fixtures, and these two tests serialize on this lock.
    static STALL_ENV: std::sync::Mutex<()> = std::sync::Mutex::new(());
    fn with_stall_env<T>(f: impl FnOnce() -> T) -> T {
        let _g = STALL_ENV.lock().unwrap_or_else(|e| e.into_inner());
        std::env::set_var("FREDDAI_BACKGROUND_STALL_SECS", "2");
        std::env::set_var("FREDDAI_BACKGROUND_WEDGE_SECS", "2");
        let out = f();
        std::env::remove_var("FREDDAI_BACKGROUND_STALL_SECS");
        std::env::remove_var("FREDDAI_BACKGROUND_WEDGE_SECS");
        out
    }
    #[test]
    fn silent_background_agents_are_failed_and_the_main_agent_is_asked_to_reconcile() {
        with_stall_env(|| {
            let (rt, root, handle) = background_fixture("bg-stall");
            handle.join().unwrap().unwrap();
            let s = rt.snapshot().sessions[0].clone();
            assert_eq!(s.status, "done", "{:?}", s.error);
            assert_eq!(s.tasks[0].status, "failed");
            assert!(
                s.tasks[0]
                    .summary
                    .as_deref()
                    .unwrap_or("")
                    .contains("Presumed dead"),
                "{:?}",
                s.tasks[0].summary
            );
            assert!(s
                .messages
                .iter()
                .any(|m| m.role == "assistant" && m.text.contains("Reconciled the dead agents.")));
            cleanup(&root);
        });
    }
    #[test]
    fn wedged_claude_after_the_stall_nudge_is_terminated_loudly() {
        with_stall_env(|| {
            let (rt, root, handle) = background_fixture("bg-wedged");
            let error = handle.join().unwrap().unwrap_err();
            assert!(
                error.contains("stopped responding while 1 background sub-agent(s)"),
                "{error}"
            );
            let s = rt.snapshot().sessions[0].clone();
            // run_protocol returns the Err; the caller that owns the thread row turns it into status "failed".
            assert_ne!(s.status, "done");
            assert_eq!(s.tasks[0].status, "failed");
            cleanup(&root);
        });
    }
    #[test]
    fn frozen_claude_mid_turn_is_terminated_loudly() {
        let _g = STALL_ENV.lock().unwrap_or_else(|e| e.into_inner());
        let (rt, root, handle) = background_fixture("freeze");
        let result = handle.join().unwrap();
        let error = result.unwrap_err();
        assert!(error.contains("Claude Code froze"), "{error}");
        assert!(error.contains("Diagnostics"), "{error}");
        assert_ne!(rt.snapshot().sessions[0].status, "done");
        cleanup(&root);
    }
    #[test]
    fn agent_exit_with_pending_background_agent_fails_loudly() {
        let (rt, root, handle) = background_fixture("bg-exit");
        let error = handle.join().unwrap().unwrap_err();
        assert!(
            error.contains("1 background sub-agent(s) did not finish: Fixture agent"),
            "{error}"
        );
        let s = rt.snapshot().sessions[0].clone();
        assert_eq!(s.tasks[0].status, "failed");
        assert_ne!(s.status, "done");
        cleanup(&root);
    }
    #[test]
    fn claude_process_roundtrip_and_approval() {
        protocol_fixture("claude", false)
    }
    #[test]
    fn stop_while_waiting_does_not_complete() {
        protocol_fixture("codex", true)
    }
    #[test]
    fn detection_rejects_non_executable_files_and_directories() {
        let root = std::env::temp_dir().join(id());
        fs::create_dir(&root).unwrap();
        let path = root.join("codex");
        fs::write(&path, "test").unwrap();
        assert!(!is_executable(&root));
        #[cfg(unix)]
        {
            fs::set_permissions(&path, fs::Permissions::from_mode(0o600)).unwrap();
            assert!(!is_executable(&path));
            fs::set_permissions(&path, fs::Permissions::from_mode(0o700)).unwrap();
            assert!(is_executable(&path));
        }
        cleanup(&root);
    }

    fn delta_session(id: &str) -> Session {
        serde_json::from_value(json!({"id":id,"project":"p","account":"a","title":id,"status":"done","updated":1,"provider_id":null,"messages":[{"id":"m","role":"assistant","text":"hi"}],"pending":null,"error":null})).unwrap()
    }
    fn delta_runtime() -> (Runtime, PathBuf) {
        let root = std::env::temp_dir().join(id());
        let rt = Runtime::open(root.clone()).unwrap();
        rt.0.lock().unwrap().db.sessions =
            vec![delta_session("a"), delta_session("b"), delta_session("c")];
        (rt, root)
    }
    #[test]
    fn central_model_configuration_persists_and_unrelated_patches_preserve_it() {
        let (rt, root) = delta_runtime();
        let mapping = json!({"claude":{"smart":{"family":"opus","effort":"high"}}});
        rt.preferences_patch(json!({"model_configuration":mapping}))
            .unwrap();
        rt.preferences_patch(json!({"use_worktree":true})).unwrap();
        assert_eq!(
            serde_json::to_value(rt.snapshot().preferences.model_configuration).unwrap(),
            mapping
        );
        let disk: Value = crate::workspace_store::read_value(&root).unwrap();
        assert_eq!(disk["preferences"]["model_configuration"], mapping);
        assert!(rt.preferences_patch(json!({"model_configuration":{"claude":{"smart":{"family":"opus","effort":"invalid"}}}})).is_err());
        assert_eq!(
            serde_json::to_value(rt.snapshot().preferences.model_configuration).unwrap(),
            mapping
        );
        let _ = fs::remove_dir_all(root);
    }
    fn session_of(rt: &Runtime, result: &Value) -> Session {
        let id = result["thread"]
            .as_str()
            .unwrap_or_else(|| panic!("no thread in {result}"));
        rt.snapshot()
            .sessions
            .into_iter()
            .find(|s| s.id == id)
            .unwrap()
    }
    #[test]
    fn task_routing_persists_replaces_and_validates() {
        let (root, rt, _target, _commander) = commander_fixture();
        let routing = json!({"coding":{"account":"a","level":"smart"},"chief":{"account":null,"level":"fast"},"other":{"account":null}});
        rt.preferences_patch(json!({"task_routing":routing}))
            .unwrap();
        rt.preferences_patch(json!({"use_worktree":true})).unwrap();
        let stored = serde_json::to_value(rt.snapshot().preferences.task_routing).unwrap();
        assert_eq!(
            stored["coding"],
            json!({"accounts":["a"],"account":"a","level":"smart"}),
            "legacy input loads as a one-entry list and is written back with both keys"
        );
        assert_eq!(
            stored["other"],
            json!({"accounts":[],"account":null,"level":"auto"}),
            "a missing level reads as auto"
        );
        assert_eq!(
            crate::workspace_store::read_value(&root.join("state")).unwrap()["preferences"]
                ["task_routing"]["coding"]["level"],
            "smart"
        );
        assert_eq!(
            serde_json::to_value(rt.snapshot().preferences).unwrap()["task_routing"]["chief"]
                ["level"],
            "fast"
        );
        // The whole object replaces the stored one, so removing a key works.
        rt.preferences_patch(
            json!({"task_routing":{"research":{"account":null,"level":"normal"}}}),
        )
        .unwrap();
        assert_eq!(
            rt.snapshot()
                .preferences
                .task_routing
                .keys()
                .collect::<Vec<_>>(),
            vec!["research"]
        );
        for (bad, needle) in [
            (json!({"gaming":{"account":null,"level":"auto"}}), "gaming"),
            (
                json!({"coding":{"account":null,"level":"huge"}}),
                "task_routing.coding.level",
            ),
            (
                json!({"chief":{"accounts":["a","a"],"level":"auto"}}),
                "chief.accounts",
            ),
            (
                json!({"writing":{"account":"nope","level":"auto"}}),
                "writing.accounts",
            ),
        ] {
            let e = rt
                .preferences_patch(json!({"task_routing":bad}))
                .unwrap_err();
            assert!(e.contains(needle), "{e}");
        }
        assert_eq!(
            rt.snapshot()
                .preferences
                .task_routing
                .keys()
                .collect::<Vec<_>>(),
            vec!["research"],
            "a rejected patch changes nothing"
        );
        cleanup(&root);
    }
    #[test]
    fn task_routing_start_task_applies_category_difficulty_account_and_pin() {
        use crate::mcp::dispatch;
        let (root, rt, target, _commander, _chief, other) = chief_fixture();
        let start = |args: Value| dispatch(&rt, "freddai_start_task", args, &other);
        let model = |r: &Value| session_of(&rt, r).options.model;
        // Difficulty alone picks the tier; the result reports what was applied.
        let r = start(json!({"project":target.id,"account":"a","prompt":"x","request_id":"t1","category":"coding","difficulty":"fast"})).unwrap();
        assert_eq!(
            (
                model(&r).as_deref(),
                r["category"].as_str(),
                r["level"].as_str(),
                r["routing"].as_str()
            ),
            (
                Some("freddai-level:fast"),
                Some("coding"),
                Some("fast"),
                Some("auto: caller rated fast")
            )
        );
        // Neither given: today's behaviour, no model.
        let r = start(json!({"project":target.id,"account":"a","prompt":"x","request_id":"t2"}))
            .unwrap();
        assert_eq!((model(&r), r["level"].clone()), (None, Value::Null));
        // A fixed level and a preferred account win over the caller's difficulty.
        rt.preferences_patch(json!({"task_routing":{"coding":{"account":"b","level":"smart"}}}))
            .unwrap();
        let r = start(json!({"project":target.id,"prompt":"x","request_id":"t3","category":"coding","difficulty":"fast"})).unwrap();
        let s = session_of(&rt, &r);
        assert_eq!(
            (
                s.options.model.as_deref(),
                s.account.as_str(),
                r["level"].as_str(),
                r["routing"].as_str()
            ),
            (
                Some("freddai-level:smart"),
                "b",
                Some("smart"),
                Some("coding preference: fixed smart")
            )
        );
        assert!(r.get("routing_note").is_none());
        // An explicit account argument still beats the route.
        let r = start(json!({"project":target.id,"account":"a","prompt":"x","request_id":"t4","category":"coding"})).unwrap();
        assert_eq!(session_of(&rt, &r).account, "a");
        // A route whose account was deleted falls back to the project account, with a note and a log line.
        rt.0.lock().unwrap().db.preferences.task_routing.insert(
            "research".into(),
            crate::model_levels::TaskRoute {
                accounts: vec!["ghost".into()],
                level: "auto".into(),
            },
        );
        rt.update_project(&target.id, |p| p.account = Some("a".into()))
            .unwrap();
        let r = start(json!({"project":target.id,"prompt":"x","request_id":"t5","category":"research","difficulty":"normal"})).unwrap();
        assert_eq!(session_of(&rt, &r).account, "a");
        let note = r["routing_note"].as_str().unwrap();
        assert!(
            note.contains("research") && note.contains("no longer exists"),
            "{note}"
        );
        assert!(
            fs::read_to_string(rt.root_dir().join("logs/preferences.log"))
                .unwrap()
                .contains("ev=task_routing.account_missing category=research account=ghost")
        );
        // A concrete project model wins under auto, and a fixed route level still overrides it.
        rt.update_project(&target.id, |p| p.model = Some("gpt-5".into()))
            .unwrap();
        let r = start(json!({"project":target.id,"account":"a","prompt":"x","request_id":"t6","category":"writing","difficulty":"smart"})).unwrap();
        assert_eq!(
            (
                model(&r).as_deref(),
                r["level"].clone(),
                r["routing"].as_str()
            ),
            (Some("gpt-5"), Value::Null, Some("project pins model gpt-5"))
        );
        let r = start(json!({"project":target.id,"account":"a","prompt":"x","request_id":"t7","category":"coding"})).unwrap();
        assert_eq!(model(&r).as_deref(), Some("freddai-level:smart"));
        // Invalid values are errors naming the allowed ones.
        for (args, needle) in [
            (
                json!({"category":"gaming"}),
                "coding, research, writing, other",
            ),
            (json!({"difficulty":"huge"}), "smart, normal, fast"),
        ] {
            let mut full =
                json!({"project":target.id,"account":"a","prompt":"x","request_id":"bad"});
            full.as_object_mut()
                .unwrap()
                .extend(args.as_object().unwrap().clone());
            let e = start(full).unwrap_err();
            assert!(e.contains(needle), "{e}");
        }
        let log = fs::read_to_string(rt.root_dir().join("logs/preferences.log")).unwrap();
        assert!(log.contains("ev=task_routing.resolved") && log.contains("category=coding difficulty=fast level=fast account=a reason=auto: caller rated fast"), "{log}");
        cleanup(&root);
    }
    /// Adds an account with a unique id so parallel tests never share a `test_usage` fake.
    fn add_pick_account(rt: &Runtime, name: &str) -> String {
        let id = format!("pick-{}", id());
        rt.0.lock().unwrap().db.accounts.push(Account {
            id: id.clone(),
            name: name.into(),
            provider: "offline-commander-fixture".into(),
            color: "blue".into(),
            config_home: None,
            claude_default_config: false,
        });
        id
    }
    #[test]
    fn task_routing_start_task_picks_among_several_preferred_agents_by_usage() {
        use crate::mcp::dispatch;
        let (root, rt, target, _commander, _chief, other) = chief_fixture();
        let (x, y) = (
            add_pick_account(&rt, "Claude Code"),
            add_pick_account(&rt, "ChatGPT"),
        );
        rt.preferences_patch(json!({"task_routing":{"coding":{"accounts":[x,y],"level":"auto"}}}))
            .unwrap();
        let start = |args: Value| dispatch(&rt, "freddai_start_task", args, &other);
        let log =
            || fs::read_to_string(rt.root_dir().join("logs/preferences.log")).unwrap_or_default();
        // First choice has room: it is used, no note.
        test_usage::set(&x, test_usage::used(&[("All models", 40.0)]));
        test_usage::set(&y, test_usage::used(&[("All models", 40.0)]));
        let r =
            start(json!({"project":target.id,"prompt":"x","request_id":"p1","category":"coding"}))
                .unwrap();
        assert_eq!(session_of(&rt, &r).account, x);
        assert!(r.get("routing_note").is_none(), "{r}");
        assert!(
            r["routing"]
                .as_str()
                .unwrap()
                .contains("first choice Claude Code (60% left)"),
            "{r}"
        );
        // First choice is low: rank 1 runs the task, with a note and the structured log.
        test_usage::set(&x, test_usage::used(&[("All models", 96.0)]));
        let r =
            start(json!({"project":target.id,"prompt":"x","request_id":"p2","category":"coding"}))
                .unwrap();
        assert_eq!(session_of(&rt, &r).account, y);
        assert_eq!(
            r["routing_note"],
            "Claude Code was at 4% left, so this coding task ran on ChatGPT."
        );
        assert!(
            r["routing"]
                .as_str()
                .unwrap()
                .contains("picked ChatGPT (60% left) over Claude Code (4% left)"),
            "{r}"
        );
        let l = log();
        assert!(
            l.contains("ev=task_routing.agent_pick")
                && l.contains(&format!("chosen={y} rank=1 all_exhausted=false"))
                && l.contains("\"state\":\"known\""),
            "{l}"
        );
        // Unreadable usage is loud in the log and counts as available.
        test_usage::set(&x, Err("provider unreachable".into()));
        let r =
            start(json!({"project":target.id,"prompt":"x","request_id":"p3","category":"coding"}))
                .unwrap();
        assert_eq!(session_of(&rt, &r).account, x);
        assert!(log().contains(&format!(
            "ev=task_routing.usage_unknown account={x} reason=\"provider unreachable\""
        )));
        // Everything exhausted: first choice runs, with a plain note.
        test_usage::set(&x, test_usage::used(&[("All models", 100.0)]));
        test_usage::set(&y, test_usage::used(&[("All models", 100.0)]));
        let r =
            start(json!({"project":target.id,"prompt":"x","request_id":"p4","category":"coding"}))
                .unwrap();
        assert_eq!(session_of(&rt, &r).account, x);
        assert_eq!(
            r["routing_note"],
            "Every agent chosen for coding tasks is out of usage; Claude Code was used anyway."
        );
        cleanup(&root);
    }
    #[test]
    fn task_routing_start_task_skips_usage_reads_for_explicit_single_and_deleted_accounts() {
        use crate::mcp::dispatch;
        let (root, rt, target, _commander, _chief, other) = chief_fixture();
        let (x, y, z) = (
            add_pick_account(&rt, "X"),
            add_pick_account(&rt, "Y"),
            add_pick_account(&rt, "Z"),
        );
        for id in [&x, &y, &z] {
            test_usage::set(id, test_usage::used(&[("All models", 99.0)]));
        }
        let start = |args: Value| dispatch(&rt, "freddai_start_task", args, &other);
        // An explicit account wins over a two-entry preference and nothing is read.
        rt.preferences_patch(json!({"task_routing":{"coding":{"accounts":[x,y],"level":"auto"}}}))
            .unwrap();
        let r = start(json!({"project":target.id,"account":"a","prompt":"x","request_id":"e1","category":"coding"})).unwrap();
        assert_eq!(session_of(&rt, &r).account, "a");
        assert!(
            rt.cached_usage(&x).is_none() && rt.cached_usage(&y).is_none(),
            "explicit account must not read usage"
        );
        // A one-entry preference is used as is, again without reading.
        rt.preferences_patch(json!({"task_routing":{"coding":{"accounts":[z],"level":"auto"}}}))
            .unwrap();
        let r =
            start(json!({"project":target.id,"prompt":"x","request_id":"e2","category":"coding"}))
                .unwrap();
        assert_eq!(session_of(&rt, &r).account, z);
        assert!(rt.cached_usage(&z).is_none());
        // A deleted entry is skipped, noted and logged; the remaining one runs without a read.
        rt.0.lock().unwrap().db.preferences.task_routing.insert(
            "research".into(),
            crate::model_levels::TaskRoute {
                accounts: vec!["ghost".into(), x.clone()],
                level: "auto".into(),
            },
        );
        let r = start(
            json!({"project":target.id,"prompt":"x","request_id":"e3","category":"research"}),
        )
        .unwrap();
        assert_eq!(session_of(&rt, &r).account, x);
        assert!(
            r["routing_note"]
                .as_str()
                .unwrap()
                .contains("no longer exists"),
            "{r}"
        );
        assert!(
            fs::read_to_string(rt.root_dir().join("logs/preferences.log"))
                .unwrap()
                .contains("ev=task_routing.account_missing category=research account=ghost")
        );
        assert!(rt.cached_usage(&x).is_none());
        cleanup(&root);
    }
    #[test]
    fn task_routing_chief_agents_are_sticky_and_switch_on_cached_usage() {
        let (root, rt, _target, commander, _chief, _other) = chief_fixture();
        let (x, y) = (
            add_pick_account(&rt, "Claude Code"),
            add_pick_account(&rt, "ChatGPT"),
        );
        rt.preferences_patch(json!({"task_routing":{"chief":{"accounts":[x,y],"level":"auto"}}}))
            .unwrap();
        let apply = |agent: Option<&str>| {
            let mut options = LaunchOptions {
                agent: agent.map(Into::into),
                ..Default::default()
            };
            let note = rt.apply_chief_agents(&commander.id, &mut None, Some("chief"), &mut options);
            (options.agent, note)
        };
        // The thread is on "a", which is not in the list: the picker runs over cached readings.
        test_usage::set(&x, test_usage::used(&[("All models", 50.0)]));
        test_usage::set(&y, test_usage::used(&[("All models", 10.0)]));
        rt.account_usage(&x).unwrap();
        rt.account_usage(&y).unwrap();
        let (agent, note) = apply(None);
        assert_eq!(agent.as_deref(), Some(x.as_str()));
        assert!(note
            .unwrap()
            .contains("so this conversation continued on Claude Code"));
        assert!(
            fs::read_to_string(rt.root_dir().join("logs/preferences.log"))
                .unwrap()
                .contains(&format!(
                    "ev=task_routing.chief_agent_pick thread=chief from=a to={x} rank=0"
                ))
        );
        // On an agent in the list that still has room, the thread stays put.
        rt.update("chief", |s| s.account = x.clone());
        assert_eq!(apply(None), (None, None));
        assert_eq!(
            apply(Some(&x)),
            (Some(x.clone()), None),
            "the composer re-sending the thread's own agent is not a choice"
        );
        // The user picking another agent explicitly is respected.
        assert_eq!(apply(Some("b")), (Some("b".into()), None));
        // Low on cached usage: switch to the next agent and say why.
        test_usage::set(&x, test_usage::used(&[("All models", 96.0)]));
        rt.account_usage(&x).unwrap();
        let (agent, note) = apply(None);
        assert_eq!(agent.as_deref(), Some(y.as_str()));
        assert_eq!(
            note.as_deref(),
            Some("Claude Code was at 4% left, so this conversation continued on ChatGPT.")
        );
        // No reading at all (unknown) counts as fine and keeps the thread where it is.
        let z = add_pick_account(&rt, "Z");
        rt.preferences_patch(json!({"task_routing":{"chief":{"accounts":[z],"level":"auto"}}}))
            .unwrap();
        rt.update("chief", |s| s.account = z.clone());
        assert_eq!(apply(None), (None, None));
        cleanup(&root);
    }
    #[test]
    fn task_routing_survives_the_commander_propose_and_approve_path() {
        use crate::mcp::dispatch;
        let (root, rt, target, _commander, chief, _other) = chief_fixture();
        rt.preferences_patch(json!({"task_routing":{"coding":{"account":"b","level":"auto"}}}))
            .unwrap();
        let held = dispatch(&rt, "freddai_propose", json!({"tool":"freddai_start_task","arguments":{"project":target.id,"prompt":"Fix it","category":"coding","difficulty":"smart"},"summary":"Fix it"}), &chief).unwrap();
        let pid = held["proposal_id"]
            .as_str()
            .unwrap_or_else(|| panic!("{held}"))
            .to_owned();
        let stored = crate::commander::store(&rt)
            .unwrap()
            .proposals()
            .unwrap()
            .into_iter()
            .find(|p| p.id == pid)
            .unwrap();
        assert_eq!(
            (
                stored.arguments["category"].as_str(),
                stored.arguments["difficulty"].as_str()
            ),
            (Some("coding"), Some("smart"))
        );
        let approved = crate::commander::respond(&rt, &pid, true, None).unwrap();
        let thread = approved
            .thread
            .unwrap_or_else(|| panic!("approved proposal started no thread: {:?}", approved.error));
        let s = rt
            .snapshot()
            .sessions
            .into_iter()
            .find(|s| s.id == thread)
            .unwrap();
        assert_eq!(
            (s.options.model.as_deref(), s.account.as_str()),
            (Some("freddai-level:smart"), "b")
        );
        cleanup(&root);
    }
    #[test]
    fn task_routing_chief_level_applies_to_master_chief_and_managers_only() {
        let (root, rt, target, commander, manager, _ctx) = manager_fixture();
        let log = |t: &str| {
            fs::read_to_string(rt.root_dir().join("logs/preferences.log"))
                .unwrap_or_default()
                .contains(&format!(
                    "ev=task_routing.chief_level thread={t} level=fast"
                ))
        };
        let mut routing = crate::model_levels::TaskRouting::new();
        assert_eq!(
            chief_turn_model(&routing, &commander, "c1", &rt.root_dir()),
            None,
            "absent means unchanged"
        );
        routing.insert(
            "chief".into(),
            crate::model_levels::TaskRoute {
                accounts: vec![],
                level: "auto".into(),
            },
        );
        assert_eq!(
            chief_turn_model(&routing, &commander, "c1", &rt.root_dir()),
            None,
            "auto means unchanged"
        );
        routing.insert(
            "chief".into(),
            crate::model_levels::TaskRoute {
                accounts: vec![],
                level: "fast".into(),
            },
        );
        assert_eq!(
            chief_turn_model(&routing, &commander, "c1", &rt.root_dir()).as_deref(),
            Some("freddai-level:fast")
        );
        assert_eq!(
            chief_turn_model(&routing, &manager, "m1", &rt.root_dir()).as_deref(),
            Some("freddai-level:fast")
        );
        assert_eq!(
            chief_turn_model(&routing, &target, "w1", &rt.root_dir()),
            None,
            "ordinary projects are untouched"
        );
        assert!(log("c1") && log("m1") && !log("w1"));
        assert_eq!(
            rt.snapshot()
                .projects
                .iter()
                .find(|p| p.id == commander.id)
                .unwrap()
                .model,
            commander.model,
            "nothing is written through to the project"
        );
        cleanup(&root);
    }
    #[test]
    fn legacy_bug_walk_analysis_threads_stay_hidden() {
        assert!(
            is_hidden_analysis_kind("show-and-tell-analysis")
                && is_hidden_analysis_kind("bug-walk-analysis")
        );
        assert!(!is_hidden_analysis_kind("commander") && !is_hidden_analysis_kind(""));
        let (rt, root) = delta_runtime();
        {
            let mut i = rt.0.lock().unwrap();
            let mut h = delta_session("old-hid");
            h.origin = Some(Origin {
                kind: LEGACY_HIDDEN_ANALYSIS.into(),
                thread: None,
            });
            i.db.sessions.push(h);
        }
        assert_eq!(
            rt.snapshot().sessions.len(),
            3,
            "legacy hidden analysis thread is not listed"
        );
        let (full, ..) = rt.snapshot_since(0, None);
        assert_eq!(ids(&full, "sessionIds"), ["a", "b", "c"]);
        let _ = fs::remove_dir_all(root);
    }
    #[test]
    fn hidden_analysis_threads_are_unlisted_readable_and_purgeable() {
        let (rt, root) = delta_runtime();
        {
            let mut i = rt.0.lock().unwrap();
            let mut h = delta_session("hid");
            h.origin = Some(Origin {
                kind: HIDDEN_ANALYSIS.into(),
                thread: None,
            });
            h.status = "running".into();
            i.db.sessions.push(h);
        }
        assert_eq!(rt.snapshot().sessions.len(), 3);
        assert_eq!(rt.snapshot_timed().0.sessions.len(), 3);
        let (full, ..) = rt.snapshot_since(0, None);
        assert_eq!(ids(&full, "sessionIds"), ["a", "b", "c"]);
        assert_eq!(ids(&full, "sessions"), ["a", "b", "c"]);
        assert_eq!(rt.hidden_result("hid").unwrap()["state"], "running");
        assert!(
            rt.hidden_result("a").is_err(),
            "visible threads are not readable through the hidden API"
        );
        {
            let mut i = rt.0.lock().unwrap();
            let h = i.db.sessions.iter_mut().find(|s| s.id == "hid").unwrap();
            h.status = "done".into();
            h.messages.push(Message {
                id: "m".into(),
                role: "assistant".into(),
                text: "{\"items\":[]}".into(),
                attachments: vec![],
                origin: None,
                at: None,
                full: None,
                quotes: vec![],
            });
        }
        let r = rt.hidden_result("hid").unwrap();
        assert_eq!(
            (r["state"].as_str(), r["text"].as_str()),
            (Some("done"), Some("{\"items\":[]}"))
        );
        assert_eq!(rt.purge_hidden(None).unwrap(), 1);
        assert!(rt.hidden_result("hid").is_err());
        assert_eq!(rt.0.lock().unwrap().db.sessions.len(), 3);
        let _ = fs::remove_dir_all(root);
    }
    fn ids(v: &Value, key: &str) -> Vec<String> {
        v[key]
            .as_array()
            .unwrap()
            .iter()
            .map(|x| x.as_str().or(x["id"].as_str()).unwrap().to_string())
            .collect()
    }
    #[test]
    fn force_upgrade_interrupts_running_threads_keeps_provider_id_and_refuses_new_work() {
        let (rt, root) = delta_runtime();
        let (tx, rx) = mpsc::channel();
        {
            let mut i = rt.0.lock().unwrap();
            i.db.sessions[1].status = "running".into();
            i.db.sessions[1].provider_id = Some("provider-session".into());
            i.running.insert("b".into(), tx);
        }
        // Stand-in supervisor: on Cancel, mark interrupted and deregister like the real one.
        let sup = rt.clone();
        let handle = std::thread::spawn(move || {
            assert!(matches!(rx.recv().unwrap(), Control::Cancel));
            sup.update("b", |s| s.status = "interrupted".into());
            sup.0.lock().unwrap().running.remove("b");
        });
        assert_eq!(rt.force_upgrade().unwrap(), 1);
        handle.join().unwrap();
        let d = rt.snapshot();
        let b = d.sessions.iter().find(|s| s.id == "b").unwrap();
        assert_eq!(b.status, "interrupted");
        assert_eq!(b.provider_id.as_deref(), Some("provider-session"));
        assert!(b
            .error
            .as_deref()
            .unwrap()
            .contains("Interrupted by a Freddai update"));
        assert_eq!(
            d.sessions
                .iter()
                .filter(|s| s.status == "interrupted")
                .count(),
            1
        );
        assert!(rt.0.lock().unwrap().shutting_down);
        let on_disk = crate::workspace_store::read_value(&root)
            .unwrap()
            .to_string();
        assert!(on_disk.contains("Interrupted by a Freddai update"));
        cleanup(&root);
    }
    #[test]
    fn force_upgrade_recovers_running_entry_whose_worker_is_gone() {
        let (rt, root) = delta_runtime();
        let (tx, rx) = mpsc::channel();
        drop(rx);
        {
            let mut i = rt.0.lock().unwrap();
            i.db.sessions[1].status = "running".into();
            i.running.insert("b".into(), tx);
        }
        assert!(rt.force_upgrade().is_ok());
        assert!(rt.0.lock().unwrap().running.is_empty());
        cleanup(&root);
    }
    #[test]
    fn stop_all_recovers_running_entry_whose_worker_is_gone() {
        let (rt, root) = delta_runtime();
        let (tx, rx) = mpsc::channel();
        drop(rx);
        {
            let mut i = rt.0.lock().unwrap();
            i.db.sessions[1].status = "running".into();
            i.running.insert("b".into(), tx);
        }
        rt.stop_all();
        assert!(rt.0.lock().unwrap().running.is_empty());
        cleanup(&root);
    }
    #[test]
    fn desktop_snapshot_does_not_ship_closed_or_large_tool_outputs() {
        let (rt, root) = delta_runtime();
        for id in ["a", "b", "c"] {
            rt.message(id, "large".into(), "tool", "output".repeat(200_000), false);
        }
        let home = crate::host::dispatch(
            &rt,
            "snapshot_since",
            json!({"revision":0,"openThreads":[]}),
        )
        .unwrap();
        assert!(
            home.to_string().len() < 16_000,
            "Home must not download every tool result"
        );
        let open = crate::host::dispatch(
            &rt,
            "snapshot_since",
            json!({"revision":0,"openThreads":["b"]}),
        )
        .unwrap();
        assert!(
            open.to_string().len() < 16_000,
            "Open threads defer large tool bodies until inspected"
        );
        assert_eq!(
            open["sessions"][1]["messages"][1]["toolTextBytes"],
            1_200_000
        );
        assert_eq!(open["sessions"][1]["messages"][1]["fullAvailable"], true);
        // Threads that are not open carry no transcript, only their row summary.
        assert_eq!(open["sessions"][0]["messages"].as_array().unwrap().len(), 0);
        assert_eq!(open["sessions"][0]["summary"]["message_count"], 2);
        // Legacy native projection yields the same open-thread transport without changing storage.
        let mut legacy = rt.snapshot_since(0, None).0;
        crate::desktop_snapshot::project_legacy(&mut legacy, &["b".into()]);
        assert_eq!(
            legacy["sessions"][1]["messages"],
            open["sessions"][1]["messages"]
        );
        let revision = open["revision"].as_u64().unwrap();
        let hash = open["sessions"][1]["messages"][1]["toolTextHash"]
            .as_str()
            .unwrap();
        let page = rt.tool_text("b", "large", 0, Some(hash)).unwrap();
        assert_eq!(
            page["text"].as_str().unwrap().len(),
            crate::desktop_snapshot::TOOL_PAGE_BYTES
        );
        assert!(rt.tool_text("missing", "large", 0, None).is_err());
        assert!(rt.tool_text("b", "m", 0, None).is_err());
        // Streaming another message must not retransmit deferred bodies.
        rt.message("b", "m".into(), "assistant", " more".into(), true);
        let delta = rt
            .snapshot_for_desktop(revision, Some(rt.boot_id()), &["b".into()], None)
            .0;
        assert_eq!(delta["messageIds"]["b"], json!(["m", "large"]));
        assert_eq!(
            delta["sessions"][0]["messages"].as_array().unwrap().len(),
            1
        );
        // Storage and older clients retain complete output.
        assert_eq!(rt.snapshot().sessions[1].messages[1].text.len(), 1_200_000);
        assert!(rt.snapshot_since(0, None).0.to_string().len() > 3_600_000);
        cleanup(&root);
    }

    #[test]
    fn companion_history_is_bounded_lazy_and_stable_during_appends() {
        let (rt, root) = delta_runtime();
        {
            let mut guard = rt.0.lock().unwrap();
            guard.db.sessions[0].messages = (0..125)
                .map(|n| Message {
                    id: format!("m{n}"),
                    role: "tool".into(),
                    text: "output".repeat(10000).into(),
                    attachments: vec![],
                    origin: None,
                    at: None,
                    full: None,
                    quotes: vec![],
                })
                .collect();
        }
        let snapshot = rt.companion_snapshot(Some("a")).unwrap();
        assert!(snapshot["sessions"]
            .as_array()
            .unwrap()
            .iter()
            .all(|s| s["messages"] == json!([])));
        assert_eq!(
            snapshot["historyPage"]["messages"]
                .as_array()
                .unwrap()
                .len(),
            60
        );
        assert_eq!(snapshot["historyPage"]["before"], "m65");
        assert!(snapshot.to_string().len() < 40000);
        let tool = &snapshot["historyPage"]["messages"][0];
        assert_eq!(tool["toolTextBytes"], 60000);
        assert_eq!(
            rt.tool_text("a", "m65", 0, tool["toolTextHash"].as_str())
                .unwrap()["text"]
                .as_str()
                .unwrap()
                .len(),
            60000
        );
        rt.0.lock().unwrap().db.sessions[0].messages.push(Message {
            id: "new".into(),
            role: "assistant".into(),
            text: "new".into(),
            attachments: vec![],
            origin: None,
            at: None,
            full: None,
            quotes: vec![],
        });
        let older = rt.thread_history("a", Some("m65")).unwrap();
        assert_eq!(older["messages"][0]["id"], "m5");
        assert_eq!(older["before"], "m5");
        let oldest = rt.thread_history("a", Some("m5")).unwrap();
        assert_eq!(oldest["messages"].as_array().unwrap().len(), 5);
        assert!(oldest["before"].is_null());
        assert!(rt.thread_history("a", Some("missing")).is_err());
        assert_eq!(rt.snapshot().sessions[0].messages[0].text.len(), 60000);
        cleanup(&root);
    }

    #[test]
    fn idle_housekeeping_does_not_invalidate_or_rewrite_transcripts() {
        let (rt, root) = delta_runtime();
        rt.flush().unwrap();
        let revision = rt.revision();
        let seq = rt.0.lock().unwrap().seq.load(Ordering::SeqCst);
        for _ in 0..3 {
            rt.scheduler_tick();
            rt.queue_tick();
        }
        assert_eq!(
            rt.revision(),
            revision,
            "idle timers must not force full-history snapshots"
        );
        assert_eq!(
            rt.0.lock().unwrap().seq.load(Ordering::SeqCst),
            seq,
            "idle timers must not rewrite the workspace"
        );
        assert_eq!(
            rt.snapshot_since(revision, Some(rt.boot_id())).0["unchanged"],
            true
        );
        cleanup(&root);
    }

    #[test]
    fn message_deltas_do_not_retransmit_tool_history() {
        let (rt, root) = delta_runtime();
        rt.message(
            "b",
            "large-tool".into(),
            "tool",
            "output".repeat(200_000),
            false,
        );
        let first = rt.snapshot_since_with_messages(0, None, true).0;
        let revision = first["revision"].as_u64().unwrap();
        rt.message("b", "m".into(), "assistant", " more".into(), true);
        let delta = rt
            .snapshot_since_with_messages(revision, Some(rt.boot_id()), true)
            .0;
        assert!(
            delta.to_string().len() < 16_000,
            "streaming must not resend megabytes of unchanged tool history"
        );
        assert_eq!(delta["messageIds"]["b"], json!(["m", "large-tool"]));
        assert_eq!(
            delta["sessions"][0]["messages"].as_array().unwrap().len(),
            1
        );
        assert_eq!(delta["sessions"][0]["messages"][0]["text"], "hi more");
        // Older clients still get full sessions, and cold clients get complete history.
        assert!(
            rt.snapshot_since(revision, Some(rt.boot_id()))
                .0
                .to_string()
                .len()
                > 1_000_000
        );
        assert!(
            rt.snapshot_since_with_messages(0, None, true)
                .0
                .to_string()
                .len()
                > 1_000_000
        );
        let rev2 = delta["revision"].as_u64().unwrap();
        rt.update("b", |s| {
            s.messages.remove(0);
        });
        let removed = rt
            .snapshot_since_with_messages(rev2, Some(rt.boot_id()), true)
            .0;
        assert_eq!(removed["messageIds"]["b"], json!(["large-tool"]));
        assert_eq!(removed["sessions"][0]["messages"], json!([]));
        cleanup(&root);
    }

    #[test]
    fn snapshot_since_is_incremental_and_host_scoped() {
        let (rt, root) = delta_runtime();
        let host = rt.boot_id().to_string();
        // Unknown revision: full snapshot with every session.
        let (first, ..) = rt.snapshot_since(0, Some(&host));
        assert_eq!(first["full"], true);
        assert_eq!(ids(&first, "sessions"), ["a", "b", "c"]);
        let rev = first["revision"].as_u64().unwrap();
        // Nothing changed: unchanged marker only, no payload.
        let (same, ..) = rt.snapshot_since(rev, Some(&host));
        assert_eq!(same["unchanged"], true);
        assert!(same.get("sessions").is_none());
        // One session streams: only that session is sent, but the id list is complete.
        rt.message("b", "m".into(), "assistant", " more".into(), true);
        let (delta, _, _, sent, total) = rt.snapshot_since(rev, Some(&host));
        assert_eq!((delta["full"].clone(), sent, total), (json!(false), 1, 3));
        assert_eq!(ids(&delta, "sessionIds"), ["a", "b", "c"]);
        assert_eq!(ids(&delta, "sessions"), ["b"]);
        assert_eq!(delta["sessions"][0]["messages"][0]["text"], "hi more");
        assert!(
            delta["accounts"].is_array()
                && delta["preferences"].is_object()
                && delta["projects"].is_array()
        );
        let rev2 = delta["revision"].as_u64().unwrap();
        assert!(rev2 > rev);
        // A wide mutation (deletion) shows up in sessionIds and marks sessions changed.
        rt.0.lock().unwrap().db.sessions.retain(|s| s.id != "a");
        let (gone, ..) = rt.snapshot_since(rev2, Some(&host));
        assert_eq!(ids(&gone, "sessionIds"), ["b", "c"]);
        assert_eq!(gone["full"], false);
        // A client from another host process (or the future) gets everything.
        let (foreign, ..) =
            rt.snapshot_since(gone["revision"].as_u64().unwrap(), Some("other-host"));
        assert_eq!(foreign["full"], true);
        assert_eq!(ids(&foreign, "sessions"), ["b", "c"]);
        let (future, ..) = rt.snapshot_since(u64::MAX, Some(&host));
        assert_eq!(future["full"], true);
        let (missing, ..) = rt.snapshot_since(rev, None);
        assert_eq!(missing["full"], true);
        cleanup(&root);
    }
    #[test]
    fn read_cursors_take_the_max_and_are_incremental() {
        let (rt, root) = delta_runtime();
        let host = rt.boot_id().to_string();
        let rev = rt.snapshot_since(0, Some(&host)).0["revision"]
            .as_u64()
            .unwrap();
        rt.mark_read("b", 50).unwrap();
        rt.mark_read("b", 20).unwrap(); // never backwards
        let snap = rt.snapshot();
        assert_eq!(snap.sessions[1].read_at, Some(50));
        assert_eq!(snap.sessions[0].read_at, None);
        let (delta, ..) = rt.snapshot_since(rev, Some(&host));
        assert_eq!(ids(&delta, "sessions"), ["b"]);
        assert_eq!(delta["sessions"][0]["read_at"], 50);
        let unknown = rt
            .merge_read(&[("a".into(), 7), ("b".into(), 10), ("ghost".into(), 1)])
            .unwrap();
        assert_eq!(unknown, ["ghost"]);
        let snap = rt.snapshot();
        assert_eq!(
            (snap.sessions[0].read_at, snap.sessions[1].read_at),
            (Some(7), Some(50))
        );
        let rev2 = rt.snapshot_since(0, Some(&host)).0["revision"]
            .as_u64()
            .unwrap();
        rt.merge_read(&[("b".into(), 40)]).unwrap(); // no change: no revision bump
        assert_eq!(rt.snapshot_since(rev2, Some(&host)).0["unchanged"], true);
        assert!(rt.mark_read("ghost", 1).is_err());
        cleanup(&root);
    }
    fn on_disk(root: &Path) -> Database {
        serde_json::from_value(crate::workspace_store::read_value(root).unwrap()).unwrap()
    }
    #[test]
    fn streamed_text_is_persisted_by_the_debounced_persister_not_per_delta() {
        let (rt, root) = delta_runtime();
        rt.flush().unwrap();
        rt.message("a", "m".into(), "assistant", " streamed".into(), true);
        // The delta did not write synchronously.
        assert_eq!(on_disk(&root).sessions[0].messages[0].text, "hi");
        let deadline = std::time::Instant::now() + Duration::from_secs(5);
        while on_disk(&root).sessions[0].messages[0].text != "hi streamed" {
            assert!(
                std::time::Instant::now() < deadline,
                "persister never flushed"
            );
            std::thread::sleep(Duration::from_millis(50));
        }
        cleanup(&root);
    }
    #[test]
    fn wait_for_change_returns_on_stale_wakes_on_bump_and_times_out() {
        let (rt, root) = delta_runtime();
        let host = rt.boot_id().to_string();
        let current = rt.revision();
        // Stale revision, or another host's id: immediate.
        let t = std::time::Instant::now();
        assert_eq!(
            rt.wait_for_change(Some(&host), current - 1, Duration::from_secs(5)),
            (current, true)
        );
        assert_eq!(
            rt.wait_for_change(Some("other-host"), current, Duration::from_secs(5)),
            (current, true)
        );
        assert_eq!(
            rt.wait_for_change(None, current, Duration::from_secs(5)),
            (current, true)
        );
        assert!(t.elapsed() < Duration::from_secs(1));
        // Up to date: times out unchanged.
        let t = std::time::Instant::now();
        assert_eq!(
            rt.wait_for_change(Some(&host), current, Duration::from_millis(80)),
            (current, false)
        );
        assert!(t.elapsed() >= Duration::from_millis(70));
        // A bump from another thread wakes the waiter well before its timeout.
        let waiter = rt.clone();
        let h = host.clone();
        let handle = std::thread::spawn(move || {
            let t = std::time::Instant::now();
            (
                waiter.wait_for_change(Some(&h), current, Duration::from_secs(10)),
                t.elapsed(),
            )
        });
        std::thread::sleep(Duration::from_millis(100));
        rt.update("a", |s| s.status = "running".into());
        let ((revision, changed), waited) = handle.join().unwrap();
        assert!(changed && revision > current && revision == rt.revision());
        assert!(waited < Duration::from_secs(5), "waiter slept {waited:?}");
        cleanup(&root);
    }
    #[test]
    fn external_change_wakes_waiters_without_dirtying_sessions() {
        let (rt, root) = delta_runtime();
        let host = rt.boot_id().to_string();
        let current = rt.revision();
        let waiter = rt.clone();
        let h = host.clone();
        let handle = std::thread::spawn(move || {
            waiter.wait_for_change(Some(&h), current, Duration::from_secs(10))
        });
        std::thread::sleep(Duration::from_millis(100));
        rt.publish_external_change();
        let (revision, changed) = handle.join().unwrap();
        assert!(changed && revision == current + 1 && revision == rt.revision());
        cleanup(&root);
    }
    #[test]
    fn terminal_status_and_wide_writes_flush_immediately() {
        let (rt, root) = delta_runtime();
        rt.flush().unwrap();
        // Critical changes are written by the persister right away (urgent wake, no backoff), not under the lock.
        let wait_until = |ok: &dyn Fn(&Database) -> bool| {
            let deadline = std::time::Instant::now() + Duration::from_secs(2);
            while !ok(&on_disk(&root)) {
                assert!(
                    std::time::Instant::now() < deadline,
                    "critical change not persisted within 2s"
                );
                std::thread::sleep(Duration::from_millis(20));
            }
        };
        rt.update("a", |s| s.status = "failed".into());
        wait_until(&|d| d.sessions[0].status == "failed");
        rt.update("b", |s| s.provider_id = Some("resume-handle".into()));
        wait_until(&|d| d.sessions[1].provider_id.as_deref() == Some("resume-handle"));
        let before = rt.revision();
        rt.update("c", |s| s.title = "renamed".into());
        assert!(rt.revision() > before);
        assert_eq!(on_disk(&root).sessions[2].title, "c"); // still debounced
        rt.flush().unwrap();
        assert_eq!(on_disk(&root).sessions[2].title, "renamed");
        cleanup(&root);
    }
    fn commander_fixture() -> (PathBuf, Runtime, Project, Project) {
        let root = std::env::temp_dir().join(id());
        let work = root.join("work");
        fs::create_dir_all(&work).unwrap();
        let rt = Runtime::open(root.join("state")).unwrap();
        {
            let mut i = rt.0.lock().unwrap();
            i.db = db();
            // Unsupported provider: turns fail offline, so no real CLI or account is touched.
            for account in &mut i.db.accounts {
                account.provider = "offline-commander-fixture".into();
            }
        }
        let target = rt
            .import_project(work.to_str().unwrap(), "#fff".into())
            .unwrap();
        let commander = rt.ensure_commander_at(&root.join("Commander")).unwrap();
        (root, rt, target, commander)
    }
    #[test]
    fn proactive_review_schedule_delivers_dated_cards_and_owner_actions_once() {
        use crate::{commander, proactive_review as review};
        let (root, rt, target, chief) = commander_fixture();
        let other = second_project(&root, &rt, "Relay");
        let stamp = now();
        let schedule: crate::schedules::Schedule = serde_json::from_value(json!({
            "id":review::SCHEDULE_ID,"project":chief.id,"account":"a","name":"Daily workflow suggestions",
            "routing":"fixed","cron":"0 11 * * *","timezone":"America/Los_Angeles",
            "prompt":"Existing approved prompt","enabled":true,"next_due":stamp-1000
        })).unwrap();
        rt.0.lock().unwrap().db.schedules.push(schedule);
        user_thread(&rt, "review-chief", &chief.id, "done", json!({"updated":1}));
        for (thread, project, source, outcome) in [
            (
                "review-release",
                &target,
                "I’ve copied the release checklist by hand again.",
                "The checklist was copied. No reusable template exists.",
            ),
            (
                "review-relay",
                &other,
                "Can you check why staging health keeps failing?",
                "Staging is still returning 503.",
            ),
        ] {
            user_thread(
                &rt,
                thread,
                &project.id,
                "done",
                json!({
                    "updated":stamp-1,"messages":[
                        {"id":"owner","role":"user","origin":"user","at":stamp-100,"text":source},
                        {"id":"progress","role":"assistant","at":stamp-70,"text":"EXCLUDE_SCRATCH_PROGRESS"},
                        {"id":"raw","role":"tool","at":stamp-60,"text":"EXCLUDE_RAW_TOOL_OUTPUT"},
                        {"id":"outcome","role":"assistant","at":stamp-50,"text":outcome},
                        {"id":"host","role":"user","origin":"host","at":stamp-30,"text":"EXCLUDE_HOST_CONTROL"}
                    ]
                }),
            );
        }
        user_thread(
            &rt,
            "review-old",
            &target.id,
            "done",
            json!({
                "updated":stamp-90_000_000,"messages":[
                    {"id":"old","role":"user","at":stamp-90_000_000,"text":"EXCLUDE_TOO_OLD"}
                ]
            }),
        );
        let answer = json!([
            {"project":target.id,"topic":"manual release checklist","noticed":"You copied the release checklist by hand again. The checklist is complete and there is still no reusable template.",
             "fix":"Add a reusable release checklist template.","thread":"review-release","message":"owner","quote":"copied the release checklist by hand again"},
            {"project":other.id,"topic":"staging health failures","noticed":"You asked why staging health keeps failing. The endpoint still returns 503.",
             "fix":"Trace the staging health check failure.","thread":"review-relay","message":"owner","quote":"staging health keeps failing"}
        ]);
        rt.scheduler_tick_with_review(|rt, schedule, occurrence, until| {
            assert_eq!(schedule.id, review::SCHEDULE_ID);
            let result = review::run_with(&rt, until, |prompt| {
                assert!(prompt.contains("The checklist was copied"));
                assert!(prompt.contains("Staging is still returning 503"));
                assert!(!prompt.contains("EXCLUDE_HOST_CONTROL"));
                assert!(!prompt.contains("EXCLUDE_SCRATCH_PROGRESS"));
                assert!(!prompt.contains("EXCLUDE_RAW_TOOL_OUTPUT"));
                assert!(!prompt.contains("EXCLUDE_TOO_OLD"));
                Ok(json!({"suggestions":answer,"resolved":[]}).to_string())
            });
            assert_eq!(result, Ok(2));
            rt.finish_proactive_review(&occurrence, result);
        });
        let state = commander::host_call(&rt, "commander_state", &json!({})).unwrap();
        let cards = state["proactive_review"]["cards"].as_array().unwrap();
        assert_eq!(cards.len(), 2);
        assert_eq!(cards[0]["proof"]["at"], stamp - 100);
        assert_eq!(cards[0]["proof"]["thread"], "review-release");
        let notice = rt.schedule_notifications().pop().unwrap();
        assert_eq!(notice.session.as_deref(), Some("review-chief"));
        assert!(notice.body.contains("2 suggestion"));
        assert!(rt.manager_for(&target.id).is_none());
        assert!(rt.manager_for(&other.id).is_none());

        if let Some(path) = std::env::var_os("FREDDAI_REVIEW_UI_FIXTURE") {
            fs::write(path, state["proactive_review"].to_string()).unwrap();
        }

        let first = cards[0]["id"].as_str().unwrap();
        let explore = json!({"id":first,"action":"explore"});
        let result = commander::host_call(&rt, "commander_review_action", &explore).unwrap();
        let thread = result["thread"].as_str().unwrap();
        assert_ne!(thread, "review-chief");
        assert_eq!(
            commander::host_call(&rt, "commander_review_action", &explore).unwrap(),
            result
        );
        let db = rt.snapshot();
        let explored = db.sessions.iter().find(|s| s.id == thread).unwrap();
        assert_eq!(explored.project, chief.id);
        assert!(explored.options.restricted);
        assert!(explored.messages[0]
            .text
            .contains("freddai://thread/review-release"));
        assert!(explored.messages[0]
            .text
            .contains("copied the release checklist by hand again"));

        let create = json!({"id":first,"action":"create_task"});
        let receipt = commander::host_call(&rt, "commander_review_action", &create).unwrap();
        assert_eq!(
            commander::host_call(&rt, "commander_review_action", &create).unwrap(),
            receipt
        );
        let manager = rt.manager_for(&target.id).unwrap();
        let todos = commander::store_for(&rt, &manager)
            .unwrap()
            .todos()
            .unwrap();
        assert_eq!(todos.len(), 1);
        assert_eq!(todos[0].project.as_deref(), Some(target.id.as_str()));
        assert!(todos[0]
            .description
            .as_deref()
            .unwrap()
            .contains("freddai://thread/review-release"));
        assert!(rt.manager_for(&other.id).is_none());
        let second = cards[1]["id"].as_str().unwrap();
        commander::host_call(
            &rt,
            "commander_review_action",
            &json!({"id":second,"action":"dismiss"}),
        )
        .unwrap();
        rt.flush().unwrap();
        wait_for("offline explore settles", || {
            rt.session_brief(thread)
                .is_some_and(|s| s.status == "failed")
        });
        drop(rt);
        let rt = Runtime::open(root.join("state")).unwrap();
        let state = commander::host_call(&rt, "commander_state", &json!({})).unwrap();
        assert_eq!(state["proactive_review"]["cards"], json!([]));
        assert_eq!(
            commander::host_call(&rt, "commander_review_action", &create).unwrap(),
            receipt
        );

        let next = now() + 5_000;
        let again = next - 1;
        user_thread(
            &rt,
            "review-relay-again",
            &other.id,
            "failed",
            json!({
                "updated":again, "messages":[{"id":"owner","role":"user","at":again,"text":"staging health keeps failing"}]
            }),
        );
        let rerun = json!([{
            "project":other.id,"topic":"Staging health failures","noticed":"Staging still fails",
            "fix":"Diagnose the unresolved staging problem.","thread":"review-relay-again","message":"owner","quote":"staging health keeps failing"
        }]);
        assert_eq!(
            review::run_with(&rt, next, |_| Err("fixture disconnected".into())),
            Err("fixture disconnected".into())
        );
        let incomplete = commander::host_call(&rt, "commander_state", &json!({})).unwrap();
        assert_eq!(
            incomplete["proactive_review"]["incomplete"],
            "fixture disconnected"
        );
        assert_eq!(
            review::run_with(&rt, next, |prompt| {
                assert!(prompt.contains("review-relay-again"));
                assert!(prompt.contains("staging health failures"));
                assert!(!prompt.contains("The checklist was copied"));
                Ok(json!({"suggestions":rerun,"resolved":[]}).to_string())
            }),
            Ok(0)
        );
        assert_eq!(
            review::run_with(&rt, next + 1, |_| panic!("no new owner evidence")),
            Ok(0)
        );
        let before = rt.schedule_notifications().len();
        rt.scheduler_tick_with_review(|_, _, _, _| panic!("occurrence dispatched twice"));
        assert_eq!(rt.schedule_notifications().len(), before);
        assert!(
            commander::host_call(&rt, "commander_state", &json!({})).unwrap()["proactive_review"]
                ["incomplete"]
                .is_null()
        );
        drop(rt);
        cleanup(&root);
    }
    fn wait_for(what: &str, mut ok: impl FnMut() -> bool) {
        for _ in 0..100 {
            if ok() {
                return;
            }
            std::thread::sleep(Duration::from_millis(50));
        }
        panic!("timed out waiting for {what}");
    }
    #[test]
    fn manual_project_visibility_persists_and_survives_stale_editor_saves() {
        let root =
            std::env::temp_dir().join(format!("project-visibility-{}", uuid::Uuid::new_v4()));
        let work = root.join("work");
        fs::create_dir_all(&work).unwrap();
        let rt = Runtime::open(root.join("state")).unwrap();
        let project = rt
            .import_project(work.to_str().unwrap(), "#123456".into())
            .unwrap();
        assert!(!project.dashboard_hidden);
        crate::host::dispatch(
            &rt,
            "set_project_hidden",
            json!({"project":project.id,"hidden":true}),
        )
        .unwrap();
        rt.project(project.clone()).unwrap();
        assert!(rt.snapshot().projects[0].dashboard_hidden);
        drop(rt);
        let rt = Runtime::open(root.join("state")).unwrap();
        assert!(rt.snapshot().projects[0].dashboard_hidden);
        assert!(crate::host::dispatch(
            &rt,
            "set_project_hidden",
            json!({"project":project.id,"hidden":"false"})
        )
        .is_err());
        crate::host::dispatch(
            &rt,
            "set_project_hidden",
            json!({"project":project.id,"hidden":false}),
        )
        .unwrap();
        assert!(!rt.snapshot().projects[0].dashboard_hidden);
        let _ = fs::remove_dir_all(root);
    }
    fn move_fixture(tag: &str) -> (PathBuf, Runtime, Project, PathBuf) {
        let root = fs::canonicalize(std::env::temp_dir())
            .unwrap()
            .join(format!("project-move-{tag}-{}", uuid::Uuid::new_v4()));
        let a = root.join("a");
        fs::create_dir_all(a.join("sub")).unwrap();
        fs::write(a.join("file.txt"), "hello").unwrap();
        let rt = Runtime::open(root.join("state")).unwrap();
        let project = rt
            .import_project(a.to_str().unwrap(), "#123456".into())
            .unwrap();
        (root, rt, project, a)
    }
    fn dir_contains(dir: &Path, needle: &[u8]) -> bool {
        fs::read_dir(dir).into_iter().flatten().flatten().any(|e| {
            let p = e.path();
            if p.is_dir() {
                dir_contains(&p, needle)
            } else {
                fs::read(&p).is_ok_and(|b| b.windows(needle.len()).any(|w| w == needle))
            }
        })
    }
    fn push_session(
        rt: &Runtime,
        sid: &str,
        project: &str,
        status: &str,
        working_dir: Option<&str>,
    ) {
        let mut s: Session = serde_json::from_value(json!({"id":sid,"project":project,"account":"a","title":"T","status":status,"updated":1,"provider_id":"saved","messages":[],"pending":null,"error":null})).unwrap();
        s.working_dir = working_dir.map(str::to_string);
        rt.0.lock().unwrap().db.sessions.push(s);
    }
    #[test]
    fn project_folder_move_renames_folder_and_applies_other_edits() {
        let (root, rt, project, a) = move_fixture("move");
        let b = root.join("b");
        let home = root.join("claude-home");
        let (old_s, new_s) = (
            a.to_str().unwrap().to_string(),
            b.to_str().unwrap().to_string(),
        );
        let key_dir = home
            .join("projects")
            .join(crate::project_move::claude_project_key(&old_s));
        fs::create_dir_all(&key_dir).unwrap();
        fs::write(key_dir.join("x.jsonl"), "x").unwrap();
        fs::write(
            home.join(".claude.json"),
            json!({"projects":{old_s.clone():{"trust":true}}}).to_string(),
        )
        .unwrap();
        rt.0.lock().unwrap().db.accounts.push(Account {
            id: "acct".into(),
            name: "A".into(),
            provider: "claude".into(),
            color: "#000".into(),
            config_home: Some(home.clone()),
            claude_default_config: false,
        });
        let sibling = format!("{old_s}-other/x");
        push_session(
            &rt,
            "s1",
            &project.id,
            "done",
            Some(&format!("{old_s}/sub")),
        );
        push_session(&rt, "s2", &project.id, "done", Some(&sibling));
        let mut edited = project.clone();
        edited.name = "Renamed".into();
        edited.path = format!("{new_s}/");
        edited.move_from = Some(old_s.clone());
        edited.dev_server = Some(DevServer {
            command: "npm run dev".into(),
            cwd: Some(format!("{old_s}/sub")),
            port: 4321,
            path: None,
        });
        let saved = rt.project(edited).unwrap();
        assert!(saved.move_warnings.is_empty(), "{:?}", saved.move_warnings);
        assert!(!a.exists());
        assert_eq!(fs::read_to_string(b.join("file.txt")).unwrap(), "hello");
        assert_eq!(saved.id, project.id);
        assert_eq!(saved.path, new_s);
        assert_eq!(saved.name, "Renamed");
        assert_eq!(
            saved.dev_server.unwrap().cwd.unwrap(),
            format!("{new_s}/sub")
        );
        let snap = rt.snapshot();
        assert_eq!(snap.projects[0].path, new_s);
        assert!(snap.projects[0].move_warnings.is_empty());
        assert!(!serde_json::to_value(&snap.projects[0])
            .unwrap()
            .as_object()
            .unwrap()
            .contains_key("move_warnings"));
        assert!(snap.projects[0].move_from.is_none() && saved.move_from.is_none());
        assert!(!dir_contains(&root.join("state"), b"move_from"));
        let wd = |id: &str| {
            snap.sessions
                .iter()
                .find(|s| s.id == id)
                .unwrap()
                .working_dir
                .clone()
                .unwrap()
        };
        assert_eq!(wd("s1"), format!("{new_s}/sub"));
        assert_eq!(wd("s2"), sibling);
        assert_eq!(
            fs::read_to_string(
                home.join("projects")
                    .join(crate::project_move::claude_project_key(&new_s))
                    .join("x.jsonl")
            )
            .unwrap(),
            "x"
        );
        let cj: Value =
            serde_json::from_str(&fs::read_to_string(home.join(".claude.json")).unwrap()).unwrap();
        assert_eq!(cj["projects"][new_s.as_str()]["trust"], true);
        assert!(cj["projects"].get(old_s.as_str()).is_none());
        drop(rt);
        let rt = Runtime::open(root.join("state")).unwrap();
        assert_eq!(rt.snapshot().projects[0].path, new_s);
        let _ = fs::remove_dir_all(root);
    }
    #[test]
    fn project_folder_repoint_only_updates_the_record() {
        let (root, rt, project, a) = move_fixture("repoint");
        let b = root.join("b");
        fs::rename(&a, &b).unwrap();
        push_session(
            &rt,
            "s1",
            &project.id,
            "done",
            Some(&format!("{}/sub", a.display())),
        );
        let mut edited = project.clone();
        edited.path = b.to_str().unwrap().into();
        edited.move_from = Some(a.to_str().unwrap().into());
        let saved = rt.project(edited).unwrap();
        assert_eq!(saved.path, b.to_str().unwrap());
        assert_eq!(fs::read_to_string(b.join("file.txt")).unwrap(), "hello");
        assert_eq!(
            rt.snapshot().sessions[0].working_dir.as_deref(),
            Some(format!("{}/sub", b.display()).as_str())
        );
        let _ = fs::remove_dir_all(root);
    }
    #[test]
    fn project_folder_repoint_rebases_stale_dev_server_cwd() {
        let (root, rt, project, a) = move_fixture("repoint-dev");
        fs::create_dir_all(a.join("web")).unwrap();
        let b = root.join("b");
        let old_s = a.to_str().unwrap().to_string();
        fs::rename(&a, &b).unwrap();
        let mut edited = project.clone();
        edited.path = b.to_str().unwrap().into();
        edited.move_from = Some(old_s.clone());
        edited.dev_server = Some(DevServer {
            command: "npm run dev".into(),
            cwd: Some(format!("{old_s}/web")),
            port: 4321,
            path: None,
        });
        let saved = rt.project(edited).unwrap();
        assert_eq!(saved.path, b.to_str().unwrap());
        assert_eq!(
            saved.dev_server.unwrap().cwd.unwrap(),
            format!("{}/web", b.display())
        );
        let _ = fs::remove_dir_all(root);
    }
    #[test]
    fn project_folder_move_rebases_dev_server_cwd() {
        let (root, rt, project, a) = move_fixture("move-dev");
        fs::create_dir_all(a.join("web")).unwrap();
        let b = root.join("b");
        let old_s = a.to_str().unwrap().to_string();
        let mut edited = project.clone();
        edited.path = b.to_str().unwrap().into();
        edited.move_from = Some(old_s.clone());
        edited.dev_server = Some(DevServer {
            command: "npm run dev".into(),
            cwd: Some(format!("{old_s}/web")),
            port: 4321,
            path: None,
        });
        let saved = rt.project(edited).unwrap();
        assert!(!a.exists());
        assert!(b.join("web").is_dir());
        assert_eq!(
            saved.dev_server.unwrap().cwd.unwrap(),
            format!("{}/web", b.display())
        );
        let _ = fs::remove_dir_all(root);
    }
    #[test]
    fn project_folder_unchanged_path_is_a_no_op() {
        let (root, rt, project, a) = move_fixture("noop");
        for spelling in [format!("{}/", a.display()), a.display().to_string()] {
            let mut edited = project.clone();
            edited.path = spelling;
            edited.name = "Same folder".into();
            let saved = rt.project(edited).unwrap();
            assert_eq!(saved.path, a.to_str().unwrap());
            assert!(saved.move_warnings.is_empty());
        }
        assert!(a.join("file.txt").exists());
        let _ = fs::remove_dir_all(root);
    }
    #[test]
    fn project_folder_move_rejections_touch_nothing() {
        let (root, rt, project, a) = move_fixture("reject");
        let other_dir = root.join("other");
        fs::create_dir_all(&other_dir).unwrap();
        let other = rt
            .import_project(other_dir.to_str().unwrap(), "#654321".into())
            .unwrap();
        let try_path = |path: String| {
            let mut e = project.clone();
            e.path = path;
            e.move_from = Some(a.display().to_string());
            rt.project(e)
        };
        assert_eq!(
            try_path(other_dir.display().to_string())
                .err()
                .expect("should be rejected"),
            "This folder already has a project."
        );
        assert!(try_path(a.join("sub").join("inner").display().to_string())
            .err()
            .expect("should be rejected")
            .contains("inside"));
        assert!(try_path(root.display().to_string())
            .err()
            .expect("should be rejected")
            .contains("inside"));
        assert!(
            try_path(root.join("missing-parent").join("b").display().to_string())
                .err()
                .expect("should be rejected")
                .contains("does not exist")
        );
        assert!(try_path("relative".into())
            .err()
            .expect("should be rejected")
            .contains("full path"));
        push_session(&rt, "busy", &project.id, "running", None);
        assert_eq!(
            try_path(root.join("b").display().to_string())
                .err()
                .expect("should be rejected"),
            "Stop the running threads in this project before moving its folder."
        );
        rt.0.lock().unwrap().db.sessions.clear();
        // Master Chief and project managers are never movable.
        let chief = rt
            .ensure_commander_project(&other_dir, "Master Chief", "#000")
            .unwrap();
        assert_eq!(chief.id, other.id);
        let mut c = chief.clone();
        c.path = root.join("c").display().to_string();
        c.move_from = Some(other_dir.display().to_string());
        assert!(rt
            .project(c)
            .err()
            .expect("should be rejected")
            .contains("managed by Freddai"));
        // A manager project living inside the folder blocks the move.
        {
            let mut i = rt.0.lock().unwrap();
            let mut m = i.db.projects[0].clone();
            m.id = "mgr".into();
            m.kind = Some(crate::commander::MANAGER_KIND.into());
            m.path = a.join("sub").display().to_string();
            i.db.projects.push(m);
        }
        assert!(try_path(root.join("b").display().to_string())
            .err()
            .expect("should be rejected")
            .contains("project manager"));
        assert!(a.join("file.txt").exists());
        assert!(!root.join("b").exists());
        let _ = fs::remove_dir_all(root);
    }
    const STALE_MSG: &str =
        "This project's folder was changed somewhere else. Close this editor and open it again.";
    #[test]
    fn project_folder_change_requires_a_matching_move_from() {
        let (root, rt, project, a) = move_fixture("move-from");
        let b = root.join("b");
        let (a_s, b_s) = (
            a.to_str().unwrap().to_string(),
            b.to_str().unwrap().to_string(),
        );
        // No move_from: rejected, nothing changes.
        let mut e = project.clone();
        e.path = b_s.clone();
        assert_eq!(rt.project(e).err().expect("rejected"), STALE_MSG);
        assert!(a.join("file.txt").exists() && !b.exists());
        // Wrong move_from: rejected.
        let mut e = project.clone();
        e.path = b_s.clone();
        e.move_from = Some(root.join("elsewhere").display().to_string());
        assert_eq!(rt.project(e).err().expect("rejected"), STALE_MSG);
        assert!(a.join("file.txt").exists() && !b.exists());
        // Correct move_from (trailing slash tolerated): moves.
        let mut e = project.clone();
        e.path = b_s.clone();
        e.move_from = Some(format!("{a_s}/"));
        let saved = rt.project(e).unwrap();
        assert!(saved.move_from.is_none());
        assert!(b.join("file.txt").exists() && !a.exists());
        assert!(!dir_contains(&root.join("state"), b"move_from"));
        // A stale editor still holding the old path saves an unrelated edit: rejected, folder stays at b.
        let mut stale = project.clone();
        stale.name = "Edited".into();
        assert_eq!(rt.project(stale).err().expect("rejected"), STALE_MSG);
        assert!(b.join("file.txt").exists() && !a.exists());
        assert_eq!(rt.snapshot().projects[0].path, b_s);
        assert_eq!(rt.snapshot().projects[0].name, project.name);
        let _ = fs::remove_dir_all(root);
    }
    #[test]
    fn project_folder_repoint_is_rejected_when_old_folder_still_exists() {
        let (root, rt, project, a) = move_fixture("both-exist");
        let b = root.join("b");
        fs::create_dir_all(&b).unwrap();
        let home = root.join("claude-home");
        let key_dir = home
            .join("projects")
            .join(crate::project_move::claude_project_key(a.to_str().unwrap()));
        fs::create_dir_all(&key_dir).unwrap();
        fs::write(key_dir.join("x.jsonl"), "x").unwrap();
        rt.0.lock().unwrap().db.accounts.push(Account {
            id: "acct".into(),
            name: "A".into(),
            provider: "claude".into(),
            color: "#000".into(),
            config_home: Some(home.clone()),
            claude_default_config: false,
        });
        let mut e = project.clone();
        e.path = b.display().to_string();
        e.move_from = Some(a.display().to_string());
        let err = rt.project(e).err().expect("rejected");
        assert!(err.starts_with("Both folders exist."), "{err}");
        assert!(a.join("file.txt").exists() && b.is_dir());
        assert_eq!(fs::read_to_string(key_dir.join("x.jsonl")).unwrap(), "x");
        assert_eq!(rt.snapshot().projects[0].path, a.to_str().unwrap());
        let _ = fs::remove_dir_all(root);
    }
    #[test]
    fn project_folder_case_only_rename_changes_the_on_disk_name() {
        let root = fs::canonicalize(std::env::temp_dir())
            .unwrap()
            .join(format!("project-case-{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(root.join("Probe")).unwrap();
        let insensitive = root.join("probe").exists();
        if !insensitive {
            let _ = fs::remove_dir_all(&root);
            eprintln!("skipped: case-sensitive filesystem");
            return;
        }
        let old = root.join("Tally");
        fs::create_dir_all(&old).unwrap();
        fs::write(old.join("file.txt"), "hello").unwrap();
        let rt = Runtime::open(root.join("state")).unwrap();
        let project = rt
            .import_project(old.to_str().unwrap(), "#123456".into())
            .unwrap();
        let home = root.join("claude-home");
        let (old_s, new_s) = (
            old.to_str().unwrap().to_string(),
            root.join("tally").to_str().unwrap().to_string(),
        );
        let old_key = home
            .join("projects")
            .join(crate::project_move::claude_project_key(&old_s));
        fs::create_dir_all(&old_key).unwrap();
        fs::write(old_key.join("x.jsonl"), "x").unwrap();
        rt.0.lock().unwrap().db.accounts.push(Account {
            id: "acct".into(),
            name: "A".into(),
            provider: "claude".into(),
            color: "#000".into(),
            config_home: Some(home.clone()),
            claude_default_config: false,
        });
        // Without move_from it is rejected.
        let mut e = project.clone();
        e.path = new_s.clone();
        assert_eq!(rt.project(e).err().expect("rejected"), STALE_MSG);
        let mut e = project.clone();
        e.path = new_s.clone();
        e.move_from = Some(old_s.clone());
        let saved = rt.project(e).unwrap();
        assert!(saved.move_warnings.is_empty(), "{:?}", saved.move_warnings);
        assert!(saved.path.ends_with("tally"), "{}", saved.path);
        let names = |d: &Path| {
            fs::read_dir(d)
                .unwrap()
                .flatten()
                .map(|e| e.file_name().to_string_lossy().into_owned())
                .collect::<Vec<_>>()
        };
        let top = names(&root);
        assert!(
            top.contains(&"tally".to_string()) && !top.contains(&"Tally".to_string()),
            "{top:?}"
        );
        assert_eq!(
            fs::read_to_string(root.join("tally").join("file.txt")).unwrap(),
            "hello"
        );
        let keys = names(&home.join("projects"));
        let new_key = crate::project_move::claude_project_key(&new_s);
        assert_eq!(keys, vec![new_key.clone()], "{keys:?}");
        assert_eq!(
            fs::read_to_string(home.join("projects").join(&new_key).join("x.jsonl")).unwrap(),
            "x"
        );
        assert_eq!(rt.snapshot().projects[0].path, saved.path);
        let _ = fs::remove_dir_all(root);
    }
    #[test]
    fn manual_project_pin_persists_and_survives_stale_editor_saves() {
        let root = std::env::temp_dir().join(format!("project-pin-{}", uuid::Uuid::new_v4()));
        let work = root.join("work");
        fs::create_dir_all(&work).unwrap();
        let rt = Runtime::open(root.join("state")).unwrap();
        let project = rt
            .import_project(work.to_str().unwrap(), "#123456".into())
            .unwrap();
        assert!(!project.dashboard_pinned);
        crate::host::dispatch(
            &rt,
            "set_project_pinned",
            json!({"project":project.id,"pinned":true}),
        )
        .unwrap();
        rt.project(project.clone()).unwrap();
        assert!(rt.snapshot().projects[0].dashboard_pinned);
        drop(rt);
        let rt = Runtime::open(root.join("state")).unwrap();
        assert!(rt.snapshot().projects[0].dashboard_pinned);
        assert!(crate::host::dispatch(
            &rt,
            "set_project_pinned",
            json!({"project":project.id,"pinned":"false"})
        )
        .is_err());
        assert!(
            crate::host::dispatch(&rt, "set_project_pinned", json!({"project":project.id}))
                .is_err()
        );
        assert!(crate::host::dispatch(
            &rt,
            "set_project_pinned",
            json!({"project":"no-such-project","pinned":true})
        )
        .is_err());
        crate::host::dispatch(
            &rt,
            "set_project_pinned",
            json!({"project":project.id,"pinned":false}),
        )
        .unwrap();
        assert!(!rt.snapshot().projects[0].dashboard_pinned);
        let mut old = serde_json::to_value(&rt.snapshot().projects[0]).unwrap();
        old.as_object_mut().unwrap().remove("dashboard_pinned");
        let loaded: Project = serde_json::from_value(old).unwrap();
        assert!(!loaded.dashboard_pinned);
        let _ = fs::remove_dir_all(root);
    }
    #[test]
    fn ensure_commander_is_idempotent_sorted_first_and_undeletable() {
        let (root, rt, target, commander) = commander_fixture();
        let again = rt.ensure_commander_at(&root.join("Commander")).unwrap();
        assert_eq!(again.id, commander.id);
        let projects = rt.snapshot().projects;
        assert_eq!(projects.len(), 2);
        assert_eq!(projects[0].id, commander.id);
        assert_eq!(projects[0].kind.as_deref(), Some("commander"));
        assert_eq!(projects[0].name, "Master Chief");
        assert!(rt
            .assert_project_deletable(&commander.id)
            .unwrap_err()
            .contains("cannot be deleted"));
        assert!(rt.assert_project_deletable(&target.id).is_ok());
        // A stale client save cannot drop the marker or the objective.
        rt.update_project(&target.id, |p| p.objective = Some("Ship it".into()))
            .unwrap();
        let mut stale = commander.clone();
        stale.kind = None;
        stale.name = "Chief".into();
        rt.project(stale).unwrap();
        assert!(rt.commander_project().is_some());
        rt.project(Project {
            objective: None,
            ..target.clone()
        })
        .unwrap();
        assert_eq!(
            rt.snapshot()
                .projects
                .iter()
                .find(|p| p.id == target.id)
                .unwrap()
                .objective
                .as_deref(),
            Some("Ship it")
        );
        // Old workspace.json files without the new fields still load.
        let old: Project = serde_json::from_value(json!({"id":"x","name":"X","path":"/x","color":"c","policy":"inherit","account":null,"last":null})).unwrap();
        assert!(old.kind.is_none() && old.objective.is_none() && old.model.is_none());
        let _ = fs::remove_dir_all(root);
    }
    #[test]
    fn manager_avatar_is_validated_persisted_and_survives_stale_saves() {
        let (root, rt, target, _commander) = commander_fixture();
        let avatar = |rt: &Runtime| {
            rt.snapshot()
                .projects
                .iter()
                .find(|p| p.id == target.id)
                .unwrap()
                .manager_avatar
                .clone()
        };
        let set = |rt: &Runtime, v: Value| {
            crate::commander::host_call(
                rt,
                "project_manager_avatar_set",
                &json!({"project": target.id, "avatar": v}),
            )
        };
        assert!(avatar(&rt).is_none());
        set(&rt, json!({"style":"pixel","fur":"cocoa","shape":"pip"})).unwrap();
        assert_eq!(
            avatar(&rt),
            Some(ManagerAvatar {
                style: "pixel".into(),
                fur: Some("cocoa".into()),
                shape: None,
                color: None
            })
        );
        // A stale client save cannot drop the avatar.
        rt.project(Project {
            manager_avatar: None,
            ..target.clone()
        })
        .unwrap();
        assert_eq!(avatar(&rt).unwrap().fur.as_deref(), Some("cocoa"));
        // Persisted: a fresh Runtime over the same state dir reads it back.
        drop(rt);
        let reopened = Runtime::open(root.join("state")).unwrap();
        assert_eq!(avatar(&reopened).unwrap().fur.as_deref(), Some("cocoa"));
        // Invalid values are rejected naming the field, and leave the stored avatar alone.
        let bad_fur = set(&reopened, json!({"style":"pixel","fur":"neon"})).unwrap_err();
        assert!(
            bad_fur.contains("fur") && bad_fur.contains("neon"),
            "{bad_fur}"
        );
        assert!(set(
            &reopened,
            json!({"style":"soft","shape":"wedge","color":"sky"})
        )
        .unwrap_err()
        .contains("shape"));
        assert!(set(
            &reopened,
            json!({"style":"soft","shape":"pip","color":"red"})
        )
        .unwrap_err()
        .contains("color"));
        assert!(set(&reopened, json!({"style":"rive"}))
            .unwrap_err()
            .contains("style"));
        assert_eq!(avatar(&reopened).unwrap().fur.as_deref(), Some("cocoa"));
        set(
            &reopened,
            json!({"style":"soft","shape":"bloom","color":"rose"}),
        )
        .unwrap();
        assert_eq!(avatar(&reopened).unwrap().shape.as_deref(), Some("bloom"));
        set(&reopened, json!({"style":"letter"})).unwrap();
        assert!(avatar(&reopened).is_none());
        // Old projects without the field load, and an unset field is not serialized.
        let old: Project = serde_json::from_value(json!({"id":"x","name":"X","path":"/x","color":"c","policy":"inherit","account":null,"last":null})).unwrap();
        assert!(old.manager_avatar.is_none());
        assert!(serde_json::to_value(&old)
            .unwrap()
            .get("manager_avatar")
            .is_none());
        let _ = fs::remove_dir_all(root);
    }
    #[test]
    fn email_accounts_are_normalised_and_an_omitted_key_never_clears_them() {
        let (root, rt, target, commander) = commander_fixture();
        let stored = |rt: &Runtime| {
            rt.snapshot()
                .projects
                .iter()
                .find(|p| p.id == target.id)
                .unwrap()
                .email_accounts
                .clone()
        };
        let mut raw = serde_json::to_value(&target).unwrap();
        raw["email_accounts"] = json!([" A@X.com ", "a@x.com", "", "b@x.com"]);
        rt.project_from_json(&raw).unwrap();
        assert_eq!(stored(&rt), vec!["a@x.com", "b@x.com"]);
        // An older client omits the key: the stored list stays.
        raw.as_object_mut().unwrap().remove("email_accounts");
        raw["name"] = json!("Renamed");
        let saved = rt.project_from_json(&raw).unwrap();
        assert_eq!(
            (saved.name.as_str(), stored(&rt)),
            ("Renamed", vec!["a@x.com".to_owned(), "b@x.com".to_owned()])
        );
        assert_eq!(saved.email_accounts, stored(&rt));
        // An explicit empty array clears.
        raw["email_accounts"] = json!([]);
        rt.project_from_json(&raw).unwrap();
        assert!(stored(&rt).is_empty());
        // The narrow setter normalises, returns the project, and refuses chiefs and unknown ids.
        let updated = rt
            .update_project_email_accounts(&target.id, &["Z@X.com".into(), "z@x.com ".into()])
            .unwrap();
        assert_eq!(
            (updated.id.as_str(), updated.email_accounts.clone()),
            (target.id.as_str(), vec!["z@x.com".to_owned()])
        );
        assert!(rt
            .update_project_email_accounts(&commander.id, &["z@x.com".into()])
            .err()
            .unwrap()
            .contains("Master Chief"));
        assert!(rt.update_project_email_accounts("nope", &[]).is_err());
        // Saving the chief project through the generic path cannot assign mail either.
        let mut chief = serde_json::to_value(rt.commander_project().unwrap()).unwrap();
        chief["email_accounts"] = json!(["z@x.com"]);
        assert!(rt
            .project_from_json(&chief)
            .err()
            .unwrap()
            .contains("Master Chief"));
        chief.as_object_mut().unwrap().remove("email_accounts");
        rt.project_from_json(&chief).unwrap();
        assert!(rt.commander_project().unwrap().email_accounts.is_empty());
        let _ = fs::remove_dir_all(root);
    }
    #[test]
    fn workspace_email_accounts_survive_patches_that_omit_them() {
        let (root, rt, _target, _commander) = commander_fixture();
        let ws = |emails: Option<Value>| {
            let mut w = json!({"id":"w","name":"Work","color":"#112233","projects":[]});
            if let Some(e) = emails {
                w["email_accounts"] = e;
            }
            w
        };
        let stored = |rt: &Runtime| {
            rt.snapshot().preferences.workspaces[0]
                .email_accounts
                .clone()
        };
        rt.preferences_patch(json!({"workspaces":[ws(Some(json!([" A@x.com ","a@x.com"])))]}))
            .unwrap();
        assert_eq!(stored(&rt), vec!["a@x.com"]);
        rt.preferences_patch(json!({"workspaces":[ws(None)]}))
            .unwrap();
        assert_eq!(stored(&rt), vec!["a@x.com"]);
        rt.preferences_patch(json!({"workspaces":[ws(Some(json!([])))]}))
            .unwrap();
        assert!(stored(&rt).is_empty());
        // The companion's re-serialised workspaces drop the key again when the phone omitted it.
        let typed: Vec<Workspace> =
            serde_json::from_value(json!([ws(None), ws(Some(json!(["q@x.com"])))])).unwrap();
        let patch =
            workspaces_patch_value(&json!([ws(None), ws(Some(json!(["q@x.com"])))]), &typed);
        assert!(patch[0].get("email_accounts").is_none());
        assert_eq!(patch[1]["email_accounts"], json!(["q@x.com"]));
        let _ = fs::remove_dir_all(root);
    }
    #[test]
    fn ship_prompt_is_trimmed_blank_clears_and_custom_round_trips() {
        let (root, rt, target, _commander) = commander_fixture();
        let saved = |rt: &Runtime| {
            rt.snapshot()
                .projects
                .iter()
                .find(|p| p.id == target.id)
                .unwrap()
                .ship_prompt
                .clone()
        };
        rt.project(Project {
            ship_prompt: Some("Ship it\n\nDo X".into()),
            ..target.clone()
        })
        .unwrap();
        assert_eq!(saved(&rt).as_deref(), Some("Ship it\n\nDo X"));
        rt.project(Project {
            ship_prompt: Some("  ".into()),
            ..target.clone()
        })
        .unwrap();
        assert_eq!(saved(&rt), None);
        let _ = fs::remove_dir_all(root);
    }
    #[test]
    fn commander_queue_revalidates_old_mixed_review_batches() {
        let root =
            std::env::temp_dir().join(format!("commander-queue-scope-{}", uuid::Uuid::new_v4()));
        let rt = Runtime::open(root.join("state")).unwrap();
        let commander = rt.ensure_commander_at(&root.join("Commander")).unwrap();
        for (id, project, origin) in [
            ("chief", commander.id.as_str(), Value::Null),
            ("manual", "work", Value::Null),
            (
                "delegated",
                "work",
                json!({"kind":"commander","thread":"chief"}),
            ),
        ] {
            rt.0.lock().unwrap().db.sessions.push(serde_json::from_value(json!({"id":id,"project":project,"account":"unused","title":id,"status":"done","updated":1,"messages":[],"pending":null,"error":null,"origin":origin})).unwrap());
        }
        let input = |id: &str, prompt: &str| QueuedMessage {
            id: id.into(),
            prompt: prompt.into(),
            options: LaunchOptions {
                request_id: Some(id.into()),
                ..Default::default()
            },
        };
        rt.0.lock().unwrap().db.queues.push(ThreadQueue {
            pause_reason: None,
            session: "chief".into(),
            paused: true,
            error: None,
            messages: vec![
                input("user-message", "Please search manual work"),
                input(
                    "commander-wake-batch-old",
                    "Delegated notice (not a user message): these threads finished.
- manual (thread manual): done
- delegated (thread delegated): done",
                ),
                input(
                    "commander-wake-batch-unrelated",
                    "Delegated notice (not a user message): these threads finished.
- manual (thread manual): done",
                ),
            ],
        });
        rt.queue_tick();
        let q = rt.snapshot().queues.remove(0);
        assert!(q.paused);
        assert_eq!(q.messages.len(), 2);
        assert_eq!(q.messages[0].prompt, "Please search manual work");
        assert!(q.messages[1].prompt.contains("(thread delegated)"));
        assert!(!q.messages[1].prompt.contains("(thread manual)"));
        cleanup(&root);
    }
    #[test]
    fn commander_monitoring_ignores_other_threads_even_when_linked() {
        let root = std::env::temp_dir().join(format!("commander-scope-{}", uuid::Uuid::new_v4()));
        let rt = Runtime::open(root.join("state")).unwrap();
        let commander = rt.ensure_commander_at(&root.join("Commander")).unwrap();
        let store = crate::commander::store(&rt).unwrap();
        for (id, origin) in [
            ("manual", Value::Null),
            ("scheduled", json!({"kind":"schedule"})),
            ("delegated", json!({"kind":"commander","thread":"chief"})),
        ] {
            rt.0.lock().unwrap().db.sessions.push(serde_json::from_value(json!({
                "id":id,"project":"work","account":"unused","title":format!("Title-{id}"),
                "status":"done","updated":1,"provider_id":null,"messages":[],"pending":null,"error":null,"origin":origin
            })).unwrap());
            store
                .todo_save(
                    &json!({"title":id,"thread":id,"status":"in_progress"}),
                    "user",
                )
                .unwrap();
            crate::commander::on_turn_finished(&rt, id);
        }
        let notices = crate::commander_autonomy::pending_completions(&store);
        assert_eq!(notices.len(), 1);
        assert_eq!(notices[0].id, "delegated");
        assert_eq!(
            store.todo_for_thread("manual").unwrap().unwrap().status,
            "in_progress"
        );
        assert_eq!(
            store.todo_for_thread("scheduled").unwrap().unwrap().status,
            "in_progress"
        );
        // Default review policy is auto: a finished delegated thread awaits Master Chief's review instead of the user's tick.
        let delegated = store.todo_for_thread("delegated").unwrap().unwrap();
        assert_eq!(delegated.status, "in_progress");
        assert!(delegated.review_requested_at.is_some());
        crate::commander_profile::before_launch(&rt, &commander).unwrap();
        let prompt = fs::read_to_string(Path::new(&commander.path).join("AGENTS.md")).unwrap();
        assert!(prompt.contains("Title-delegated"));
        assert!(!prompt.contains("Title-manual"));
        assert!(!prompt.contains("Title-scheduled"));
        // Explicit discovery is still allowed and never changes origin.
        let listed = crate::mcp::dispatch(
            &rt,
            "freddai_list_threads",
            json!({"project":"work"}),
            &crate::mcp::Context {
                project: Some(commander.id),
                thread: None,
            },
        )
        .unwrap();
        assert!(listed.to_string().contains("Title-manual"));
        assert!(rt.session_brief("manual").unwrap().origin.is_none());
        cleanup(&root);
    }
    #[test]
    fn message_origin_marks_host_composed_prompts_and_old_records_still_load() {
        let host = |o: LaunchOptions| launch_origin(&o);
        assert_eq!(host(LaunchOptions::default()), ORIGIN_USER);
        assert_eq!(
            host(LaunchOptions {
                request_id: Some("phone:abc".into()),
                ..Default::default()
            }),
            ORIGIN_USER
        );
        assert_eq!(
            host(LaunchOptions {
                scheduled: true,
                ..Default::default()
            }),
            ORIGIN_HOST
        );
        assert_eq!(
            host(LaunchOptions {
                host_composed: true,
                ..Default::default()
            }),
            ORIGIN_HOST
        );
        assert_eq!(
            host(LaunchOptions {
                restricted: true,
                ..Default::default()
            }),
            ORIGIN_HOST
        );
        for id in [
            "commander-wake-1",
            "gtrigger-t-1",
            "schedule-x",
            "heartbeat-1",
        ] {
            assert_eq!(
                host(LaunchOptions {
                    request_id: Some(id.into()),
                    ..Default::default()
                }),
                ORIGIN_HOST,
                "{id}"
            );
        }
        let old: Message =
            serde_json::from_str(r#"{"id":"u1","role":"user","text":"hi"}"#).unwrap();
        assert!(
            old.origin.is_none() && message_is_owner(&old.role, &old.id, old.origin.as_deref())
        );
        let stamped = Message {
            origin: Some(ORIGIN_HOST.into()),
            ..old.clone()
        };
        assert!(serde_json::to_string(&stamped)
            .unwrap()
            .contains("\"origin\":\"host\""));
        assert!(!serde_json::to_string(&old).unwrap().contains("origin"));
    }
    #[test]
    fn commander_tools_gate_hold_approve_link_and_wake_offline() {
        use crate::mcp::{dispatch, tools_for, Context};
        let (root, rt, target, commander) = commander_fixture();
        rt.0.lock().unwrap().db.sessions.push(serde_json::from_value(json!({"id":"chief","project":commander.id,"account":"a","title":"Chief","status":"done","updated":1,"provider_id":"saved","messages":[],"pending":null,"error":null})).unwrap());
        let chief = Context {
            project: Some(commander.id.clone()),
            thread: Some("chief".into()),
        };
        let other = Context {
            project: Some(target.id.clone()),
            thread: None,
        };
        // Tool visibility: only the Commander project sees the extra tools.
        let base = tools_for(false);
        let commander_only: Vec<String> = crate::commander::tool_specs()
            .iter()
            .map(|t| t["name"].as_str().unwrap().to_owned())
            .collect();
        assert!(base
            .iter()
            .all(|t| !commander_only.contains(&t["name"].as_str().unwrap().to_owned())));
        assert_eq!(tools_for(true).len(), base.len() + commander_only.len());
        assert!(
            !crate::mcp::is_commander_context(&rt, &other)
                && crate::mcp::is_commander_context(&rt, &chief)
        );
        assert!(dispatch(&rt, "freddai_todo_list", json!({}), &other)
            .unwrap_err()
            .contains("Unknown"));
        // Internal tools run directly and the objective is visible to everyone.
        let todo = dispatch(
            &rt,
            "freddai_todo_add",
            json!({"title":"Pricing page","project":target.id}),
            &chief,
        )
        .unwrap();
        assert_eq!(todo["ok"], true);
        rt.update_project(&target.id, |p| p.objective = Some("Marketing site".into()))
            .unwrap();
        assert_eq!(
            dispatch(&rt, "freddai_list_projects", json!({}), &other).unwrap()["projects"][1]
                ["objective"],
            "Marketing site"
        );
        // The outward tool is held, not executed.
        let held = dispatch(
            &rt,
            "freddai_start_task",
            json!({"project":target.id,"prompt":"Build the page","request_id":"r1"}),
            &chief,
        )
        .unwrap();
        assert_eq!(held["held"], true);
        assert!(
            rt.snapshot().sessions.iter().all(|s| s.id == "chief"),
            "nothing started yet"
        );
        let pid = held["proposal_id"].as_str().unwrap().to_string();
        // A retry returns the same card; delegating to itself is refused with ok:false.
        assert_eq!(
            dispatch(
                &rt,
                "freddai_start_task",
                json!({"project":target.id,"prompt":"Build the page","request_id":"r1"}),
                &chief
            )
            .unwrap()["proposal_id"],
            pid.as_str()
        );
        let selfie = dispatch(
            &rt,
            "freddai_start_task",
            json!({"project":commander.id,"prompt":"x","request_id":"r2"}),
            &chief,
        )
        .unwrap();
        assert_eq!(selfie["ok"], false);
        // Enabling a schedule is held; saving it paused is not.
        let propose = dispatch(&rt, "freddai_propose", json!({"tool":"freddai_start_task","arguments":{"project":target.id,"prompt":"Second","request_id":"r3","todo_id":todo["todo"]["id"]},"summary":"Start the second task"}), &chief).unwrap();
        assert_eq!(propose["held"], true);
        let pending = crate::commander::store(&rt).unwrap().proposals().unwrap();
        assert_eq!(pending.iter().filter(|p| p.status == "pending").count(), 2);
        // Approve the first with an edited prompt: replays the exact call, sets origin, links an auto to-do.
        let approved =
            crate::commander::respond(&rt, &pid, true, Some("Build the pricing page")).unwrap();
        assert_eq!(approved.status, "approved", "{:?}", approved.error);
        let thread = approved.thread.clone().unwrap();
        let session = rt
            .snapshot()
            .sessions
            .into_iter()
            .find(|s| s.id == thread)
            .unwrap();
        assert_eq!(
            session.origin,
            Some(Origin {
                kind: "commander".into(),
                thread: Some("chief".into())
            })
        );
        assert_eq!(
            session.messages[0].text.as_str(),
            crate::commander::with_status_card_instruction("Build the pricing page")
        );
        assert_eq!(
            session.messages[0]
                .text
                .matches(crate::commander::STATUS_CARD_INSTRUCTION)
                .count(),
            1
        );
        assert_eq!(session.options.permission_mode, Some(PermissionMode::Ask));
        assert!(crate::commander::respond(&rt, &pid, true, None)
            .unwrap_err()
            .contains("already approved"));
        let store = crate::commander::store(&rt).unwrap();
        let linked = store.todo_for_thread(&thread).unwrap().unwrap();
        assert_eq!(linked.owner, "thread");
        // The offline turn fails: the to-do needs review and the completion is recorded for a coalesced
        // notice; no message is queued immediately.
        wait_for("completion recorded", || {
            store
                .todo_for_thread(&thread)
                .unwrap()
                .is_some_and(|t| t.status == "needs_review")
                && crate::commander_autonomy::pending_completions(&store)
                    .iter()
                    .any(|c| c.id == thread)
        });
        assert!(rt
            .snapshot()
            .sessions
            .iter()
            .find(|s| s.id == "chief")
            .unwrap()
            .messages
            .is_empty());
        // Decline is recorded and never runs.
        let declined = crate::commander::respond(
            &rt,
            pending
                .iter()
                .find(|p| p.status == "pending" && p.id != pid)
                .unwrap()
                .id
                .as_str(),
            false,
            None,
        )
        .unwrap();
        assert_eq!(declined.status, "declined");
        assert!(
            rt.snapshot()
                .sessions
                .iter()
                .filter(|s| s.origin.as_ref().is_some_and(|o| o.kind == "commander"))
                .count()
                == 1
        );
        // Every call is in actions.log.
        // The wake's log line is written just after its completion is recorded.
        wait_for("wake logged", || {
            fs::read_to_string(Path::new(&commander.path).join("actions.log"))
                .is_ok_and(|l| l.contains("\"tool\":\"wake\""))
        });
        let log = fs::read_to_string(Path::new(&commander.path).join("actions.log")).unwrap();
        assert!(
            log.contains("\"decision\":\"held\"")
                && log.contains("\"decision\":\"denied\"")
                && log.contains("\"tool\":\"wake\""),
            "{log}"
        );
        // Loop guard: a Commander-origin thread inside the Commander project never wakes it.
        rt.0.lock().unwrap().db.sessions.push(serde_json::from_value(json!({"id":"loop","project":commander.id,"account":"a","title":"Loop","status":"done","updated":2,"provider_id":"x","messages":[],"pending":null,"error":null,"origin":{"kind":"commander","thread":"chief"}})).unwrap());
        crate::commander::on_turn_finished(&rt, "loop");
        assert!(store.todo_for_thread("loop").unwrap().is_none());
        // An explicit request starts immediately and the unsupported provider discloses Normal mode.
        rt.update("chief", |s| {
            s.messages.push(
                serde_json::from_value(json!({
                    "id":"owner-request","role":"user","text":"Start research","origin":"user"
                }))
                .unwrap(),
            )
        });
        let args = json!({"project":target.id,"prompt":"Research offline transcription","request_id":"explicit-research","user_requested":true});
        let started = dispatch(&rt, "freddai_start_task", args.clone(), &chief).unwrap();
        let id = started["thread"]
            .as_str()
            .expect("requested work starts without another proposal");
        assert!(started.get("held").is_none());
        assert!(store.todo_for_thread(id).unwrap().is_some());
        assert!(started["permission_note"]
            .as_str()
            .unwrap()
            .contains("does not support full access"));
        assert_eq!(
            rt.snapshot()
                .sessions
                .iter()
                .find(|s| s.id == id)
                .unwrap()
                .options
                .permission_mode,
            Some(PermissionMode::Ask)
        );
        // A non-Commander caller stays on Ask and gets no note.
        let external = dispatch(
            &rt,
            "freddai_start_task",
            json!({"project":target.id,"prompt":"External","request_id":"ext-1","account":"a"}),
            &other,
        )
        .unwrap();
        assert!(external.get("permission_note").is_none());
        let ext_id = external["thread"].as_str().unwrap();
        assert_eq!(
            rt.snapshot()
                .sessions
                .iter()
                .find(|s| s.id == ext_id)
                .unwrap()
                .options
                .permission_mode,
            Some(PermissionMode::Ask)
        );
        assert_eq!(
            dispatch(&rt, "freddai_start_task", args, &chief).unwrap()["thread"],
            id
        );
        wait_for("explicit task finishes", || {
            rt.session_brief(id).is_some_and(|t| t.status == "failed")
        });
        // The host computes relative times; model date arithmetic cannot move an hour to tomorrow.
        let before = chrono::Utc::now();
        let reminder = dispatch(
            &rt,
            "freddai_todo_add",
            json!({"title":"Call Sam","owner":"me","delay_minutes":60}),
            &chief,
        )
        .unwrap();
        let at = chrono::DateTime::parse_from_rfc3339(
            reminder["todo"]["check_back_at"].as_str().unwrap(),
        )
        .unwrap();
        assert!(
            (at.with_timezone(&chrono::Utc) - before).num_seconds() >= 3600
                && (at.with_timezone(&chrono::Utc) - before).num_seconds() < 3605
        );
        assert_eq!(reminder["todo"]["owner"], "me");

        let _ = fs::remove_dir_all(root);
    }
    fn user_thread(rt: &Runtime, id: &str, project: &str, status: &str, extra: Value) {
        let mut v = json!({"id":id,"project":project,"account":"a","title":format!("Thread {id}"),"status":status,"updated":1,"provider_id":"saved","messages":[],"pending":null,"error":null,"origin":{"kind":"user"}});
        if let (Some(base), Some(extra)) = (v.as_object_mut(), extra.as_object()) {
            base.extend(extra.clone());
        }
        rt.0.lock()
            .unwrap()
            .db
            .sessions
            .push(serde_json::from_value(v).unwrap());
    }
    fn chief_fixture() -> (
        PathBuf,
        Runtime,
        Project,
        Project,
        crate::mcp::Context,
        crate::mcp::Context,
    ) {
        let (root, rt, target, commander) = commander_fixture();
        user_thread(&rt, "chief", &commander.id, "done", json!({"origin":null}));
        let chief = crate::mcp::Context {
            project: Some(commander.id.clone()),
            thread: Some("chief".into()),
        };
        let other = crate::mcp::Context {
            project: Some(target.id.clone()),
            thread: None,
        };
        (root, rt, target, commander, chief, other)
    }
    // ---------------------------------------------------------------- project managers
    fn manager_fixture() -> (
        PathBuf,
        Runtime,
        Project,
        Project,
        Project,
        crate::mcp::Context,
    ) {
        let (root, rt, target, commander) = commander_fixture();
        let manager = rt.ensure_manager(&target.id).unwrap();
        user_thread(&rt, "mgr", &manager.id, "done", json!({"origin":null}));
        let ctx = crate::mcp::Context {
            project: Some(manager.id.clone()),
            thread: Some("mgr".into()),
        };
        (root, rt, target, commander, manager, ctx)
    }
    fn second_project(root: &Path, rt: &Runtime, name: &str) -> Project {
        let dir = root.join(name);
        fs::create_dir_all(&dir).unwrap();
        rt.import_project(dir.to_str().unwrap(), "#abc".into())
            .unwrap()
    }
    #[test]
    fn ensure_manager_is_idempotent_lazy_and_rejects_commander_manager_and_unknown() {
        let (root, rt, target, commander) = commander_fixture();
        assert!(
            rt.manager_for(&target.id).is_none(),
            "managers are not created eagerly"
        );
        rt.update_project(&commander.id, |p| {
            p.policy = "fixed".into();
            p.account = Some("a".into());
            p.model = Some("latest".into());
        })
        .unwrap();
        let manager = rt.ensure_manager(&target.id).unwrap();
        assert_eq!(rt.ensure_manager(&target.id).unwrap().id, manager.id);
        assert_eq!(
            rt.snapshot()
                .projects
                .iter()
                .filter(|p| p.is_manager())
                .count(),
            1
        );
        assert_eq!(
            (manager.kind.as_deref(), manager.manages.as_deref()),
            (Some("manager"), Some(target.id.as_str()))
        );
        assert_eq!(manager.name, "work manager");
        assert_eq!(
            (
                manager.account.as_deref(),
                manager.policy.as_str(),
                manager.model.as_deref()
            ),
            (Some("a"), "fixed", Some("latest"))
        );
        assert_eq!(manager.color, target.color);
        assert!(Path::new(&manager.path).ends_with(Path::new("managers").join(&target.id)));
        assert!(
            fs::read_to_string(Path::new(&manager.path).join("CLAUDE.md"))
                .unwrap()
                .contains("manager of the project work")
        );
        assert_eq!(rt.manager_for(&target.id).unwrap().id, manager.id);
        assert!(rt
            .ensure_manager("nope")
            .err()
            .unwrap()
            .contains("not found"));
        assert!(rt
            .ensure_manager(&commander.id)
            .err()
            .unwrap()
            .contains("cannot have a manager"));
        assert!(rt
            .ensure_manager(&manager.id)
            .err()
            .unwrap()
            .contains("cannot have a manager"));
        // The commander stays unique and first, and a re-ensure never adopts the manager folder.
        let again = rt.ensure_commander_at(&root.join("Commander")).unwrap();
        let projects = rt.snapshot().projects;
        assert_eq!(again.id, commander.id);
        assert_eq!(projects[0].id, commander.id);
        assert_eq!(projects.iter().filter(|p| p.is_commander()).count(), 1);
        assert_eq!(projects.iter().filter(|p| p.is_manager()).count(), 1);
        // update_project and the project save path cannot change kind or manages.
        let updated = rt
            .update_project(&manager.id, |p| {
                p.kind = None;
                p.manages = Some("other".into());
                p.name = "Renamed".into();
            })
            .unwrap();
        assert_eq!(
            (updated.kind.as_deref(), updated.manages.as_deref()),
            (Some("manager"), Some(target.id.as_str()))
        );
        let mut forged = updated.clone();
        forged.kind = None;
        forged.manages = None;
        let saved = rt.project(forged).unwrap();
        assert_eq!(
            (saved.kind.as_deref(), saved.manages.as_deref()),
            (Some("manager"), Some(target.id.as_str()))
        );
        cleanup(&root);
    }
    #[test]
    fn old_project_rows_without_manages_load_and_managers_persist() {
        let old: Project = serde_json::from_value(json!({"id":"p","name":"P","path":"/x","color":"#fff","policy":"inherit","account":null,"last":null})).unwrap();
        assert!(old.manages.is_none() && !old.is_manager() && !old.is_chief());
        assert!(
            json!(old).get("manages").is_none(),
            "an unmanaged project serialises exactly as before"
        );
        let (root, rt, target, _commander, manager, _ctx) = manager_fixture();
        drop(rt);
        let reopened = Runtime::open(root.join("state")).unwrap();
        let again = reopened.manager_for(&target.id).unwrap();
        assert_eq!((again.id, again.manages), (manager.id, Some(target.id)));
        cleanup(&root);
    }
    #[test]
    fn deleting_the_managed_project_removes_its_manager_and_a_manager_cannot_be_removed_alone() {
        let (root, rt, target, commander, manager, ctx) = manager_fixture();
        user_thread(&rt, "work-thread", &target.id, "done", json!({}));
        let saved = crate::mcp::dispatch(&rt, "freddai_save_schedule", json!({"account":"a","name":"Deps","cron":"0 9 * * 1","timezone":"UTC","prompt":"Check dependencies"}), &ctx).unwrap();
        assert_eq!(
            saved["project"],
            json!(target.id),
            "a manager's schedule lives in the managed project: {saved}"
        );
        for method in ["set_project_hidden", "set_project_pinned"] {
            crate::host::dispatch(
                &rt,
                method,
                json!({"project":manager.id,"hidden":true,"pinned":true}),
            )
            .unwrap();
        }
        let m = rt.manager_for(&target.id).unwrap();
        assert!(!m.dashboard_hidden && !m.dashboard_pinned);
        assert!(rt
            .assert_project_deletable(&manager.id)
            .unwrap_err()
            .contains("cannot be deleted"));
        assert!(rt.delete_project(&manager.id).is_err());
        rt.delete_project(&target.id).unwrap();
        let db = rt.snapshot();
        assert!(db
            .projects
            .iter()
            .all(|p| p.id != target.id && p.id != manager.id));
        assert!(db.projects.iter().any(|p| p.id == commander.id));
        assert!(db
            .sessions
            .iter()
            .all(|s| s.project != target.id && s.project != manager.id));
        assert!(db.schedules.is_empty());
        assert!(
            Path::new(&manager.path).is_dir(),
            "the folder stays on disk"
        );
        assert!(rt.delete_project(&commander.id).is_err());
        cleanup(&root);
    }
    #[test]
    fn manager_launches_are_restricted_like_the_commander() {
        let (root, rt, _target, _commander, manager, _ctx) = manager_fixture();
        assert!(manager.is_chief() && !manager.is_commander());
        assert!(rt
            .set_permission_mode("mgr", PermissionMode::Bypass)
            .unwrap_err()
            .contains("never run with full access"));
        let thread = rt
            .launch_with(
                manager.id.clone(),
                Some("a".into()),
                "hello".into(),
                None,
                LaunchOptions {
                    permission_mode: Some(PermissionMode::Bypass),
                    ..Default::default()
                },
            )
            .unwrap();
        let s = rt
            .snapshot()
            .sessions
            .into_iter()
            .find(|s| s.id == thread)
            .unwrap();
        assert_eq!(
            s.options.permission_mode,
            Some(PermissionMode::Ask),
            "Full Access is never granted to a manager thread"
        );
        let args = claude_args(&s, manager.is_chief());
        assert!(args.windows(2).any(|w| w[0] == "--disallowedTools"
            && w[1].split(',').any(|t| t == "Bash")
            && w[1].split(',').any(|t| t == "Edit")));
        assert!(args
            .windows(2)
            .any(|w| w == ["--allowedTools", "mcp__freddai"]));
        let servers =
            crate::agent_mcp::servers_for(&rt.root_dir(), &manager.id, &thread, false, true)
                .unwrap();
        assert!(
            servers.iter().all(|s| s["name"] != "services"),
            "a manager never gets the connected services"
        );
        cleanup(&root);
    }
    #[test]
    fn commander_action_gate_still_holds_under_full_access() {
        let (root, rt, target, commander, chief, _other) = chief_fixture();
        for account in &mut rt.0.lock().unwrap().db.accounts {
            account.provider = "claude".into();
        }
        rt.set_permission_mode("chief", PermissionMode::Bypass)
            .unwrap();
        let mode = |rt: &Runtime| {
            rt.snapshot()
                .sessions
                .into_iter()
                .find(|s| s.id == "chief")
                .unwrap()
                .options
                .permission_mode
        };
        assert_eq!(mode(&rt), Some(PermissionMode::Bypass));
        // Full access answers provider tool prompts; the gate lives in the freddai MCP tools, so it is unaffected.
        let held = crate::mcp::dispatch(
            &rt,
            "freddai_start_task",
            json!({"project":target.id,"prompt":"do it","request_id":"gate-1"}),
            &chief,
        )
        .unwrap();
        assert_eq!(held["held"], true, "{held}");
        assert!(held["proposal_id"].is_string());
        assert_eq!(mode(&rt), Some(PermissionMode::Bypass));
        assert!(crate::commander::is_outward(
            &rt,
            "freddai_gmail_send",
            &json!({"to":["a@b.com"],"body":"x"})
        ));
        let _ = commander;
        cleanup(&root);
    }
    #[test]
    fn manager_turns_do_not_move_the_global_last_used_agent() {
        let (root, rt, target, _commander, _manager, _ctx) = manager_fixture();
        rt.0.lock().unwrap().db.preferences.last = Some("a".into());
        user_thread(&rt, "mt", &target.id, "idle", json!({"account":"b"}));
        rt.0.lock()
            .unwrap()
            .db
            .sessions
            .iter_mut()
            .find(|s| s.id == "mgr")
            .unwrap()
            .account = "b".into();
        rt.mark_started("mgr");
        assert_eq!(rt.snapshot().preferences.last.as_deref(), Some("a"));
        rt.mark_started("mt");
        assert_eq!(rt.snapshot().preferences.last.as_deref(), Some("b"));
        cleanup(&root);
    }
    #[test]
    fn manager_stores_are_isolated_from_the_commander_and_each_other() {
        let (root, rt, target, commander, manager, _ctx) = manager_fixture();
        let other = second_project(&root, &rt, "work2");
        let other_manager = rt.ensure_manager(&other.id).unwrap();
        assert_ne!(other_manager.path, manager.path);
        let store = |p: &Project| crate::commander::store_for(&rt, p).unwrap();
        store(&manager)
            .todo_save(&json!({"title":"Ship the login fix"}), "user")
            .unwrap();
        assert_eq!(store(&manager).todos().unwrap().len(), 1);
        assert!(store(&commander).todos().unwrap().is_empty());
        assert!(store(&other_manager).todos().unwrap().is_empty());
        assert!(
            crate::commander::store_for(
                &rt,
                &rt.snapshot()
                    .projects
                    .into_iter()
                    .find(|p| p.id == target.id)
                    .unwrap()
            )
            .is_err(),
            "an ordinary project has no store"
        );
        cleanup(&root);
    }
    #[test]
    fn host_calls_scope_by_managed_project_and_stay_unchanged_without_one() {
        let (root, rt, target, commander, manager, _ctx) = manager_fixture();
        let call = |method: &str, p: Value| crate::host::dispatch(&rt, method, p);
        let other = second_project(&root, &rt, "work2");
        // project absent or null: Master Chief, exactly as before.
        assert_eq!(
            call("commander_state", json!({})).unwrap()["project"]["id"],
            json!(commander.id)
        );
        assert_eq!(
            call("commander_state", json!({"project":null})).unwrap()["manages"],
            Value::Null
        );
        call(
            "commander_todo_save",
            json!({"todo":{"title":"For the commander"}}),
        )
        .unwrap();
        assert_eq!(
            call("commander_todos", json!({}))
                .unwrap()
                .as_array()
                .unwrap()
                .len(),
            1
        );
        // A managed project addresses its manager.
        let state = call("commander_state", json!({"project":target.id})).unwrap();
        assert_eq!(
            (state["project"]["id"].as_str(), state["manages"].as_str()),
            (Some(manager.id.as_str()), Some(target.id.as_str()))
        );
        call(
            "commander_todo_save",
            json!({"project":target.id,"todo":{"title":"For the manager"}}),
        )
        .unwrap();
        assert_eq!(
            call("commander_todos", json!({"project":target.id}))
                .unwrap()
                .as_array()
                .unwrap()
                .len(),
            1
        );
        assert_eq!(
            call("commander_todos", json!({}))
                .unwrap()
                .as_array()
                .unwrap()
                .len(),
            1,
            "the commander list did not grow"
        );
        call(
            "commander_note_write",
            json!({"project":target.id,"name":"plan","body":"# Plan"}),
        )
        .unwrap();
        assert_eq!(
            call("commander_notes", json!({"project":target.id}))
                .unwrap()
                .as_array()
                .unwrap()
                .len(),
            1
        );
        assert!(call("commander_notes", json!({}))
            .unwrap()
            .as_array()
            .unwrap()
            .is_empty());
        // Reads for a project with no manager are neutral and create nothing; writes say so.
        assert_eq!(
            call("commander_state", json!({"project":other.id})).unwrap(),
            Value::Null
        );
        assert_eq!(
            call(
                "commander_note_read",
                json!({"project":other.id,"name":"plan"})
            )
            .unwrap(),
            Value::Null
        );
        for method in [
            "commander_todos",
            "commander_notes",
            "commander_proposals",
            "commander_memory",
            "commander_activity",
        ] {
            assert_eq!(
                call(method, json!({"project":other.id})).unwrap(),
                json!([]),
                "{method}"
            );
        }
        for (method, p) in [
            (
                "commander_todo_save",
                json!({"project":other.id,"todo":{"title":"x"}}),
            ),
            (
                "commander_note_write",
                json!({"project":other.id,"name":"n","body":"b"}),
            ),
            (
                "commander_memory_save",
                json!({"project":other.id,"memory":{"text":"x","kind":"fact"}}),
            ),
            (
                "commander_proposal_respond",
                json!({"project":other.id,"id":"x","approve":false}),
            ),
        ] {
            assert_eq!(
                call(method, p).unwrap_err(),
                "No manager for this project yet",
                "{method}"
            );
        }
        assert!(rt.manager_for(&other.id).is_none(), "nothing was created");
        // manager_ensure creates, returns the manager state, and is idempotent.
        let ensured = call("manager_ensure", json!({"project":other.id})).unwrap();
        assert_eq!(ensured["manages"], json!(other.id));
        assert_eq!(ensured["thread_id"], Value::Null);
        assert_eq!(
            call("manager_ensure", json!({"project":other.id})).unwrap()["project"]["id"],
            ensured["project"]["id"]
        );
        assert!(call("manager_ensure", json!({"project":commander.id}))
            .unwrap_err()
            .contains("cannot have a manager"));
        // Profile, settings and procedures stay Master Chief only.
        assert!(call("commander_profile", json!({"project":target.id}))
            .unwrap_err()
            .contains("Master Chief only"));
        assert!(call("commander_settings_get", json!({"project":target.id})).is_err());
        cleanup(&root);
    }
    #[test]
    fn manager_mcp_calls_are_scoped_to_the_managed_project() {
        use crate::mcp::dispatch;
        let (root, rt, target, commander, manager, ctx) = manager_fixture();
        let other = second_project(&root, &rt, "work2");
        user_thread(&rt, "t-work", &target.id, "done", json!({}));
        user_thread(&rt, "t-other", &other.id, "done", json!({}));
        let denied = |value: &Value| {
            value["error"]
                .as_str()
                .unwrap_or_else(|| panic!("expected an error: {value}"))
                .to_owned()
        };
        // start_task: its own project works and records the origin; others and chief projects are refused.
        let started = dispatch(
            &rt,
            "freddai_start_task",
            json!({"account":"a","prompt":"Fix login","request_id":"r1","user_requested":true}),
            &ctx,
        )
        .unwrap();
        let thread = started["thread"]
            .as_str()
            .unwrap_or_else(|| panic!("{started}"))
            .to_owned();
        let session = rt
            .snapshot()
            .sessions
            .into_iter()
            .find(|s| s.id == thread)
            .unwrap();
        assert_eq!(session.project, target.id);
        assert_eq!(
            session.origin,
            Some(Origin {
                kind: "commander".into(),
                thread: Some("mgr".into())
            })
        );
        for (project, request) in [
            (other.id.clone(), "r2"),
            (manager.id.clone(), "r3"),
            (commander.id.clone(), "r4"),
        ] {
            let result = dispatch(&rt, "freddai_start_task", json!({"project":project,"account":"a","prompt":"x","request_id":request,"user_requested":true}), &ctx).unwrap();
            let error = denied(&result);
            assert!(
                error.contains("only works on the project \"work\"") && error.contains(&target.id),
                "{error}"
            );
        }
        // Without user_requested a manager never auto-starts, even when Master Chief's budget allows the project.
        crate::host::dispatch(
            &rt,
            "commander_settings_save",
            json!({"settings":{"autonomy":{"mode":"budgeted","allowedProjectIds":[target.id]}}}),
        )
        .unwrap();
        let held = dispatch(
            &rt,
            "freddai_start_task",
            json!({"account":"a","prompt":"Refactor","request_id":"r5"}),
            &ctx,
        )
        .unwrap();
        assert_eq!(held["held"], true, "{held}");
        let manager_store = crate::commander::store_for(&rt, &manager).unwrap();
        let commander_store = crate::commander::store(&rt).unwrap();
        let pid = held["proposal_id"].as_str().unwrap().to_owned();
        assert!(manager_store
            .proposals()
            .unwrap()
            .iter()
            .any(|p| p.id == pid && p.arguments["project"] == json!(target.id)));
        assert!(commander_store.proposals().unwrap().is_empty());
        assert!(
            crate::commander::respond(&rt, &pid, false, None).is_err(),
            "Master Chief cannot decide a manager's proposal"
        );
        let approved = crate::commander::respond_for(&rt, &manager, &pid, true, None).unwrap();
        assert_eq!(approved.status, "approved", "{approved:?}");
        let started = approved.thread.clone().unwrap();
        assert_eq!(
            rt.snapshot()
                .sessions
                .iter()
                .find(|s| s.id == started)
                .unwrap()
                .origin,
            Some(Origin {
                kind: "commander".into(),
                thread: Some("mgr".into())
            })
        );
        assert!(
            manager_store.todo_for_thread(&started).unwrap().is_some(),
            "linked in the manager's store"
        );
        assert!(commander_store.todo_for_thread(&started).unwrap().is_none());
        // send_message: managed project only, and the manager (not Master Chief) owns the watch.
        let outside = dispatch(
            &rt,
            "freddai_send_message",
            json!({"thread":"t-other","prompt":"x","request_id":"m1","user_requested":true}),
            &ctx,
        )
        .unwrap();
        assert!(denied(&outside).contains("only works on the project"));
        let own = dispatch(
            &rt,
            "freddai_send_message",
            json!({"thread":"mgr","prompt":"x","request_id":"m2","user_requested":true}),
            &ctx,
        )
        .unwrap();
        assert!(denied(&own).contains("only works on the project"));
        let sent = dispatch(&rt, "freddai_send_message", json!({"thread":"t-work","prompt":"Also add tests","request_id":"m3","user_requested":true}), &ctx).unwrap();
        assert_eq!(sent["watching"], true, "{sent}");
        let watched = rt
            .snapshot()
            .sessions
            .into_iter()
            .find(|s| s.id == "t-work")
            .unwrap();
        assert!(watched.commander_watch && watched.commander_watchers == vec![manager.id.clone()]);
        // Reads: the managed project plus the manager's own threads.
        let ids = |v: &Value| {
            v["items"]
                .as_array()
                .unwrap()
                .iter()
                .map(|t| t["id"].as_str().unwrap().to_owned())
                .collect::<Vec<_>>()
        };
        let listed = ids(&dispatch(&rt, "freddai_list_threads", json!({}), &ctx).unwrap());
        assert!(
            listed.contains(&"t-work".to_owned())
                && listed.contains(&"mgr".to_owned())
                && !listed.contains(&"t-other".to_owned()),
            "{listed:?}"
        );
        assert!(denied(
            &dispatch(
                &rt,
                "freddai_list_threads",
                json!({"project":other.id}),
                &ctx
            )
            .unwrap()
        )
        .contains("only works on the project"));
        assert!(denied(
            &dispatch(
                &rt,
                "freddai_read_thread",
                json!({"thread":"t-other"}),
                &ctx
            )
            .unwrap()
        )
        .contains("only works on the project"));
        assert!(
            dispatch(&rt, "freddai_read_thread", json!({"thread":"t-work"}), &ctx).unwrap()["id"]
                == "t-work"
        );
        assert!(denied(
            &dispatch(
                &rt,
                "freddai_search_history",
                json!({"query":"anything","project":other.id}),
                &ctx
            )
            .unwrap()
        )
        .contains("only works on the project"));
        assert!(dispatch(
            &rt,
            "freddai_search_history",
            json!({"query":"anything"}),
            &ctx
        )
        .unwrap()["items"]
            .is_array());
        // Projects: only the managed one; Master Chief does not list managers.
        let projects = dispatch(&rt, "freddai_list_projects", json!({}), &ctx).unwrap();
        assert_eq!(
            projects["projects"]
                .as_array()
                .unwrap()
                .iter()
                .map(|p| p["id"].as_str().unwrap())
                .collect::<Vec<_>>(),
            vec![target.id.as_str()]
        );
        let chief = crate::mcp::Context {
            project: Some(commander.id.clone()),
            thread: None,
        };
        let all = dispatch(&rt, "freddai_list_projects", json!({}), &chief).unwrap();
        assert!(all["projects"]
            .as_array()
            .unwrap()
            .iter()
            .all(|p| p["id"] != json!(manager.id)));
        assert!(all["projects"]
            .as_array()
            .unwrap()
            .iter()
            .any(|p| p["id"] == json!(other.id)));
        // Schedules: only in the managed project; a schedule of another project cannot be touched.
        let foreign = dispatch(&rt, "freddai_save_schedule", json!({"project":other.id,"account":"a","name":"Foreign","cron":"0 9 * * 1","timezone":"UTC","prompt":"x"}), &chief).unwrap();
        let foreign_id = foreign["id"].as_str().unwrap();
        for action in ["pause", "run", "delete"] {
            assert!(denied(
                &dispatch(
                    &rt,
                    "freddai_schedule_action",
                    json!({"schedule":foreign_id,"action":action}),
                    &ctx
                )
                .unwrap()
            )
            .contains("only works on the project"));
        }
        assert!(denied(&dispatch(&rt, "freddai_save_schedule", json!({"project":other.id,"account":"a","name":"x","cron":"0 9 * * 1","timezone":"UTC","prompt":"x"}), &ctx).unwrap()).contains("only works on the project"));
        assert!(denied(&dispatch(&rt, "freddai_save_schedule", json!({"id":foreign_id,"account":"a","name":"x","cron":"0 9 * * 1","timezone":"UTC","prompt":"x"}), &ctx).unwrap()).contains("only works on the project"));
        let mine = dispatch(
            &rt,
            "freddai_save_schedule",
            json!({"account":"a","name":"Mine","cron":"0 9 * * 1","timezone":"UTC","prompt":"x"}),
            &ctx,
        )
        .unwrap();
        let enable = dispatch(&rt, "freddai_save_schedule", json!({"id":mine["id"],"enabled":true,"account":"a","name":"Mine","cron":"0 9 * * 1","timezone":"UTC","prompt":"x"}), &ctx).unwrap();
        assert_eq!(
            enable["held"], true,
            "enabling stays held for approval: {enable}"
        );
        // A proposal is scoped when it is made, not when it is approved.
        let proposal = dispatch(&rt, "freddai_propose", json!({"tool":"freddai_start_task","arguments":{"project":other.id,"account":"a","prompt":"x"},"summary":"x"}), &ctx).unwrap();
        assert!(denied(&proposal).contains("only works on the project"));
        // Tools a manager never has.
        assert_eq!(
            dispatch(
                &rt,
                "freddai_user_profile_update",
                json!({"body":"x","reason":"y"}),
                &ctx
            )
            .unwrap_err(),
            "Unknown Freddai tool"
        );
        assert_eq!(
            dispatch(
                &rt,
                "freddai_soul_propose",
                json!({"body":"x","reason":"y"}),
                &ctx
            )
            .unwrap_err(),
            "Unknown Freddai tool"
        );
        for name in crate::google::gmail::TOOL_NAMES
            .iter()
            .chain(crate::google::calendar::TOOL_NAMES.iter())
            .chain(crate::google::drive::TOOL_NAMES.iter())
            .chain(crate::apple_mail::TOOL_NAMES.iter())
        {
            assert_eq!(
                crate::commander::manager_scope(&rt, &manager, name, &json!({})).unwrap_err(),
                "Unknown Freddai tool",
                "{name}"
            );
        }
        assert!(
            crate::commander::activity(&manager_store, None)
                .unwrap()
                .iter()
                .any(|a| a.decision == "denied" && !a.ok),
            "denials are logged"
        );
        // The commander cannot reach a manager project's threads.
        let start = dispatch(&rt, "freddai_start_task", json!({"project":manager.id,"account":"a","prompt":"x","request_id":"c1","user_requested":true}), &chief).unwrap();
        assert!(denied(&start).contains("project manager"), "{start}");
        let message = dispatch(
            &rt,
            "freddai_send_message",
            json!({"thread":"mgr","prompt":"x","request_id":"c2","user_requested":true}),
            &chief,
        )
        .unwrap();
        assert!(denied(&message).contains("project manager"), "{message}");
        let message = dispatch(
            &rt,
            "freddai_send_message",
            json!({"thread":"t-work","prompt":"x","request_id":"c3"}),
            &chief,
        )
        .unwrap();
        assert!(
            message["error"].is_null(),
            "the commander can still message ordinary threads (budget allows it here): {message}"
        );
        let watchers = rt
            .snapshot()
            .sessions
            .into_iter()
            .find(|s| s.id == "t-work")
            .unwrap()
            .commander_watchers;
        assert!(
            watchers.contains(&manager.id) && watchers.contains(&commander.id),
            "{watchers:?}"
        );
        cleanup(&root);
    }
    #[test]
    fn manager_bridge_lists_its_own_tools() {
        let names = |tools: Vec<Value>| {
            tools
                .iter()
                .map(|t| t["name"].as_str().unwrap().to_owned())
                .collect::<Vec<_>>()
        };
        let manager = names(crate::mcp::tools_listed_manager(true));
        let commander = names(crate::mcp::tools_listed_with(true, true, true));
        for hidden in ["freddai_user_profile_update", "freddai_soul_propose"] {
            assert!(
                commander.contains(&hidden.to_owned()) && !manager.contains(&hidden.to_owned()),
                "{hidden}"
            );
        }
        for kept in [
            "freddai_todo_add",
            "freddai_note_write",
            "freddai_memory_remember",
            "freddai_propose",
            "freddai_send_message",
            "freddai_start_task",
            "freddai_google_accounts",
            "freddai_save_google_trigger",
        ] {
            assert!(manager.contains(&kept.to_owned()), "{kept}");
        }
        for gone in crate::google::gmail::TOOL_NAMES
            .iter()
            .chain(crate::google::calendar::TOOL_NAMES.iter())
            .chain(crate::google::drive::TOOL_NAMES.iter())
            .chain(crate::apple_mail::TOOL_NAMES.iter())
        {
            assert!(!manager.contains(&gone.to_string()), "{gone}");
        }
        let input = format!(
            "{}\n{}\n{}\n",
            json!({"jsonrpc":"2.0","id":"i","method":"initialize","params":{"protocolVersion":"2025-11-25"}}),
            json!({"jsonrpc":"2.0","method":"notifications/initialized"}),
            json!({"jsonrpc":"2.0","id":"l","method":"tools/list"})
        );
        let mut output = Vec::new();
        crate::mcp::serve_with_chief(
            input.as_bytes(),
            &mut output,
            true,
            true,
            None,
            None,
            |_, _| unreachable!(),
        )
        .unwrap();
        let replies: Vec<Value> = String::from_utf8(output)
            .unwrap()
            .lines()
            .map(|l| serde_json::from_str(l).unwrap())
            .collect();
        assert_eq!(
            names(replies[1]["result"]["tools"].as_array().unwrap().clone()),
            names(crate::mcp::tools_listed_manager(false))
        );
    }
    #[test]
    fn finished_threads_wake_the_chief_that_started_or_watches_them_and_tick_delivers() {
        let (root, rt, target, commander, manager, _ctx) = manager_fixture();
        user_thread(&rt, "chief", &commander.id, "done", json!({"origin":null}));
        let manager_store = crate::commander::store_for(&rt, &manager).unwrap();
        let commander_store = crate::commander::store(&rt).unwrap();
        user_thread(
            &rt,
            "by-manager",
            &target.id,
            "done",
            json!({"origin":{"kind":"commander","thread":"mgr"}}),
        );
        user_thread(
            &rt,
            "by-commander",
            &target.id,
            "done",
            json!({"origin":{"kind":"commander","thread":"chief"}}),
        );
        user_thread(&rt, "plain", &target.id, "done", json!({}));
        user_thread(
            &rt,
            "watched",
            &target.id,
            "done",
            json!({"commander_watch":true,"commander_pending":["k1"],"requests":["k1"],"commander_watchers":[manager.id]}),
        );
        // A thread inside a chief project never wakes anyone.
        user_thread(
            &rt,
            "inside",
            &manager.id,
            "done",
            json!({"origin":{"kind":"commander","thread":"mgr"}}),
        );
        for id in ["by-manager", "by-commander", "plain", "watched", "inside"] {
            crate::commander::on_turn_finished(&rt, id);
        }
        let ids = |s: &crate::commander::Store| {
            let mut v: Vec<String> = crate::commander_autonomy::pending_completions(s)
                .into_iter()
                .map(|c| c.id)
                .collect();
            v.sort();
            v
        };
        assert_eq!(ids(&manager_store), vec!["by-manager", "watched"]);
        assert_eq!(ids(&commander_store), vec!["by-commander"]);
        let status = |s: &crate::commander::Store, thread: &str| {
            s.todo_for_thread(thread).unwrap().map(|t| t.status)
        };
        // Default review policy is auto: a finished thread awaits its chief's review instead of becoming a user card.
        assert_eq!(
            status(&manager_store, "by-manager").as_deref(),
            Some("in_progress")
        );
        assert_eq!(
            status(&commander_store, "by-manager"),
            None,
            "the commander's store never sees a manager's thread"
        );
        assert_eq!(
            status(&commander_store, "by-commander").as_deref(),
            Some("in_progress")
        );
        // The manager's tick queues one coalesced notice into the manager's own thread, with a manager-unique id.
        crate::commander_autonomy::tick(&rt);
        let (_, queued) = rt.queue_state("mgr");
        let notice = queued
            .iter()
            .find(|id| id.starts_with(crate::commander_autonomy::WAKE_ID_PREFIX))
            .unwrap_or_else(|| panic!("no notice for the manager: {queued:?}"));
        assert!(notice.contains(&format!("-m{}-", manager.id)), "{notice}");
        let (_, commander_queue) = rt.queue_state("chief");
        assert!(
            commander_queue
                .iter()
                .any(|id| id.starts_with("commander-wake-batch-") && !id.contains(&manager.id)),
            "{commander_queue:?}"
        );
        assert!(ids(&manager_store).is_empty(), "delivered");
        assert!(crate::commander::activity(&manager_store, None)
            .unwrap()
            .iter()
            .any(|a| a.tool == "wake"));
        // Attention cards go to the right chief too.
        user_thread(
            &rt,
            "ask",
            &target.id,
            "waiting",
            json!({"origin":{"kind":"commander","thread":"mgr"}}),
        );
        crate::commander::on_attention(
            &rt,
            "ask",
            &json!({"request":{"subtype":"can_use_tool","tool_name":"Bash","input":{"command":"ls"}},"request_id":"q1"}),
        );
        assert_eq!(ids(&manager_store), vec!["ask"]);
        assert!(!ids(&commander_store).contains(&"ask".to_owned()));
        cleanup(&root);
    }
    #[test]
    fn manager_prompt_is_scoped_to_one_project_and_shares_the_masters_profile() {
        let (root, rt, target, commander, manager, _ctx) = manager_fixture();
        let secret = second_project(&root, &rt, "secretproject");
        crate::commander::store(&rt)
            .unwrap()
            .memory_save_owner(&json!({"text":"COMMANDERFACT likes tea","kind":"fact"}))
            .unwrap();
        crate::commander::store_for(&rt, &manager)
            .unwrap()
            .memory_save_owner(&json!({"text":"MANAGERFACT uses pnpm","kind":"fact"}))
            .unwrap();
        rt.update_project(&target.id, |p| {
            p.objective = Some("Ship the marketing site".into())
        })
        .unwrap();
        fs::write(
            Path::new(&commander.path).join("USER.md"),
            "# About the user\nSHAREDUSERFACT\n",
        )
        .unwrap();
        let out = crate::commander_profile::before_launch_for_query(&rt, &manager, "").unwrap();
        assert_eq!(out, "");
        let prompt = fs::read_to_string(Path::new(&manager.path).join("AGENTS.md")).unwrap();
        assert!(prompt.contains("You are the manager of the project work inside Freddai"));
        assert!(
            prompt.contains("SHAREDUSERFACT")
                && prompt.contains("## Soul")
                && prompt.contains(crate::protocol::CONVERSATIONAL_IDENTITY)
        );
        assert!(
            prompt.contains("MANAGERFACT") && !prompt.contains("COMMANDERFACT"),
            "own memories only"
        );
        assert!(
            prompt.contains(&target.id)
                && prompt.contains(&target.path)
                && prompt.contains("Ship the marketing site")
        );
        assert!(
            !prompt.contains(&secret.name) && !prompt.contains(&secret.id),
            "no list of other projects"
        );
        // Master Chief's own prompt lists ordinary projects but never a manager.
        let commander_prompt = crate::commander_profile::render_prompt(
            Path::new(&commander.path),
            &rt.snapshot().projects,
        )
        .unwrap();
        assert!(
            commander_prompt.contains("secretproject")
                && !commander_prompt.contains("work manager")
        );
        assert!(!commander_prompt.contains("MANAGERFACT"));
        cleanup(&root);
    }
    #[test]
    fn explicit_commander_task_dispatches_codex_with_full_access() {
        let (root, rt, target, _, chief, _) = chief_fixture();
        rt.0.lock()
            .unwrap()
            .db
            .accounts
            .iter_mut()
            .find(|a| a.id == "a")
            .unwrap()
            .provider = "codex".into();
        rt.update("chief", |s| {
            s.messages.push(serde_json::from_value(json!({
            "id":"owner-request","role":"user","text":"Start the offline fixture","origin":"user"
        })).unwrap())
        });
        let fixture = concat!(
            env!("CARGO_MANIFEST_DIR"),
            "/tests/fixtures/approval_agent.py"
        );
        let decisions = root.join("decisions.log");
        test_agent::set(
            &rt.root_dir(),
            &[fixture, decisions.to_str().unwrap(), "danger-full-access"],
        );
        let start = |request| {
            crate::host::dispatch(&rt, "mcp_tool", json!({
            "context":chief.value(),"name":"freddai_start_task",
            "arguments":{"project":target.id,"account":"a","prompt":"Run test fixture","request_id":request,"user_requested":true}
        })).unwrap()
        };
        let result = start("explicit");
        assert_eq!(result["permission_mode"], "bypass", "{result}");
        let thread = result["thread"].as_str().unwrap();
        wait_for("Codex fixture completes without prompts", || {
            rt.session_brief(thread).is_some_and(|s| s.status == "done")
        });
        assert_eq!(
            fs::read_to_string(&decisions)
                .unwrap()
                .lines()
                .filter(|line| line.contains("accept"))
                .count(),
            3
        );

        rt.update("chief", |s| {
            s.messages.push(
                serde_json::from_value(json!({
                    "id":"host-wake","role":"user","text":"Automated check-in","origin":"host"
                }))
                .unwrap(),
            )
        });
        test_agent::set(
            &rt.root_dir(),
            &[fixture, decisions.to_str().unwrap(), "workspace-write"],
        );
        let result = start("host-wake");
        assert_eq!(result["permission_mode"], "ask", "{result}");
        let thread = result["thread"].as_str().unwrap();
        for request in [91, 92, 93] {
            wait_for("Normal mode approval", || {
                rt.snapshot().sessions.iter().any(|s| {
                    s.id == thread && s.pending.as_ref().is_some_and(|f| f["id"] == request)
                })
            });
            rt.respond(thread, &request.to_string(), false, json!({}))
                .unwrap();
        }
        wait_for("Normal mode fixture completed", || {
            rt.session_brief(thread).is_some_and(|s| s.status == "done")
        });
        cleanup(&root);
    }
    #[test]
    fn commander_schedule_permission_holds_create_update_and_run() {
        use crate::mcp::dispatch;
        let (root, rt, target, commander, chief, other) = chief_fixture();
        let save = |args| dispatch(&rt, "freddai_save_schedule", args, &chief).unwrap();
        let action = |id: &str, action: &str| {
            dispatch(
                &rt,
                "freddai_schedule_action",
                json!({"schedule":id,"action":action}),
                &chief,
            )
            .unwrap()
        };
        let decide = |held: &Value, approve| {
            assert_eq!(held["held"], true, "{held}");
            crate::host::dispatch(
                &rt,
                "commander_proposal_respond",
                json!({"id":held["proposal_id"],"approve":approve}),
            )
            .unwrap()
        };
        let list = || {
            dispatch(
                &rt,
                "freddai_list_schedules",
                json!({"project":target.id}),
                &chief,
            )
            .unwrap()
        };
        let mut args = json!({"project":target.id,"account":"a","name":"Fixture routine","cron":"0 9 * * *","timezone":"UTC","prompt":"Report fixture status"});
        let saved = save(args.clone());
        assert_eq!(saved["enabled"], false);
        assert_eq!(
            saved["options"]["permission_mode"], "ask",
            "an MCP-created schedule stores the creating thread's mode explicitly"
        );
        let id = saved["id"].as_str().unwrap();
        let old_run_proposal = action(id, "run");

        args["permission_mode"] = json!("bypass");
        let unsupported = save(args.clone());
        assert!(
            unsupported["error"]
                .as_str()
                .unwrap()
                .contains("Full Access is unavailable"),
            "{unsupported}"
        );
        rt.0.lock()
            .unwrap()
            .db
            .accounts
            .iter_mut()
            .find(|a| a.id == "a")
            .unwrap()
            .provider = "codex".into();
        let mut invalid = args.clone();
        invalid["permission_mode"] = json!("always");
        assert!(dispatch(&rt, "freddai_save_schedule", invalid, &chief)
            .unwrap_err()
            .contains("permission_mode"));
        assert!(dispatch(&rt, "freddai_save_schedule", args.clone(), &other)
            .unwrap_err()
            .contains("Master Chief"));
        let mut invalid = args.clone();
        invalid["project"] = json!(commander.id);
        assert!(save(invalid)["error"]
            .as_str()
            .unwrap()
            .contains("Master Chief threads"));
        let mut invalid = args.clone();
        invalid["new_chat"] = json!(false);
        assert!(save(invalid)["error"]
            .as_str()
            .unwrap()
            .contains("new chat"));
        let create = save(args.clone());
        assert_eq!(list()["total"], 1, "pending create must have no effect");
        assert_eq!(decide(&create, false)["status"], "declined");

        args["id"] = json!(id);
        rt.0.lock().unwrap().db.schedules[0].options.restricted = true;
        assert!(save(args.clone())["error"]
            .as_str()
            .unwrap()
            .contains("restricted"));
        rt.0.lock().unwrap().db.schedules[0].options.restricted = false;
        let update = dispatch(
            &rt,
            "freddai_propose",
            json!({
                "tool":"freddai_save_schedule","arguments":args,"summary":"Change the routine"
            }),
            &chief,
        )
        .unwrap();
        assert_eq!(list()["items"][0]["options"]["permission_mode"], "ask");
        let approved = decide(&update, true);
        assert_eq!(approved["status"], "approved", "{approved}");
        assert!(approved["summary"]
            .as_str()
            .unwrap()
            .starts_with("Full Access for scheduled runs"));
        assert_eq!(list()["items"][0]["options"]["permission_mode"], "bypass");
        assert_eq!(
            decide(&old_run_proposal, true)["status"],
            "failed",
            "the older card did not disclose Full Access"
        );
        assert!(rt.snapshot().schedules[0].run_now.is_none());

        args.as_object_mut().unwrap().remove("permission_mode");
        args["name"] = json!("Renamed fixture");
        assert!(dispatch(&rt, "freddai_save_schedule", args.clone(), &other).is_err());
        let edit = save(args);
        assert_eq!(decide(&edit, true)["status"], "approved");
        let listed = list();
        assert_eq!(listed["items"][0]["options"]["permission_mode"], "bypass");
        assert_eq!(listed["items"][0]["name"], "Renamed fixture");

        // The own-project agent may run a granted schedule (covered by project_agent_can_run_but_not_resume_...), but never resume it; another project may do neither.
        assert!(dispatch(
            &rt,
            "freddai_schedule_action",
            json!({"schedule":id,"action":"resume"}),
            &other
        )
        .is_err());
        let relay = second_project(&root, &rt, "Relay");
        let elsewhere = crate::mcp::Context {
            project: Some(relay.id),
            thread: None,
        };
        for verb in ["resume", "run"] {
            assert!(dispatch(
                &rt,
                "freddai_schedule_action",
                json!({"schedule":id,"action":verb}),
                &elsewhere
            )
            .is_err());
        }
        let enable = action(id, "resume");
        assert!(!rt.snapshot().schedules[0].enabled);
        assert_eq!(decide(&enable, false)["status"], "declined");

        let fixture = concat!(
            env!("CARGO_MANIFEST_DIR"),
            "/tests/fixtures/approval_agent.py"
        );
        let decisions = root.join("decisions.log");
        test_agent::set(
            &rt.root_dir(),
            &[fixture, decisions.to_str().unwrap(), "danger-full-access"],
        );
        let run = action(id, "run");
        rt.scheduler_tick();
        assert!(test_agent::launches(&rt.root_dir()).is_empty());
        assert_eq!(decide(&run, true)["status"], "approved");
        rt.scheduler_tick();
        let thread = rt.snapshot().schedules[0].runs[0].session.clone().unwrap();
        let pending = || {
            rt.snapshot()
                .sessions
                .into_iter()
                .find(|s| s.id == thread)
                .unwrap()
        };
        for request in [91, 92, 93] {
            wait_for("provider approval", || {
                pending()
                    .pending
                    .as_ref()
                    .is_some_and(|v| v["id"] == request)
            });
            assert!(
                pending().options.permission_mode.is_none(),
                "Full Access is scoped to the scheduler's provider launch"
            );
            rt.respond(&thread, &request.to_string(), false, json!({}))
                .unwrap();
        }
        wait_for("fixture completed", || pending().status == "done");
        let (launched, _) = &test_agent::launches(&rt.root_dir())[0];
        assert_eq!(
            launched.options.permission_mode,
            Some(PermissionMode::Bypass)
        );
        assert_eq!(launched.schedule_id.as_deref(), Some(id));
        assert!(fs::read_to_string(decisions)
            .unwrap()
            .lines()
            .all(|line| line.contains("decline")));
        drop(rt);
        cleanup(&root);
    }
    /// A schedule whose Full Access grant went through a real Master Chief approval card (bypass + `schedule_permission_only`).
    /// Returns (root, runtime, project, own-project agent context, schedule id).
    fn granted_schedule_fixture() -> (PathBuf, Runtime, Project, crate::mcp::Context, String) {
        use crate::mcp::dispatch;
        let (root, rt, target, _commander, chief, own) = chief_fixture();
        rt.0.lock()
            .unwrap()
            .db
            .accounts
            .iter_mut()
            .find(|a| a.id == "a")
            .unwrap()
            .provider = "codex".into();
        let args = json!({"project":target.id,"account":"a","name":"Granted routine","cron":"0 9 * * *","timezone":"UTC","prompt":"Report fixture status","permission_mode":"bypass"});
        let held = dispatch(&rt, "freddai_save_schedule", args, &chief).unwrap();
        assert_eq!(held["held"], true, "{held}");
        let approved = crate::host::dispatch(
            &rt,
            "commander_proposal_respond",
            json!({"id":held["proposal_id"],"approve":true}),
        )
        .unwrap();
        assert_eq!(approved["status"], "approved", "{approved}");
        let schedule = rt.snapshot().schedules[0].clone();
        assert!(
            schedule.options.schedule_permission_only
                && schedule.options.permission_mode == Some(PermissionMode::Bypass),
            "{}",
            json!(schedule)
        );
        let id = schedule.id.clone();
        (root, rt, target, own, id)
    }
    /// Declines the fixture agent's three provider approvals and waits for the run to finish.
    fn finish_fixture_run(rt: &Runtime) {
        let thread = rt.snapshot().schedules[0].runs[0].session.clone().unwrap();
        let session = || {
            rt.snapshot()
                .sessions
                .into_iter()
                .find(|s| s.id == thread)
                .unwrap()
        };
        for request in [91, 92, 93] {
            wait_for("provider approval", || {
                session()
                    .pending
                    .as_ref()
                    .is_some_and(|v| v["id"] == request)
            });
            rt.respond(&thread, &request.to_string(), false, json!({}))
                .unwrap();
        }
        wait_for("fixture completed", || session().status == "done");
    }
    fn use_full_access_fixture_agent(rt: &Runtime, root: &Path) {
        let fixture = concat!(
            env!("CARGO_MANIFEST_DIR"),
            "/tests/fixtures/approval_agent.py"
        );
        test_agent::set(
            &rt.root_dir(),
            &[
                fixture,
                root.join("decisions.log").to_str().unwrap(),
                "danger-full-access",
            ],
        );
    }
    #[test]
    fn approved_full_access_schedule_fires_from_cron_without_an_approval_hold() {
        let (root, rt, _target, _own, id) = granted_schedule_fixture();
        use_full_access_fixture_agent(&rt, &root);
        {
            let mut i = rt.0.lock().unwrap();
            let s = &mut i.db.schedules[0];
            s.enabled = true;
            s.next_due = now();
        }
        rt.scheduler_tick();
        let schedule = rt.snapshot().schedules[0].clone();
        assert!(
            schedule.runs[0].session.is_some()
                && !["blocked", "dispatching", "skipped", "missed"]
                    .contains(&schedule.runs[0].state.as_str()),
            "{}",
            json!(schedule.runs[0])
        );
        let launches = test_agent::launches(&rt.root_dir());
        assert_eq!(
            launches.len(),
            1,
            "the tick launched it directly, with no approval hold in between"
        );
        assert_eq!(
            launches[0].0.options.permission_mode,
            Some(PermissionMode::Bypass)
        );
        assert_eq!(launches[0].0.schedule_id.as_deref(), Some(id.as_str()));
        finish_fixture_run(&rt);
        drop(rt);
        cleanup(&root);
    }
    #[test]
    fn project_agent_can_run_but_not_resume_or_edit_an_approved_full_access_schedule() {
        use crate::mcp::{dispatch, Context};
        let (root, rt, target, own, id) = granted_schedule_fixture();
        let relay = second_project(&root, &rt, "Relay");
        let foreign = Context {
            project: Some(relay.id.clone()),
            thread: None,
        };
        let nobody = Context {
            project: None,
            thread: None,
        };
        let act = |ctx: &Context, verb: &str| {
            dispatch(
                &rt,
                "freddai_schedule_action",
                json!({"schedule":id,"action":verb}),
                ctx,
            )
        };
        // Other project and external clients without a project: refused, naming the owning project.
        for ctx in [&foreign, &nobody] {
            let error = act(ctx, "run").unwrap_err();
            assert!(
                error.contains("can only be run on request from its own project")
                    && error.contains(&target.name)
                    && error.contains("Run now"),
                "{error}"
            );
        }
        // Resuming is an owner decision, even from the schedule's own project.
        let error = act(&own, "resume").unwrap_err();
        assert!(
            error.contains("Resuming a Full Access schedule needs the owner's approval")
                && error.contains("Master Chief"),
            "{error}"
        );
        assert!(
            rt.snapshot().schedules[0].run_now.is_none() && !rt.snapshot().schedules[0].enabled,
            "refusals changed nothing"
        );
        // An approval card that did not show Full Access never counts.
        let replay = |approved| {
            crate::mcp::dispatch_ungated(
                &rt,
                "freddai_schedule_action",
                json!({"schedule":id,"action":"run"}),
                &own,
                approved,
            )
        };
        assert!(replay(false)
            .unwrap_err()
            .contains("did not show Full Access"));
        assert!(rt.snapshot().schedules[0].run_now.is_none());
        // The schedule's own project may run it now; the tick launches it with Full Access.
        use_full_access_fixture_agent(&rt, &root);
        act(&own, "run").unwrap();
        assert!(rt.snapshot().schedules[0].run_now.is_some());
        rt.scheduler_tick();
        let launches = test_agent::launches(&rt.root_dir());
        assert_eq!(
            (launches.len(), launches[0].0.options.permission_mode),
            (1, Some(PermissionMode::Bypass))
        );
        assert_eq!(launches[0].0.schedule_id.as_deref(), Some(id.as_str()));
        finish_fixture_run(&rt);
        drop(rt);
        cleanup(&root);
    }
    #[test]
    fn project_agent_cannot_create_or_alter_a_full_access_grant() {
        use crate::mcp::dispatch;
        let (root, rt, target, own, id) = granted_schedule_fixture();
        let before = serde_json::to_value(&rt.snapshot().schedules[0]).unwrap();
        // Editing the granted schedule (here its prompt) is refused with the grant named.
        let edit = json!({"id":id,"account":"a","name":"Granted routine","cron":"0 9 * * *","timezone":"UTC","prompt":"Something else entirely"});
        let error = dispatch(&rt, "freddai_save_schedule", edit.clone(), &own).unwrap_err();
        assert!(
            error.contains("owner-approved Full Access grant")
                && error.contains("agents cannot edit it"),
            "{error}"
        );
        // Setting a permission mode is refused outright, on the granted schedule and on a fresh one.
        let mut with_mode = edit.clone();
        with_mode["permission_mode"] = json!("ask");
        assert!(dispatch(&rt, "freddai_save_schedule", with_mode, &own)
            .unwrap_err()
            .contains("Agents cannot set a schedule's permission mode"));
        assert_eq!(
            serde_json::to_value(&rt.snapshot().schedules[0]).unwrap(),
            before,
            "the grant and the schedule are untouched"
        );
        let fresh = json!({"project":target.id,"account":"a","name":"Mine","cron":"0 9 * * 1","timezone":"UTC","prompt":"x","permission_mode":"bypass"});
        assert!(dispatch(&rt, "freddai_save_schedule", fresh, &own)
            .unwrap_err()
            .contains("Agents cannot set a schedule's permission mode"));
        assert_eq!(rt.snapshot().schedules.len(), 1, "no schedule was created");
        // A schedule without a grant stays without one, even if the agent edits it or asks for bypass again.
        let plain = dispatch(&rt, "freddai_save_schedule", json!({"project":target.id,"account":"a","name":"Mine","cron":"0 9 * * 1","timezone":"UTC","prompt":"x"}), &own).unwrap();
        assert_ne!(plain["options"]["permission_mode"], "bypass", "{plain}");
        let plain_id = plain["id"].as_str().unwrap().to_owned();
        let mut retry = json!({"id":plain_id,"project":target.id,"account":"a","name":"Mine","cron":"0 9 * * 1","timezone":"UTC","prompt":"y","permission_mode":"bypass"});
        assert!(dispatch(&rt, "freddai_save_schedule", retry.clone(), &own).is_err());
        retry.as_object_mut().unwrap().remove("permission_mode");
        dispatch(&rt, "freddai_save_schedule", retry, &own).unwrap();
        let mine = rt
            .snapshot()
            .schedules
            .into_iter()
            .find(|s| s.id == plain_id)
            .unwrap();
        assert!(
            mine.options.permission_mode != Some(PermissionMode::Bypass)
                && !mine.options.schedule_permission_only,
            "{}",
            json!(mine)
        );
        // A run of the ungranted schedule is not subject to the grant guard.
        dispatch(
            &rt,
            "freddai_schedule_action",
            json!({"schedule":plain_id,"action":"run"}),
            &own,
        )
        .unwrap();
        drop(rt);
        cleanup(&root);
    }
    #[test]
    fn schedules_report_their_access_in_list_and_save_results() {
        use crate::mcp::dispatch;
        let (root, rt, target, own, id) = granted_schedule_fixture();
        let listed = || {
            dispatch(
                &rt,
                "freddai_list_schedules",
                json!({"project":target.id}),
                &own,
            )
            .unwrap()
        };
        let access = |v: &Value, id: &str| {
            v["items"]
                .as_array()
                .unwrap()
                .iter()
                .find(|s| s["id"] == id)
                .unwrap()["access"]
                .clone()
        };
        let granted = access(&listed(), &id);
        assert_eq!(
            (
                granted["mode"].as_str(),
                granted["full_access_approved_for_scheduled_runs"].as_bool()
            ),
            (Some("full_access"), Some(true)),
            "{granted}"
        );
        for field in ["scheduled_runs", "manual_run", "resume"] {
            assert!(
                granted[field].as_str().is_some_and(|t| !t.is_empty()),
                "{granted}"
            );
        }
        assert!(granted["resume"]
            .as_str()
            .unwrap()
            .contains("Needs the owner"));
        // An agent-saved schedule stores the creating thread's mode explicitly (ask here) and reports it on the save result.
        let saved = dispatch(&rt, "freddai_save_schedule", json!({"project":target.id,"account":"a","name":"Mine","cron":"0 9 * * 1","timezone":"UTC","prompt":"x"}), &own).unwrap();
        assert_eq!(
            (
                saved["access"]["mode"].as_str(),
                saved["access"]["full_access_approved_for_scheduled_runs"].as_bool()
            ),
            (Some("ask"), Some(false)),
            "{saved}"
        );
        assert!(saved["access"]["scheduled_runs"]
            .as_str()
            .unwrap()
            .contains("Master Chief"));
        assert_eq!(saved["name"], "Mine", "existing fields are kept");
        assert_eq!(
            access(&listed(), saved["id"].as_str().unwrap()),
            saved["access"]
        );
        // A legacy schedule with no stored mode reads as default and says what a new-chat run does.
        rt.0.lock()
            .unwrap()
            .db
            .schedules
            .iter_mut()
            .find(|s| s.id == saved["id"].as_str().unwrap())
            .unwrap()
            .options
            .permission_mode = None;
        let legacy = access(&listed(), saved["id"].as_str().unwrap());
        assert_eq!(
            (
                legacy["mode"].as_str(),
                legacy["full_access_approved_for_scheduled_runs"].as_bool()
            ),
            (Some("default"), Some(false)),
            "{legacy}"
        );
        assert!(legacy["scheduled_runs"]
            .as_str()
            .unwrap()
            .contains("Full Access when its agent supports it"));
        // A Full Access switch set in Freddai (bypass without the grant flag) is described as such.
        {
            let mut i = rt.0.lock().unwrap();
            let s =
                i.db.schedules
                    .iter_mut()
                    .find(|s| s.id == saved["id"].as_str().unwrap())
                    .unwrap();
            s.options.permission_mode = Some(PermissionMode::Bypass);
        }
        let ui = access(&listed(), saved["id"].as_str().unwrap());
        assert_eq!(
            (
                ui["mode"].as_str(),
                ui["full_access_approved_for_scheduled_runs"].as_bool()
            ),
            (Some("full_access"), Some(true)),
            "{ui}"
        );
        assert!(ui["scheduled_runs"]
            .as_str()
            .unwrap()
            .contains("not through a Master Chief approval card"));
        drop(rt);
        cleanup(&root);
    }
    // ---------------------------------------------------------------- agent-side quotes
    fn owner_says(rt: &Runtime, sid: &str, id: &str, text: &str) {
        rt.update(sid, |s| {
            s.messages.push(
                serde_json::from_value(json!({"id":id,"role":"user","text":text,"origin":"user"}))
                    .unwrap(),
            )
        });
    }
    fn chat(rt: &Runtime, sid: &str) -> Session {
        rt.snapshot()
            .sessions
            .into_iter()
            .find(|s| s.id == sid)
            .unwrap()
    }
    fn message_of(rt: &Runtime, sid: &str, id: &str) -> Message {
        chat(rt, sid)
            .messages
            .into_iter()
            .find(|m| m.id == id)
            .unwrap_or_else(|| panic!("no message {id}"))
    }
    fn qids(quotes: &[Quote]) -> Vec<&str> {
        quotes.iter().map(|q| q.id.as_str()).collect()
    }
    /// The chief's turn ends with `text` as its reply.
    fn chief_replies(rt: &Runtime, sid: &str, id: &str, text: &str) {
        rt.update(sid, |s| {
            s.messages.push(
                serde_json::from_value(json!({"id":id,"role":"assistant","text":text})).unwrap(),
            );
            s.status = "done".into();
        });
        rt.finish_turn(sid);
    }
    #[test]
    fn delegation_records_the_trigger_and_the_immediate_reply_quotes_it_and_reaches_clients() {
        use crate::mcp::dispatch;
        let (root, rt, target, _commander, chief, _other) = chief_fixture();
        let store = crate::commander::store(&rt).unwrap();
        owner_says(&rt, "chief", "u1", "Build the pricing page please");
        // A client already holds the transcript at this revision.
        let first = rt.snapshot_since(0, None).0;
        let (revision, host) = (
            first["revision"].as_u64().unwrap(),
            first["hostId"].as_str().unwrap().to_owned(),
        );
        let started = dispatch(&rt, "freddai_start_task", json!({"project":target.id,"prompt":"Build the pricing page","request_id":"t1","user_requested":true}), &chief).unwrap();
        let thread = started["thread"].as_str().expect("started").to_owned();
        let trigger = store
            .todo_for_thread(&thread)
            .unwrap()
            .unwrap()
            .trigger
            .expect("trigger stored on the to-do");
        assert_eq!(
            (
                trigger.id.as_str(),
                trigger.author.as_str(),
                trigger.excerpt.as_str()
            ),
            ("u1", "user", "Build the pricing page please")
        );
        assert_eq!(qids(&chat(&rt, "chief").pending_reply_quotes), ["u1"]);
        // The reply that ends the turn carries the quote; pending is cleared.
        chief_replies(&rt, "chief", "a1", "Started a thread on it.");
        let reply = message_of(&rt, "chief", "a1");
        assert_eq!(reply.quotes, vec![trigger.clone()]);
        assert!(chat(&rt, "chief").pending_reply_quotes.is_empty());
        assert!(message_of(&rt, "chief", "u1").quotes.is_empty());
        // The message was modified after streaming: the desktop delta and the companion snapshot carry it.
        let delta = rt
            .snapshot_since_with_messages(revision, Some(&host), true)
            .0;
        let in_delta = delta["sessions"]
            .as_array()
            .unwrap()
            .iter()
            .find(|s| s["id"] == "chief")
            .expect("chief changed")["messages"]
            .as_array()
            .unwrap()
            .iter()
            .find(|m| m["id"] == "a1")
            .cloned();
        assert_eq!(
            in_delta.expect("quoted reply in the delta")["quotes"],
            json!([{"id":"u1","author":"user","excerpt":"Build the pricing page please"}])
        );
        let companion = rt.companion_snapshot(Some("chief")).unwrap();
        let page = companion["historyPage"]["messages"]
            .as_array()
            .unwrap()
            .iter()
            .find(|m| m["id"] == "a1")
            .cloned()
            .expect("reply in the companion page");
        assert_eq!(page["quotes"][0]["id"], "u1");
        // Only the revision that changed it: a quote added after the client's last poll still shows up on the next one.
        let (rev2, _) = {
            let v = rt.snapshot_since(0, None).0;
            (v["revision"].as_u64().unwrap(), ())
        };
        rt.update("chief", |s| {
            let m = s.messages.iter_mut().find(|m| m.id == "a1").unwrap();
            m.quotes.clear();
        });
        rt.update("chief", |s| {
            let m = s.messages.iter_mut().find(|m| m.id == "a1").unwrap();
            m.quotes.push(Quote {
                id: "u1".into(),
                author: "user".into(),
                excerpt: "x".into(),
            });
        });
        let later = rt.snapshot_since_with_messages(rev2, Some(&host), true).0;
        assert!(later["sessions"]
            .as_array()
            .unwrap()
            .iter()
            .any(|s| s["id"] == "chief"
                && s["messages"]
                    .as_array()
                    .unwrap()
                    .iter()
                    .any(|m| m["id"] == "a1" && m["quotes"][0]["id"] == "u1")));
        cleanup(&root);
    }
    #[test]
    fn a_host_started_turn_reuses_the_pending_quote_as_trigger_else_none() {
        use crate::mcp::dispatch;
        let (root, rt, target, _commander, chief, _other) = chief_fixture();
        let store = crate::commander::store(&rt).unwrap();
        owner_says(&rt, "chief", "u1", "Ship the release notes");
        rt.update("chief", |s| s.messages.push(serde_json::from_value(json!({"id":"w1","role":"user","text":"Delegated notice (not a user message): ...","origin":"host"})).unwrap()));
        let none = crate::commander::trigger_for(&rt, Some("chief"));
        assert!(
            none.is_none(),
            "a host notice with nothing pending has no trigger: {none:?}"
        );
        assert!(crate::commander::trigger_for(&rt, None).is_none());
        rt.add_reply_quote(
            "chief",
            Quote {
                id: "u1".into(),
                author: "user".into(),
                excerpt: "stale client text".into(),
            },
        );
        assert_eq!(
            rt.pending_reply_quotes("chief")[0].excerpt,
            "Ship the release notes",
            "resolved against the real message"
        );
        let started = dispatch(&rt, "freddai_start_task", json!({"project":target.id,"prompt":"Follow-up work","request_id":"t2","user_requested":true}), &chief).unwrap();
        let thread = started["thread"].as_str().unwrap();
        assert_eq!(
            store
                .todo_for_thread(thread)
                .unwrap()
                .unwrap()
                .trigger
                .map(|q| q.id),
            Some("u1".into()),
            "todos: {:?}",
            store
                .todos()
                .unwrap()
                .iter()
                .map(|t| (
                    &t.id,
                    &t.thread,
                    &t.status,
                    t.trigger.as_ref().map(|q| &q.id)
                ))
                .collect::<Vec<_>>()
        );
        assert_eq!(
            qids(&chat(&rt, "chief").pending_reply_quotes),
            ["u1"],
            "deduped"
        );
        cleanup(&root);
    }
    #[test]
    fn a_held_start_task_keeps_the_trigger_captured_when_it_was_held() {
        use crate::mcp::dispatch;
        let (root, rt, target, _commander, chief, _other) = chief_fixture();
        let store = crate::commander::store(&rt).unwrap();
        owner_says(&rt, "chief", "u1", "Draft the changelog");
        let held = dispatch(
            &rt,
            "freddai_start_task",
            json!({"project":target.id,"prompt":"Draft the changelog","request_id":"h1"}),
            &chief,
        )
        .unwrap();
        assert_eq!(held["held"], true, "{held}");
        let proposal = store
            .proposals()
            .unwrap()
            .into_iter()
            .find(|p| p.status == "pending")
            .unwrap();
        assert_eq!(proposal.trigger.as_ref().map(|q| q.id.as_str()), Some("u1"));
        assert_eq!(
            qids(&chat(&rt, "chief").pending_reply_quotes),
            ["u1"],
            "the 'asked for approval' reply answers the same request"
        );
        // The user keeps talking; approval comes later.
        owner_says(&rt, "chief", "u2", "Unrelated: what time is it?");
        let approved = crate::commander::respond(&rt, &proposal.id, true, None).unwrap();
        assert_eq!(approved.status, "approved", "{:?}", approved.error);
        let todo = store
            .todo_for_thread(approved.thread.as_deref().unwrap())
            .unwrap()
            .unwrap();
        assert_eq!(
            todo.trigger.map(|q| q.id),
            Some("u1".into()),
            "hold-time trigger, not approval-time"
        );
        assert_eq!(
            qids(&chat(&rt, "chief").pending_reply_quotes),
            ["u1"],
            "approval adds nothing"
        );
        cleanup(&root);
    }
    #[test]
    fn send_message_records_and_updates_the_trigger_and_never_clears_it() {
        use crate::mcp::dispatch;
        let (root, rt, target, _commander, chief, _other) = chief_fixture();
        user_thread(&rt, "vid", &target.id, "done", json!({}));
        let store = crate::commander::store(&rt).unwrap();
        let send = |rid: &str| {
            dispatch(&rt, "freddai_send_message", json!({"thread":"vid","prompt":"Also upload it","request_id":rid,"user_requested":true}), &chief).unwrap()
        };
        owner_says(&rt, "chief", "u1", "Add captions to the video");
        assert_eq!(send("s1")["watching"], true);
        assert_eq!(
            store
                .todo_for_thread("vid")
                .unwrap()
                .unwrap()
                .trigger
                .map(|q| q.id),
            Some("u1".into())
        );
        owner_says(&rt, "chief", "u2", "Now upload it too");
        assert_eq!(send("s2")["watching"], true);
        assert_eq!(
            store
                .todo_for_thread("vid")
                .unwrap()
                .unwrap()
                .trigger
                .map(|q| q.id),
            Some("u2".into()),
            "a newer request replaces the trigger"
        );
        assert_eq!(qids(&chat(&rt, "chief").pending_reply_quotes), ["u1", "u2"]);
        // A turn with no trigger (host notice, nothing pending) leaves the stored one alone.
        chief_replies(&rt, "chief", "a1", "Sent.");
        rt.update("chief", |s| {
            s.messages.push(
                serde_json::from_value(
                    json!({"id":"w1","role":"user","text":"Heartbeat","origin":"host"}),
                )
                .unwrap(),
            )
        });
        assert_eq!(send("s3")["watching"], true);
        assert_eq!(
            store
                .todo_for_thread("vid")
                .unwrap()
                .unwrap()
                .trigger
                .map(|q| q.id),
            Some("u2".into())
        );
        assert_eq!(
            message_of(&rt, "chief", "a1")
                .quotes
                .iter()
                .map(|q| q.id.as_str())
                .collect::<Vec<_>>(),
            ["u1", "u2"]
        );
        cleanup(&root);
    }
    #[test]
    fn a_wake_quotes_the_original_request_end_to_end() {
        use crate::mcp::dispatch;
        let (root, rt, target, _commander, chief, _other) = chief_fixture();
        rt.0.lock()
            .unwrap()
            .db
            .accounts
            .iter_mut()
            .for_each(|a| a.provider = "claude".into());
        test_agent::set(
            &rt.root_dir(),
            &[concat!(
                env!("CARGO_MANIFEST_DIR"),
                "/tests/fixtures/reply_agent.py"
            )],
        );
        let store = crate::commander::store(&rt).unwrap();
        owner_says(&rt, "chief", "u1", "Build the pricing page please");
        let started = dispatch(&rt, "freddai_start_task", json!({"project":target.id,"prompt":"Build the pricing page","request_id":"e1","user_requested":true}), &chief).unwrap();
        let thread = started["thread"].as_str().expect("started").to_owned();
        chief_replies(&rt, "chief", "a1", "I started a thread on it.");
        assert_eq!(message_of(&rt, "chief", "a1").quotes.len(), 1);
        // The host's background ticker can deliver the notice before this test looks, so "recorded" means pending or already queued/sent.
        let notice_sent = || {
            chat(&rt, "chief").messages.iter().any(|m| {
                m.origin.as_deref() == Some("host") && m.text.starts_with("Delegated notice")
            }) || rt.snapshot().queues.iter().any(|q| {
                q.session == "chief"
                    && q.messages
                        .iter()
                        .any(|m| m.id.starts_with("commander-wake-batch-"))
            })
        };
        wait_for("delegated thread finished and its wake recorded", || {
            crate::commander_autonomy::pending_completions(&store)
                .iter()
                .any(|c| c.id == thread && c.quote.is_some())
                || notice_sent()
        });
        if let Some(recorded) = crate::commander_autonomy::pending_completions(&store)
            .into_iter()
            .find(|c| c.id == thread)
        {
            assert_eq!(
                recorded.quote.as_ref().map(|q| q.id.as_str()),
                Some("u1"),
                "completion {recorded:?}"
            );
        }
        crate::commander_autonomy::tick(&rt);
        // The host's own background ticker may have delivered the one coalesced notice already (it is then a host message
        // in the chat or already running); either way exactly one notice exists and it carries the request.
        let queued: Vec<QueuedMessage> = rt
            .snapshot()
            .queues
            .into_iter()
            .find(|q| q.session == "chief")
            .map(|q| q.messages)
            .unwrap_or_default()
            .into_iter()
            .filter(|m| m.id.starts_with("commander-wake-batch-"))
            .collect();
        let delivered: Vec<String> = chat(&rt, "chief")
            .messages
            .iter()
            .filter(|m| {
                m.origin.as_deref() == Some("host") && m.text.starts_with("Delegated notice")
            })
            .map(|m| m.text.to_string())
            .collect();
        assert!(queued.len() <= 1 && delivered.len() <= 1 && queued.len() + delivered.len() >= 1, "one coalesced notice (its queue entry can outlive delivery briefly); queued {:?}; delivered {delivered:?}; pending {:?}; chief msgs {:?}; running {}", queued.iter().map(|m| &m.id).collect::<Vec<_>>(), crate::commander_autonomy::pending_completions(&store), chat(&rt, "chief").messages.iter().map(|m| (&m.id, m.origin.clone(), m.text.chars().take(40).collect::<String>())).collect::<Vec<_>>(), rt.0.lock().unwrap().running.contains_key("chief"));
        if let Some(q) = queued.first() {
            assert_eq!(qids(&q.options.reply_quotes), ["u1"]);
            assert!(
                q.prompt
                    .contains("answers the user's request: \"Build the pricing page please\""),
                "{}",
                q.prompt
            );
        } else {
            assert!(
                delivered[0]
                    .contains("answers the user's request: \"Build the pricing page please\""),
                "{}",
                delivered[0]
            );
        }
        // The report turn runs and its final assistant message quotes the original request.
        rt.queue_tick();
        wait_for("the report turn finished", || {
            let s = chat(&rt, "chief");
            !rt.0.lock().unwrap().running.contains_key("chief")
                && s.messages
                    .iter()
                    .any(|m| m.role == "assistant" && m.text.starts_with("Reply"))
        });
        let s = chat(&rt, "chief");
        let report = s
            .messages
            .iter()
            .rev()
            .find(|m| m.role == "assistant")
            .unwrap();
        assert!(report.text.starts_with("Reply"), "{}", report.text.as_str());
        assert_eq!(
            qids(&report.quotes),
            ["u1"],
            "{:?}",
            s.messages
                .iter()
                .map(|m| (&m.role, m.text.to_string(), qids(&m.quotes).join(",")))
                .collect::<Vec<_>>()
        );
        assert!(s.pending_reply_quotes.is_empty() && s.options.reply_quotes.is_empty());
        cleanup(&root);
    }
    #[test]
    fn wake_quotes_are_batched_deduped_and_omitted_for_a_chat_that_does_not_hold_the_message() {
        let (root, rt, target, _commander, _chief, _other) = chief_fixture();
        let store = crate::commander::store(&rt).unwrap();
        owner_says(&rt, "chief", "u1", "First request");
        owner_says(&rt, "chief", "u2", "Second request");
        for t in ["t1", "t2", "t3", "t4"] {
            user_thread(
                &rt,
                t,
                &target.id,
                "done",
                json!({"origin":{"kind":"commander","thread":"chief"}}),
            );
        }
        let record = |thread: &str, quote: &str| {
            crate::commander_autonomy::record_completion(
                &store,
                crate::commander_autonomy::Completion {
                    id: thread.into(),
                    title: thread.into(),
                    status: "done".into(),
                    at: format!("2026-01-01T00:00:0{}Z", thread.len() + quote.len() % 5),
                    quote: Some(Quote {
                        id: quote.into(),
                        author: "user".into(),
                        excerpt: format!("excerpt of {quote}"),
                    }),
                    ..Default::default()
                },
            )
            .unwrap()
        };
        record("t1", "u1");
        record("t2", "u2");
        record("t3", "u1"); // same trigger again
        record("t4", "elsewhere"); // lives in some other chat
        crate::commander_autonomy::tick(&rt);
        let notice = rt
            .snapshot()
            .queues
            .into_iter()
            .find(|q| q.session == "chief")
            .unwrap()
            .messages
            .into_iter()
            .find(|m| m.id.starts_with("commander-wake-batch-"))
            .expect("one notice");
        assert_eq!(
            qids(&notice.options.reply_quotes),
            ["u1", "u2"],
            "distinct, ordered, and no quote for a message outside the woken chat"
        );
        assert!(notice.prompt.contains("excerpt of u1") && notice.prompt.contains("excerpt of u2"));
        assert!(
            !notice.prompt.contains("excerpt of elsewhere"),
            "{}",
            notice.prompt
        );
        assert!(
            notice.prompt.contains("(thread t4): done\n")
                || notice.prompt.ends_with("(thread t4): done"),
            "{}",
            notice.prompt
        );
        let log =
            fs::read_to_string(rt.root_dir().join("logs/preferences.log")).unwrap_or_default();
        assert!(log.contains("ev=reply_quote_omitted level=warn thread=t4 wake_target=chief reason=quote_not_in_target_chat quote=elsewhere"), "{log}");
        cleanup(&root);
    }
    #[test]
    fn pending_quotes_without_an_assistant_text_or_after_a_bad_turn_never_reach_a_later_reply() {
        let (root, rt, target, _commander, _chief, _other) = chief_fixture();
        let msgs = |extra: Vec<Value>| {
            let mut v = vec![json!({"id":"u1","role":"user","text":"Do it","origin":"user"})];
            v.extend(extra);
            json!(v)
        };
        let pending = json!([{"id":"u1","author":"user","excerpt":"Do it"}]);
        // No assistant text at all (only a tool message): cleared and logged.
        user_thread(
            &rt,
            "t",
            &target.id,
            "done",
            json!({"messages":msgs(vec![json!({"id":"x1","role":"tool","text":"ran"})]),"pending_reply_quotes":pending}),
        );
        rt.finish_turn("t");
        assert!(chat(&rt, "t").pending_reply_quotes.is_empty());
        let log =
            || fs::read_to_string(rt.root_dir().join("logs/preferences.log")).unwrap_or_default();
        assert!(
            log().contains(
                "ev=reply_quote_unattached level=warn thread=t reason=no_assistant_text quotes=1"
            ),
            "{}",
            log()
        );
        // The next turn's reply is plain.
        owner_says(&rt, "t", "u2", "Next");
        chief_replies(&rt, "t", "a2", "Okay");
        assert!(message_of(&rt, "t", "a2").quotes.is_empty());
        // Failed, interrupted and stopped turns clear too, even with assistant text present.
        for status in ["failed", "interrupted", "stopped"] {
            let sid = format!("bad-{status}");
            user_thread(
                &rt,
                &sid,
                &target.id,
                status,
                json!({"messages":msgs(vec![json!({"id":"a1","role":"assistant","text":"half an answer"})]),"pending_reply_quotes":pending}),
            );
            rt.finish_turn(&sid);
            assert!(chat(&rt, &sid).pending_reply_quotes.is_empty(), "{status}");
            assert!(message_of(&rt, &sid, "a1").quotes.is_empty(), "{status}");
            assert!(
                log().contains(&format!(
                    "thread={sid} reason=turn_not_done quotes=1 status={status}"
                )),
                "{}",
                log()
            );
        }
        // A reply from an earlier turn is not the target; a quote of the reply itself is never attached.
        user_thread(
            &rt,
            "old",
            &target.id,
            "done",
            json!({"messages":[
            {"id":"a0","role":"assistant","text":"earlier answer"},{"id":"u1","role":"user","text":"Hi","origin":"user"}],"pending_reply_quotes":[{"id":"u1","author":"user","excerpt":"Hi"}]}),
        );
        rt.finish_turn("old");
        assert!(message_of(&rt, "old", "a0").quotes.is_empty());
        user_thread(
            &rt,
            "self",
            &target.id,
            "done",
            json!({"messages":msgs(vec![json!({"id":"a1","role":"assistant","text":"answer"})]),"pending_reply_quotes":[{"id":"a1","author":"assistant","excerpt":"answer"}]}),
        );
        rt.finish_turn("self");
        assert!(
            message_of(&rt, "self", "a1").quotes.is_empty()
                && log().contains("reason=quotes_own_message")
        );
        // The last assistant text wins, quotes are re-resolved from the real message and capped at four.
        let many: Vec<Value> = (0..6).map(|n| json!({"id":format!("q{n}"),"role":"user","text":format!("request {n}"),"origin":"user"})).collect();
        let mut messages = many.clone();
        messages.push(json!({"id":"a1","role":"assistant","text":"first"}));
        messages.push(json!({"id":"a2","role":"assistant","text":"  "}));
        messages.push(json!({"id":"a3","role":"assistant","text":"last"}));
        let stale: Vec<Value> = (0..6)
            .map(|n| json!({"id":format!("q{n}"),"author":"assistant","excerpt":"lies"}))
            .collect();
        user_thread(
            &rt,
            "cap",
            &target.id,
            "done",
            json!({"messages":messages,"pending_reply_quotes":stale}),
        );
        let s = chat(&rt, "cap");
        assert_eq!(
            s.pending_reply_quotes.len(),
            6,
            "stored as given; the cap applies when quotes are added"
        );
        rt.finish_turn("cap");
        assert!(message_of(&rt, "cap", "a1").quotes.is_empty());
        let last = message_of(&rt, "cap", "a3");
        assert_eq!(last.quotes.len(), 4, "cap");
        assert_eq!(
            (
                last.quotes[0].author.as_str(),
                last.quotes[0].excerpt.as_str()
            ),
            ("user", "request 0")
        );
        cleanup(&root);
    }
    #[test]
    fn freddai_quote_reply_picks_by_id_by_contains_by_default_and_names_what_is_missing() {
        use crate::mcp::dispatch;
        let (root, rt, target, _commander, chief, other) = chief_fixture();
        rt.update("chief", |s| s.messages.extend([
            json!({"id":"u1","role":"user","text":"Please fix the  Login page","origin":"user"}),
            json!({"id":"a1","role":"assistant","text":"Done with login."}),
            json!({"id":"u2","role":"user","text":"Now the pricing copy","origin":"user"}),
            json!({"id":"w1","role":"user","text":"Delegated notice mentions the login page","origin":"host"}),
        ].map(|m| serde_json::from_value(m).unwrap())));
        let quote = |args: Value| dispatch(&rt, "freddai_quote_reply", args, &chief).unwrap();
        let pending = || qids(&chat(&rt, "chief").pending_reply_quotes).join(",");
        let got = quote(json!({"message_id":"a1"}));
        assert_eq!(
            (
                got["ok"].as_bool(),
                got["quoted"]["id"].as_str(),
                got["quoted"]["author"].as_str()
            ),
            (Some(true), Some("a1"), Some("assistant")),
            "{got}"
        );
        assert!(got.get("held").is_none(), "ungated");
        let got = quote(json!({"contains":"  LOGIN   page"}));
        assert_eq!(
            (
                got["quoted"]["id"].as_str(),
                got["quoted"]["excerpt"].as_str()
            ),
            (Some("u1"), Some("Please fix the Login page")),
            "the host notice is not a user message: {got}"
        );
        let got = quote(json!({}));
        assert_eq!(got["quoted"]["id"], "u2", "{got}");
        assert_eq!(pending(), "a1,u1,u2");
        assert_eq!(quote(json!({}))["quoted"]["id"], "u2");
        assert_eq!(pending(), "a1,u1,u2", "no duplicate");
        for bad in [
            json!({"contains":"nonexistent words"}),
            json!({"message_id":"zzz"}),
        ] {
            let r = quote(bad.clone());
            assert_eq!(r["ok"], false, "{r}");
            let needle = if bad["contains"].is_string() {
                "nonexistent words"
            } else {
                "zzz"
            };
            assert!(r["error"].as_str().unwrap().contains(needle), "{r}");
        }
        assert_eq!(pending(), "a1,u1,u2", "a miss changes nothing");
        owner_says(&rt, "chief", "u3", "third");
        owner_says(&rt, "chief", "u4", "fourth");
        assert_eq!(quote(json!({"message_id":"u3"}))["ok"], true);
        let full = quote(json!({"message_id":"u4"}));
        assert_eq!(full["ok"], false, "the fifth is refused out loud: {full}");
        assert!(
            full["error"].as_str().unwrap().contains("most allowed"),
            "{full}"
        );
        assert!(dispatch(&rt, "freddai_quote_reply", json!({}), &other)
            .unwrap_err()
            .contains("Unknown"));
        // A chat with no user message yet says so.
        user_thread(&rt, "empty", &target.id, "done", json!({}));
        assert!(rt
            .quote_reply_target("empty", None, None)
            .unwrap_err()
            .contains("has not sent a message"));
        cleanup(&root);
    }
    #[test]
    fn managers_can_quote_their_own_reply_too() {
        use crate::mcp::dispatch;
        let (root, rt, _target, _commander, _manager, ctx) = manager_fixture();
        owner_says(&rt, "mgr", "u1", "Why is the build red?");
        let got = dispatch(
            &rt,
            "freddai_quote_reply",
            json!({"contains":"build red"}),
            &ctx,
        )
        .unwrap();
        assert_eq!(got["quoted"]["id"], "u1", "{got}");
        assert_eq!(qids(&chat(&rt, "mgr").pending_reply_quotes), ["u1"]);
        cleanup(&root);
    }
    #[test]
    fn review_result_flow_reads_digest_and_lets_one_corrective_message_through() {
        use crate::mcp::dispatch;
        let (root, rt, target, _commander, chief, _other) = chief_fixture();
        let card = json!([{"id":"m1","role":"assistant","text":"Footer done.\n\n**STATUS: NEEDS YOUR CHECK**\n\n**YOU CHECK**\n- Open the page"}]);
        user_thread(
            &rt,
            "vid",
            &target.id,
            "done",
            json!({"origin":{"kind":"commander","thread":"chief"},"messages":card}),
        );
        let store = crate::commander::store(&rt).unwrap();
        let todo = store.todo_save(&json!({"title":"Fix footer","thread":"vid","owner":"thread","status":"in_progress"}), "commander").unwrap();
        // freddai_read_thread carries the parsed digest of the last assistant message.
        let read = dispatch(&rt, "freddai_read_thread", json!({"thread":"vid"}), &chief).unwrap();
        assert_eq!(
            (
                read["digest"]["status"].as_str(),
                read["digest"]["you_check"].as_str()
            ),
            (Some("NEEDS YOUR CHECK"), Some("- Open the page")),
            "{read}"
        );
        // The card says NEEDS YOUR CHECK: accepted is refused by the host, through the real tool path.
        let rows = json!([{"requirement":"Footer fixed","status":"met","evidence":"seen"}]);
        let refused = dispatch(
            &rt,
            "freddai_review_result",
            json!({"id":todo.id,"verification":rows,"outcome":"accepted","outcome_line":"Done."}),
            &chief,
        )
        .unwrap();
        assert_eq!(refused["ok"], false);
        assert!(
            refused["error"]
                .as_str()
                .unwrap()
                .contains("NEEDS YOUR CHECK"),
            "{refused}"
        );
        // No not_met yet: a message Master Chief chose on its own is still held.
        let held = dispatch(
            &rt,
            "freddai_send_message",
            json!({"thread":"vid","prompt":"Also do X","request_id":"c0"}),
            &chief,
        )
        .unwrap();
        assert_eq!(held["held"], true, "{held}");
        // not_met: exactly one corrective message to that thread is sent without a proposal.
        let nm = dispatch(
            &rt,
            "freddai_review_result",
            json!({"id":todo.id,"outcome":"not_met","outcome_line":"Mobile layout missing."}),
            &chief,
        )
        .unwrap();
        assert_eq!(nm["outcome"], "not_met", "{nm}");
        let sent = dispatch(&rt, "freddai_send_message", json!({"thread":"vid","prompt":"The mobile layout is missing; add it.","request_id":"c1"}), &chief).unwrap();
        assert!(
            sent["held"].is_null() && sent["delivered"].is_string(),
            "{sent}"
        );
        let again = dispatch(
            &rt,
            "freddai_send_message",
            json!({"thread":"vid","prompt":"And more","request_id":"c2"}),
            &chief,
        )
        .unwrap();
        assert_eq!(again["held"], true, "the permission is single use: {again}");
        cleanup(&root);
    }
    #[test]
    fn commander_send_message_continues_an_existing_thread_and_watches_it() {
        use crate::mcp::dispatch;
        let (root, rt, target, commander, chief, other) = chief_fixture();
        user_thread(&rt, "vid", &target.id, "done", json!({}));
        let store = crate::commander::store(&rt).unwrap();
        let args = |extra: Value| {
            let mut a = json!({"thread":"vid","prompt":"Also upload it","request_id":"s1"});
            a.as_object_mut()
                .unwrap()
                .extend(extra.as_object().unwrap().clone());
            a
        };
        // Other projects never see the tool.
        assert!(dispatch(
            &rt,
            "freddai_send_message",
            args(json!({"user_requested":true})),
            &other
        )
        .unwrap_err()
        .contains("Unknown Freddai tool"));
        // Not requested by the user: held with a summary naming the thread and the mode; nothing is sent.
        let held = dispatch(
            &rt,
            "freddai_send_message",
            args(json!({"mode":"interrupt"})),
            &chief,
        )
        .unwrap();
        assert_eq!(held["held"], true, "{held}");
        let proposal = store
            .proposals()
            .unwrap()
            .into_iter()
            .find(|p| p.tool == "freddai_send_message")
            .unwrap();
        assert!(
            proposal.summary.contains("Thread vid") && proposal.summary.contains("interrupt"),
            "{}",
            proposal.summary
        );
        let untouched = rt
            .snapshot()
            .sessions
            .into_iter()
            .find(|s| s.id == "vid")
            .unwrap();
        assert!(
            untouched.messages.is_empty()
                && !untouched.commander_watch
                && rt.queue_state("vid").1.is_empty()
        );
        assert_eq!(
            dispatch(
                &rt,
                "freddai_send_message",
                args(json!({"mode":"interrupt"})),
                &chief
            )
            .unwrap()["proposal_id"],
            held["proposal_id"],
            "a retry returns the same card"
        );
        // Refusals say what is wrong (held or not).
        user_thread(&rt, "old", &target.id, "archived", json!({"archived":true}));
        user_thread(
            &rt,
            "scout",
            &target.id,
            "done",
            json!({"origin":{"kind":"scout_run"}}),
        );
        for (thread, needle) in [
            ("nope", "Thread not found"),
            ("old", "archived"),
            ("chief", "Master Chief cannot message"),
            ("scout", "Legacy Scout"),
        ] {
            for user_requested in [true, false] {
                let r = dispatch(&rt, "freddai_send_message", json!({"thread":thread,"prompt":"x","request_id":format!("r-{thread}-{user_requested}"),"user_requested":user_requested}), &chief).unwrap();
                assert_eq!(r["ok"], false, "{thread}: {r}");
                assert!(
                    r["error"].as_str().unwrap().contains(needle),
                    "{thread}: {r}"
                );
            }
        }
        // User requested: starts the idle thread at once, keeps its origin, marks the watch, links a to-do.
        let sent = dispatch(
            &rt,
            "freddai_send_message",
            args(json!({"user_requested":true})),
            &chief,
        )
        .unwrap();
        assert_eq!(
            (sent["delivered"].as_str(), sent["watching"].as_bool()),
            (Some("started"), Some(true)),
            "{sent}"
        );
        assert_eq!(sent["link"], "freddai://thread/vid");
        let session = rt
            .snapshot()
            .sessions
            .into_iter()
            .find(|s| s.id == "vid")
            .unwrap();
        assert_eq!(
            session.origin,
            Some(Origin {
                kind: "user".into(),
                thread: None
            }),
            "origin is not overwritten"
        );
        assert!(session.commander_watch);
        let message = session.messages.iter().find(|m| m.role == "user").unwrap();
        assert_eq!(
            (message.text.as_str(), message.origin.as_deref()),
            ("Also upload it", Some(ORIGIN_HOST))
        );
        let todo = store.todo_for_thread("vid").unwrap().expect("to-do linked");
        assert_eq!(todo.owner, "thread");
        // Same request_id sends once.
        let again = dispatch(
            &rt,
            "freddai_send_message",
            args(json!({"user_requested":true})),
            &chief,
        )
        .unwrap();
        assert_eq!(again["replayed"], true, "{again}");
        assert_eq!(
            rt.snapshot()
                .sessions
                .iter()
                .find(|s| s.id == "vid")
                .unwrap()
                .messages
                .iter()
                .filter(|m| m.role == "user")
                .count(),
            1
        );
        // The offline turn fails: the watched thread wakes Commander and the to-do needs review.
        wait_for("watched completion recorded", || {
            crate::commander_autonomy::pending_completions(&store)
                .iter()
                .any(|c| c.id == "vid" && !c.is_attention())
                && store
                    .todo_for_thread("vid")
                    .unwrap()
                    .is_some_and(|t| t.status == "needs_review")
        });
        // Delivered: the watch is released because no Commander message is left in flight.
        assert!(rt
            .snapshot()
            .sessions
            .iter()
            .find(|s| s.id == "vid")
            .unwrap()
            .commander_pending
            .is_empty());
        rt.commander_watch_release(&["vid".to_string()]);
        assert!(
            !rt.snapshot()
                .sessions
                .iter()
                .find(|s| s.id == "vid")
                .unwrap()
                .commander_watch
        );
        // An unwatched user thread finishing never wakes Commander.
        user_thread(&rt, "plain", &target.id, "failed", json!({}));
        crate::commander::on_turn_finished(&rt, "plain");
        assert!(!crate::commander_autonomy::pending_completions(&store)
            .iter()
            .any(|c| c.id == "plain"));
        assert!(store.todo_for_thread("plain").unwrap().is_none());
        let _ = fs::remove_dir_all(root);
        let _ = commander;
    }
    #[test]
    fn approving_a_held_send_delivers_it_and_links_the_todo() {
        use crate::mcp::dispatch;
        let (root, rt, target, _commander, chief, _other) = chief_fixture();
        user_thread(&rt, "vid", &target.id, "done", json!({}));
        let store = crate::commander::store(&rt).unwrap();
        let todo = dispatch(
            &rt,
            "freddai_todo_add",
            json!({"title":"Finish the video","project":target.id}),
            &chief,
        )
        .unwrap();
        let held = dispatch(&rt, "freddai_propose", json!({"tool":"freddai_send_message","arguments":{"thread":"vid","prompt":"Add captions","todo_id":todo["todo"]["id"]},"summary":"Ask the video thread to add captions"}), &chief).unwrap();
        assert_eq!(held["held"], true, "{held}");
        assert!(
            rt.snapshot()
                .sessions
                .iter()
                .find(|s| s.id == "vid")
                .unwrap()
                .messages
                .is_empty(),
            "nothing sent before approval"
        );
        let approved = crate::commander::respond(
            &rt,
            held["proposal_id"].as_str().unwrap(),
            true,
            Some("Add burned-in captions"),
        )
        .unwrap();
        assert_eq!(approved.status, "approved", "{:?}", approved.error);
        assert_eq!(approved.thread.as_deref(), Some("vid"));
        let session = rt
            .snapshot()
            .sessions
            .into_iter()
            .find(|s| s.id == "vid")
            .unwrap();
        assert!(session.commander_watch);
        assert_eq!(
            session
                .messages
                .iter()
                .find(|m| m.role == "user")
                .unwrap()
                .text
                .as_str(),
            "Add burned-in captions"
        );
        assert_eq!(
            store.todo_for_thread("vid").unwrap().unwrap().id,
            todo["todo"]["id"].as_str().unwrap()
        );
        let _ = fs::remove_dir_all(root);
    }
    #[test]
    fn email_followup_files_one_held_start_task_that_approves_in_normal_mode_and_never_duplicates()
    {
        use crate::google::followups::{Sink, Suggestion};
        let (root, rt, target, _commander, _chief, _other) = chief_fixture();
        let store = crate::commander::store(&rt).unwrap();
        let suggestion = Suggestion {
            project: target.id.clone(),
            request_id: "email-a@x.com-m1".into(),
            summary: "follow up on an email from Bob: Reply".into(),
            prompt: "Draft a reply.".into(),
            source: json!({"kind":"email","account":"a@x.com","message_id":"m1"}),
        };
        rt.file(&suggestion).unwrap();
        let all = store.proposals().unwrap();
        assert_eq!(all.len(), 1);
        assert_eq!(
            (all[0].status.as_str(), all[0].tool.as_str()),
            ("pending", "freddai_start_task")
        );
        assert_eq!(all[0].source.as_ref().unwrap()["message_id"], "m1");
        assert!(all[0].arguments.get("user_requested").is_none());
        // A retry while pending is the same card.
        rt.file(&suggestion).unwrap();
        assert_eq!(store.proposals().unwrap().len(), 1);
        // Approval validates against the tool schema and starts the thread (offline provider: it fails later, not here).
        let approved = crate::commander::respond(&rt, &all[0].id, true, None).unwrap();
        assert_eq!(approved.status, "approved", "{:?}", approved.error);
        let thread = approved.thread.clone().expect("thread started");
        let session = rt
            .snapshot()
            .sessions
            .into_iter()
            .find(|s| s.id == thread)
            .unwrap();
        assert_ne!(
            session.options.permission_mode,
            Some(PermissionMode::Bypass)
        );
        // After approval the same email is not suggested again; nor after a decline.
        rt.file(&suggestion).unwrap();
        assert_eq!(
            store.proposals().unwrap().len(),
            1,
            "approved email must not produce a second proposal"
        );
        let other = Suggestion {
            request_id: "email-a@x.com-m2".into(),
            ..suggestion.clone()
        };
        rt.file(&other).unwrap();
        let second = store
            .proposals()
            .unwrap()
            .into_iter()
            .find(|p| p.arguments["request_id"] == "email-a@x.com-m2")
            .unwrap();
        crate::commander::respond(&rt, &second.id, false, None).unwrap();
        rt.file(&other).unwrap();
        assert_eq!(
            store.proposals().unwrap().len(),
            2,
            "declined email must not produce a second proposal"
        );
        let _ = fs::remove_dir_all(root);
    }
    #[test]
    fn watch_stays_until_the_last_commander_message_finishes() {
        let (root, rt, target, _commander, _chief, _other) = chief_fixture();
        user_thread(
            &rt,
            "t",
            &target.id,
            "done",
            json!({"commander_watch":true,"commander_pending":["k1","k2"],"requests":["k1"]}),
        );
        let queue = |ids: &[&str]| {
            let mut i = rt.0.lock().unwrap();
            i.db.queues.retain(|q| q.session != "t");
            i.db.queues.push(ThreadQueue {
                session: "t".into(),
                paused: false,
                pause_reason: None,
                error: None,
                messages: ids
                    .iter()
                    .map(|k| QueuedMessage {
                        id: k.to_string(),
                        prompt: "p".into(),
                        options: LaunchOptions::default(),
                    })
                    .collect(),
            });
        };
        let pending = || {
            rt.snapshot()
                .sessions
                .iter()
                .find(|s| s.id == "t")
                .unwrap()
                .commander_pending
                .clone()
        };
        queue(&["k2"]);
        // k1 ran in this turn, k2 is still queued: wake for k1, keep watching.
        assert_eq!(
            rt.commander_watch_settle("t", "done"),
            WatchOutcome::Deliver
        );
        assert_eq!(pending(), vec!["k2".to_string()]);
        rt.commander_watch_release(&["t".to_string()]);
        assert!(
            rt.snapshot()
                .sessions
                .iter()
                .find(|s| s.id == "t")
                .unwrap()
                .commander_watch,
            "k2 is still outstanding"
        );
        // A turn that is not Commander's (k2 not yet dispatched) is ignored, unless it failed.
        assert_eq!(rt.commander_watch_settle("t", "done"), WatchOutcome::Ignore);
        assert_eq!(
            rt.commander_watch_settle("t", "failed"),
            WatchOutcome::Deliver
        );
        assert_eq!(pending(), vec!["k2".to_string()]);
        // k2 dispatched and finished: deliver, then the release clears the watch.
        queue(&[]);
        rt.0.lock()
            .unwrap()
            .db
            .sessions
            .iter_mut()
            .find(|s| s.id == "t")
            .unwrap()
            .requests
            .push("k2".into());
        assert_eq!(
            rt.commander_watch_settle("t", "done"),
            WatchOutcome::Deliver
        );
        assert!(pending().is_empty());
        rt.commander_watch_release(&["t".to_string()]);
        assert!(
            !rt.snapshot()
                .sessions
                .iter()
                .find(|s| s.id == "t")
                .unwrap()
                .commander_watch
        );
        assert_eq!(
            rt.commander_watch_settle("t", "done"),
            WatchOutcome::NotWatched
        );
        // The user stopping the thread drops the watch without a wake.
        user_thread(
            &rt,
            "s",
            &target.id,
            "interrupted",
            json!({"commander_watch":true,"commander_pending":["k9"],"requests":["k9"]}),
        );
        assert_eq!(
            rt.commander_watch_settle("s", "interrupted"),
            WatchOutcome::Dropped
        );
        assert!(
            !rt.snapshot()
                .sessions
                .iter()
                .find(|s| s.id == "s")
                .unwrap()
                .commander_watch
        );
        let _ = fs::remove_dir_all(root);
    }
    #[test]
    fn watched_thread_waiting_for_approval_wakes_commander_exactly_once() {
        let (root, rt, target, _commander, _chief, _other) = chief_fixture();
        user_thread(
            &rt,
            "w",
            &target.id,
            "running",
            json!({"commander_watch":true,"commander_pending":["k1"]}),
        );
        user_thread(&rt, "u", &target.id, "running", json!({}));
        let store = crate::commander::store(&rt).unwrap();
        let ask = json!({"type":"control_request","request_id":"q1","request":{"subtype":"can_use_tool","tool_name":"AskUserQuestion","input":{"questions":[{"question":"Which DB?"}]}}});
        let bash = json!({"type":"control_request","request_id":"b1","request":{"subtype":"can_use_tool","tool_name":"Bash","input":{"command":"rm -rf build"}}});
        for thread in ["w", "u"] {
            rt.update(thread, |s| {
                s.pending = Some(bash.clone());
                s.status = "waiting".into();
            });
        }
        // Only the watched thread is recorded; the same card shown again does not wake twice.
        rt.update("w", |s| {
            s.pending = None;
            s.status = "running".into();
        });
        rt.update("w", |s| {
            s.pending = Some(bash.clone());
            s.status = "waiting".into();
        });
        let recorded = crate::commander_autonomy::pending_completions(&store);
        assert_eq!(recorded.len(), 1, "{recorded:?}");
        assert!(
            recorded[0].is_attention()
                && recorded[0].id == "w"
                && recorded[0].detail.contains("rm -rf build"),
            "{recorded:?}"
        );
        // A second, different card is its own wake; after delivery a repeat of the first still stays quiet.
        rt.update("w", |s| {
            s.pending = Some(ask.clone());
            s.status = "waiting".into();
        });
        let recorded = crate::commander_autonomy::pending_completions(&store);
        assert_eq!(recorded.len(), 1, "same thread, one pending notice");
        crate::commander_autonomy::with_state_for_test(&store, |s| s.pending_completions.clear());
        rt.update("w", |s| {
            s.pending = Some(bash.clone());
            s.status = "waiting".into();
        });
        assert!(
            crate::commander_autonomy::pending_completions(&store).is_empty(),
            "already announced"
        );
        // The wake text tells Commander it cannot approve and to relay the ask with the link.
        let q = crate::commander::attention_detail(&ask);
        assert_eq!(q.0, "question");
        let message = crate::commander_autonomy::completion_message(&[
            crate::commander_autonomy::Completion {
                id: "w".into(),
                title: "Thread w".into(),
                status: "waiting".into(),
                kind: "attention".into(),
                detail: q.1.clone(),
                ..Default::default()
            },
        ]);
        assert!(
            message.contains("cannot approve")
                && message.contains("Which DB?")
                && message.contains("thread w")
                && message.contains("link"),
            "{message}"
        );
        assert!(
            !message.contains("light review"),
            "attention is not a completion review"
        );
        let _ = fs::remove_dir_all(root);
    }
    #[test]
    fn interrupt_steers_a_running_thread_and_acts_like_queue_when_idle() {
        use crate::mcp::dispatch;
        let (root, rt, target, _commander, chief, _other) = chief_fixture();
        // Idle thread: interrupt behaves like queue and says so.
        user_thread(&rt, "idle", &target.id, "done", json!({}));
        let r = dispatch(&rt, "freddai_send_message", json!({"thread":"idle","prompt":"Stop that","mode":"interrupt","request_id":"i1","user_requested":true}), &chief).unwrap();
        assert!(
            matches!(r["delivered"].as_str(), Some("started" | "queued")),
            "{r}"
        );
        assert!(r["note"].as_str().unwrap().contains("not running"), "{r}");
        // Running thread, queue mode: waits in the queue behind the current turn.
        user_thread(&rt, "busy", &target.id, "running", json!({}));
        let (tx, rx) = mpsc::channel();
        rt.0.lock().unwrap().running.insert("busy".into(), tx);
        let queued = dispatch(
            &rt,
            "freddai_send_message",
            json!({"thread":"busy","prompt":"Then upload","request_id":"q1","user_requested":true}),
            &chief,
        )
        .unwrap();
        assert_eq!(queued["delivered"], "queued", "{queued}");
        assert!(rt
            .queue_state("busy")
            .1
            .contains(&format!("{}q1", crate::commander::SEND_KEY_PREFIX)));
        // Running thread, interrupt mode: goes through the real steer path (Control::Steer) and is acknowledged.
        let steer = std::thread::spawn(move || {
            let Ok(Control::Steer(message, ack)) = rx.recv_timeout(Duration::from_secs(5)) else {
                panic!("no steer control sent")
            };
            let prompt = message.prompt.clone();
            let host = message.options.host_composed;
            ack.send(Ok(())).unwrap();
            (prompt, host)
        });
        let r = dispatch(&rt, "freddai_send_message", json!({"thread":"busy","prompt":"Wait, use blue","mode":"interrupt","request_id":"i2","user_requested":true}), &chief).unwrap();
        assert_eq!(r["delivered"], "interrupted", "{r}");
        assert!(r.get("note").is_none());
        assert_eq!(
            steer.join().unwrap(),
            ("Wait, use blue".to_string(), true),
            "the steered message is host-composed (shown as sent by Commander)"
        );
        // A steer the agent rejects is an error naming the cause, nothing is queued and a fresh watch is undone.
        user_thread(&rt, "busy2", &target.id, "running", json!({}));
        let (tx2, rx2) = mpsc::channel();
        rt.0.lock().unwrap().running.insert("busy2".into(), tx2);
        let rejector = std::thread::spawn(move || {
            let Ok(Control::Steer(_, ack)) = rx2.recv_timeout(Duration::from_secs(5)) else {
                panic!("no steer control")
            };
            ack.send(Err("Synthetic steering rejection".into()))
                .unwrap();
        });
        let bad = dispatch(&rt, "freddai_send_message", json!({"thread":"busy2","prompt":"Change it","mode":"interrupt","request_id":"i3","user_requested":true}), &chief).unwrap();
        assert_eq!(bad["ok"], false);
        assert!(
            bad["error"]
                .as_str()
                .unwrap()
                .contains("Could not deliver the message")
                && bad["error"]
                    .as_str()
                    .unwrap()
                    .contains("Synthetic steering rejection"),
            "{bad}"
        );
        let s = rt
            .snapshot()
            .sessions
            .into_iter()
            .find(|s| s.id == "busy2")
            .unwrap();
        assert!(
            !s.commander_watch
                && s.commander_pending.is_empty()
                && rt.queue_state("busy2").1.is_empty()
        );
        rejector.join().unwrap();
        rt.0.lock().unwrap().running.clear();
        let _ = fs::remove_dir_all(root);
    }
    #[test]
    fn commander_threads_cannot_edit_or_run_shell_on_claude() {
        let mut s: Session = serde_json::from_value(json!({"id":"t","project":"p","account":"a","title":"T","status":"starting","updated":1,"provider_id":"resume-1","messages":[],"pending":null,"error":null,"options":{"model":"m1","effort":"high"}})).unwrap();
        let normal = claude_args(&s, false);
        assert!(!normal.iter().any(|a| a == "--disallowedTools"));
        assert!(
            normal.iter().any(|a| a == "--replay-user-messages"),
            "steering relies on the CLI echoing consumed messages"
        );
        assert!(normal.windows(2).any(|w| w
            == [
                "--append-system-prompt",
                &protocol::conversation_instructions(false)
            ]));
        assert!(
            normal.windows(2).any(|w| w == ["--model", "m1"])
                && normal.windows(2).any(|w| w == ["--resume", "resume-1"])
        );
        s.options.permission_mode = Some(PermissionMode::Ask);
        let restricted = claude_args(&s, true);
        let at = restricted
            .iter()
            .position(|a| a == "--disallowedTools")
            .unwrap();
        let denied: Vec<_> = restricted[at + 1].split(',').collect();
        for tool in ["Edit", "Write", "MultiEdit", "NotebookEdit", "Bash"] {
            assert!(denied.contains(&tool), "{tool}");
        }
        for tool in ["Read", "Grep", "Glob"] {
            assert!(!denied.contains(&tool), "{tool}");
        }
        assert!(restricted
            .windows(2)
            .any(|w| w == ["--allowedTools", "mcp__freddai"]));
        assert!(restricted
            .windows(2)
            .any(|w| w == ["--append-system-prompt", protocol::CONVERSATIONAL_IDENTITY]));
        assert!(restricted
            .windows(2)
            .any(|w| w == ["--permission-mode", "default"]));
        // Commander keeps its list; a restricted run also loses web access and sub-agents.
        for tool in ["WebFetch", "WebSearch", "Task"] {
            assert!(
                !denied.contains(&tool),
                "commander list is unchanged: {tool}"
            );
        }
        s.options.restricted = true;
        let strict = claude_args(&s, true);
        let at = strict
            .iter()
            .position(|a| a == "--disallowedTools")
            .unwrap();
        let denied: Vec<_> = strict[at + 1].split(',').collect();
        for tool in [
            "Edit",
            "Write",
            "MultiEdit",
            "NotebookEdit",
            "Bash",
            "WebFetch",
            "WebSearch",
            "Task",
        ] {
            assert!(denied.contains(&tool), "{tool}");
        }
    }
}

#[cfg(test)]
mod memory_regression_tests {
    use super::tests::cleanup;
    use super::*;

    #[test]
    fn transcript_snapshots_share_unchanged_text_and_isolate_writes() {
        let original: Message = serde_json::from_value(json!({
            "id": "tool", "role": "tool", "text": "output".repeat(200_000)
        }))
        .unwrap();
        let mut copy = original.clone();
        assert_eq!(
            original.text.as_ptr(),
            copy.text.as_ptr(),
            "snapshot must not duplicate large transcript buffers"
        );
        copy.text.push_str(" appended");
        assert!(!original.text.ends_with(" appended"));
        assert!(copy.text.ends_with(" appended"));
        assert_eq!(
            serde_json::to_value(&original).unwrap()["text"],
            original.text.as_str()
        );
    }

    #[test]
    fn critical_update_does_not_hold_lock_during_write() {
        let root = std::env::temp_dir().join(id());
        let rt = Runtime::open(root.clone()).unwrap();
        {
            let mut i = rt.0.lock().unwrap();
            for n in 0..2 {
                let mut session: Session = serde_json::from_value(json!({"id":format!("big{n}"),"project":"p","account":"a","title":"big","status":"idle","updated":1,"messages":[],"pending":null,"error":null})).unwrap();
                session.messages.push(Message {
                    id: "m".into(),
                    role: "assistant".into(),
                    text: "x".repeat(8 << 20).into(),
                    attachments: vec![],
                    origin: None,
                    at: None,
                    full: None,
                    quotes: vec![],
                });
                i.db.sessions.push(session);
            }
        }
        let started = std::time::Instant::now();
        rt.flush().unwrap();
        let write = started.elapsed();
        if write < Duration::from_millis(50) {
            eprintln!(
                "skipping: workspace write took {write:?}, too fast to measure lock contention"
            );
            cleanup(&root);
            return;
        }
        let done = Arc::new(AtomicBool::new(false));
        let reader = {
            let (rt, done) = (rt.clone(), done.clone());
            std::thread::spawn(move || {
                let mut worst = Duration::ZERO;
                while !done.load(Ordering::SeqCst) {
                    let t = std::time::Instant::now();
                    let _ = rt.root_dir();
                    worst = worst.max(t.elapsed());
                    std::thread::sleep(Duration::from_millis(2));
                }
                worst
            })
        };
        std::thread::sleep(Duration::from_millis(20));
        rt.update("big0", |s| s.status = "running".into());
        // The persister writes it without waiting for its backoff.
        let deadline = std::time::Instant::now() + Duration::from_secs(10);
        let mut persisted = false;
        while std::time::Instant::now() < deadline {
            let raw = crate::workspace_store::read_value(&root)
                .unwrap()
                .to_string()
                .into_bytes();
            if raw.windows(18).any(|w| w == b"\"status\":\"running\"") {
                persisted = true;
                break;
            }
            std::thread::sleep(Duration::from_millis(50));
        }
        done.store(true, Ordering::SeqCst);
        let worst = reader.join().unwrap();
        assert!(persisted, "critical change never reached workspace.db");
        eprintln!("write={write:?} worst_read={worst:?}");
        assert!(
            worst < write / 3,
            "reads blocked {worst:?} during a {write:?} write"
        );
        cleanup(&root);
    }
    #[test]
    fn record_dispatch_persists_before_returning() {
        use crate::execution::{Attempt, State};
        let root = std::env::temp_dir().join(id());
        let rt = Runtime::open(root.clone()).unwrap();
        {
            let mut i = rt.0.lock().unwrap();
            let mut session: Session = serde_json::from_value(json!({"id":"s","project":"p","account":"a","title":"t","status":"running","updated":1,"messages":[],"requests":["r"]})).unwrap();
            session.executions.push(Attempt {
                id: "r".into(),
                request_id: Some("r".into()),
                provider: "fixture".into(),
                account: "a".into(),
                owner_host: "h".into(),
                provider_session: None,
                working_directory: "/w".into(),
                accepted_at: 1,
                dispatched_at: None,
                finished_at: None,
                state: State::Accepted,
                stop_cause: None,
                effects_uncertain: false,
            });
            i.db.sessions.push(session);
        }
        rt.flush().unwrap();
        // A failed write restores the previous attempt state and reports the error.
        crate::workspace_store::fail_writes_for_tests(&root, true);
        assert!(rt.record_dispatch("s").is_err());
        assert_eq!(
            rt.snapshot().sessions[0].executions[0].state,
            State::Accepted
        );
        crate::workspace_store::fail_writes_for_tests(&root, false);
        rt.record_dispatch("s").unwrap();
        let stored: Value = crate::workspace_store::read_value(&root).unwrap();
        assert_eq!(
            stored["sessions"][0]["executions"][0]["state"],
            serde_json::to_value(State::Dispatched).unwrap()
        );
        assert!(stored["sessions"][0]["executions"][0]["dispatched_at"].is_u64());
        cleanup(&root);
    }
}

#[cfg(test)]
mod lazy_transcript_tests {
    use super::tests::cleanup;
    use super::*;

    fn big_output(tag: &str) -> String {
        json!({"type":"tool_use","id":tag,"name":"Bash","result": format!("{tag} {}", "é🦀 line\n".repeat(2000))}).to_string()
    }
    fn thread(id: &str, status: &str, updated: u64, messages: Value) -> Value {
        json!({"id":id,"project":"p","account":"acct","title":id,"status":status,"updated":updated,"provider_id":"prov",
            "messages":messages,"pending":null,"error":null})
    }
    /// A legacy workspace.json imported on open (the first-start path).
    fn workspace(sessions: Vec<Value>) -> PathBuf {
        let root = std::env::temp_dir().join(id());
        fs::create_dir_all(&root).unwrap();
        let ws = json!({"accounts":[{"id":"acct","name":"A","provider":"claude","color":"#fff"}],
            "projects":[{"id":"p","name":"P","path":"/tmp/p","color":"#fff","policy":"inherit","account":null,"last":null}],
            "preferences":{},"schedules":[],"queues":[],"sessions":sessions});
        fs::write(
            root.join(crate::workspace_store::LEGACY_JSON),
            ws.to_string(),
        )
        .unwrap();
        root
    }
    fn loaded(rt: &Runtime) -> Vec<String> {
        rt.0.lock()
            .unwrap()
            .db
            .sessions
            .iter()
            .filter(|s| s.messages_loaded)
            .map(|s| s.id.clone())
            .collect()
    }
    fn msgs(texts: &[(&str, &str)]) -> Value {
        Value::Array(
            texts
                .iter()
                .enumerate()
                .map(|(i, (role, text))| json!({"id":format!("m{i}"),"role":role,"text":text}))
                .collect(),
        )
    }

    #[test]
    fn start_loads_no_transcripts_restart_normalises_and_opening_loads_one() {
        let root = workspace(vec![
            thread(
                "t1",
                "done",
                now(),
                msgs(&[("user", "first question"), ("assistant", "first answer")]),
            ),
            thread("t2", "running", now(), msgs(&[("user", "long job")])),
            thread("t3", "idle", now(), msgs(&[("user", "third")])),
        ]);
        let rt = Runtime::open(root.clone()).unwrap();
        assert!(loaded(&rt).is_empty(), "host start loads no transcript");
        let snap = rt.snapshot();
        let t2 = snap.sessions.iter().find(|s| s.id == "t2").unwrap();
        assert_eq!(
            t2.status, "interrupted",
            "in-flight turn marked Interrupted without its transcript"
        );
        assert!(t2
            .error
            .as_deref()
            .is_some_and(|e| e.contains("Freddai closed")));
        assert!(loaded(&rt).is_empty(), "normalisation loaded nothing");
        // Thread list data comes from the row summary.
        let t1 = snap.sessions.iter().find(|s| s.id == "t1").unwrap();
        let summary = t1.summary.as_ref().unwrap();
        assert_eq!((summary.message_count, summary.user_message_count), (2, 1));
        assert_eq!(summary.last_assistant_text.as_deref(), Some("first answer"));
        // Opening one thread loads exactly that transcript.
        let (value, ..) = rt.snapshot_for_desktop(0, None, &["t1".into()], None);
        assert_eq!(loaded(&rt), vec!["t1".to_string()]);
        let sent = value["sessions"]
            .as_array()
            .unwrap()
            .iter()
            .find(|s| s["id"] == "t1")
            .unwrap();
        assert_eq!(sent["messages"].as_array().unwrap().len(), 2);
        assert_eq!(sent["transcriptLoaded"], true);
        // A flush with unloaded threads deletes nothing.
        rt.flush().unwrap();
        drop(rt);
        let disk = crate::workspace_store::read_value(&root).unwrap();
        assert_eq!(disk["sessions"][1]["messages"].as_array().unwrap().len(), 1);
        assert_eq!(disk["sessions"][2]["messages"][0]["text"], "third");
        assert_eq!(disk["sessions"][1]["status"], "interrupted");
        cleanup(&root);
    }

    #[test]
    fn lru_eviction_never_loses_an_unflushed_edit() {
        let n = MAX_LOADED_TRANSCRIPTS + 6;
        let root = workspace(
            (0..n)
                .map(|k| {
                    thread(
                        &format!("t{k}"),
                        "done",
                        now(),
                        msgs(&[("user", "q"), ("assistant", "a")]),
                    )
                })
                .collect(),
        );
        let rt = Runtime::open(root.clone()).unwrap();
        {
            let mut i = rt.0.lock().unwrap();
            i.g.load_transcript("t0").unwrap();
            let s = i.g.db.sessions.iter_mut().find(|s| s.id == "t0").unwrap();
            s.messages.push(Message {
                id: "edit".into(),
                role: "assistant".into(),
                text: "unsaved edit".into(),
                attachments: vec![],
                origin: None,
                at: None,
                full: None,
                quotes: vec![],
            });
            for k in 1..n {
                i.g.load_transcript(&format!("t{k}")).unwrap();
            }
            let t0 = i.g.db.sessions.iter().find(|s| s.id == "t0").unwrap();
            assert!(
                t0.messages_loaded && t0.messages.len() == 3,
                "a dirty transcript is never evicted"
            );
            let count = i.g.db.sessions.iter().filter(|s| s.messages_loaded).count();
            assert!(count <= MAX_LOADED_TRANSCRIPTS + 1, "loaded={count}");
            i.g.dirty.store(true, Ordering::SeqCst);
        }
        rt.flush().unwrap();
        rt.0.lock().unwrap().evict_transcripts();
        // Once flushed it may go; the edit is on disk either way.
        assert_eq!(rt.thread_messages("t0").unwrap().len(), 3);
        drop(rt);
        let disk = crate::workspace_store::read_value(&root).unwrap();
        assert_eq!(disk["sessions"][0]["messages"][2]["text"], "unsaved edit");
        cleanup(&root);
    }

    /// One `snapshot_since` call through the host dispatcher, as the desktop sends it.
    fn poll(rt: &Runtime, revision: u64, open: &[&str], have: Option<&[&str]>) -> Value {
        let mut p = json!({"revision":revision,"hostId":rt.boot_id(),"openThreads":open});
        if let Some(h) = have {
            p["loadedThreads"] = json!(h);
        }
        crate::host::dispatch(rt, "snapshot_since", p).unwrap()
    }
    fn sent<'a>(reply: &'a Value, id: &str) -> Option<&'a Value> {
        reply["sessions"]
            .as_array()
            .and_then(|s| s.iter().find(|s| s["id"] == id))
    }
    fn three_idle_threads() -> (Runtime, PathBuf) {
        let many: Vec<(&str, &str)> = (0..30)
            .map(|k| {
                if k % 2 == 0 {
                    ("user", "q")
                } else {
                    ("assistant", "a")
                }
            })
            .collect();
        let root = workspace(vec![
            thread("x", "done", now(), msgs(&many)),
            thread(
                "y",
                "done",
                now(),
                msgs(&[("user", "y?"), ("assistant", "y!")]),
            ),
            thread("z", "done", now(), msgs(&[("user", "z?")])),
        ]);
        (Runtime::open(root.clone()).unwrap(), root)
    }

    #[test]
    fn opening_an_idle_thread_at_the_current_revision_sends_its_whole_transcript() {
        let (rt, root) = three_idle_threads();
        // Step 1: home poll, no thread open: every thread is a summary.
        let home = crate::host::dispatch(
            &rt,
            "snapshot_since",
            json!({"revision":0,"openThreads":[]}),
        )
        .unwrap();
        let r = home["revision"].as_u64().unwrap();
        assert_eq!(
            sent(&home, "x").unwrap()["messages"]
                .as_array()
                .unwrap()
                .len(),
            0
        );
        assert_eq!(sent(&home, "x").unwrap()["summary"]["message_count"], 30);
        // Step 2 (the production repro): same revision, thread x now open, older client (no loadedThreads).
        let open = poll(&rt, r, &["x"], None);
        assert_ne!(
            open["unchanged"], true,
            "opening an unloaded thread must not be answered `unchanged`"
        );
        let x = sent(&open, "x").expect("the opened thread is in the reply");
        assert_eq!(x["messages"].as_array().unwrap().len(), 30);
        assert_eq!(x["summary"]["message_count"], 30);
        assert_eq!(x["transcriptLoaded"], true);
        assert!(
            open.get("messageIds").is_none_or(|m| m.get("x").is_none()),
            "no delta on top of an empty base"
        );
        // Same with the current protocol (client says it holds nothing yet).
        let r2 = open["revision"].as_u64().unwrap();
        let again = poll(&rt, r2, &["x"], Some(&[]));
        assert_eq!(
            sent(&again, "x").unwrap()["messages"]
                .as_array()
                .unwrap()
                .len(),
            30
        );
        // Once the client holds it, an idle poll is `unchanged` again (no resend every tick).
        assert_eq!(poll(&rt, r2, &["x"], Some(&["x"]))["unchanged"], true);
        cleanup(&root);
    }

    #[test]
    fn second_client_opening_an_already_loaded_thread_gets_all_messages() {
        let (rt, root) = three_idle_threads();
        // Client A opens x (loads it).
        let a = poll(&rt, 0, &["x"], Some(&[]));
        assert_eq!(
            sent(&a, "x").unwrap()["messages"].as_array().unwrap().len(),
            30
        );
        // Client B was at the current revision with nothing open, then opens x: nothing is loaded by
        // this request and nothing changed, yet B must get the whole transcript.
        let rb = crate::host::dispatch(
            &rt,
            "snapshot_since",
            json!({"revision":0,"openThreads":[]}),
        )
        .unwrap()["revision"]
            .as_u64()
            .unwrap();
        let b = poll(&rt, rb, &["x"], Some(&[]));
        assert_ne!(b["unchanged"], true);
        assert_eq!(
            sent(&b, "x").unwrap()["messages"].as_array().unwrap().len(),
            30
        );
        cleanup(&root);
    }

    #[test]
    fn evicted_then_reopened_thread_is_sent_whole() {
        let (rt, root) = three_idle_threads();
        let first = poll(&rt, 0, &["x"], Some(&[]));
        let r = first["revision"].as_u64().unwrap();
        // The client navigates away; the transcript is evicted once no client shows it.
        {
            let mut i = rt.0.lock().unwrap();
            i.g.client_open.clear();
            let storage = i.g.storage.clone();
            let s = i.g.db.sessions.iter_mut().find(|s| s.id == "x").unwrap();
            assert!(storage.evict_if_clean("x", &s.messages));
            s.messages = Vec::new();
            s.messages_loaded = false;
        }
        assert!(!loaded(&rt).contains(&"x".to_string()));
        let home = poll(&rt, r, &[], Some(&[]));
        let r = home["revision"].as_u64().unwrap();
        // Reopen at the current revision, older client and current client alike.
        let legacy = poll(&rt, r, &["x"], None);
        assert_eq!(
            sent(&legacy, "x").expect("reopened thread sent")["messages"]
                .as_array()
                .unwrap()
                .len(),
            30
        );
        let current = poll(&rt, legacy["revision"].as_u64().unwrap(), &["x"], Some(&[]));
        assert_eq!(
            sent(&current, "x").unwrap()["messages"]
                .as_array()
                .unwrap()
                .len(),
            30
        );
        cleanup(&root);
    }

    #[test]
    fn new_message_on_a_thread_the_client_does_not_hold_is_never_a_delta_on_empty() {
        let (rt, root) = three_idle_threads();
        let home = poll(&rt, 0, &[], Some(&[]));
        let r = home["revision"].as_u64().unwrap();
        // A message arrives for y while the client shows only summaries (loads y on the host).
        rt.message("y", "new".into(), "assistant", "fresh".into(), false);
        let closed = poll(&rt, r, &[], Some(&[]));
        let y = sent(&closed, "y").unwrap();
        assert_eq!(
            y["messages"].as_array().unwrap().len(),
            0,
            "closed thread: summary only"
        );
        assert_eq!(y["summary"]["message_count"], 3);
        assert!(closed
            .get("messageIds")
            .is_none_or(|m| m.get("y").is_none()));
        // The client opens y at that revision without holding its messages: full list, no delta.
        let r = closed["revision"].as_u64().unwrap();
        rt.message("y", "new2".into(), "assistant", "fresher".into(), false);
        let open = poll(&rt, r, &["y"], Some(&[]));
        let y = sent(&open, "y").unwrap();
        assert_eq!(y["messages"].as_array().unwrap().len(), 4);
        assert!(
            open.get("messageIds").is_none_or(|m| m.get("y").is_none()),
            "no delta on an empty base"
        );
        // Once held, the next new message is a proper delta carrying only the new message.
        let r = open["revision"].as_u64().unwrap();
        rt.message("y", "new3".into(), "assistant", "freshest".into(), false);
        let delta = poll(&rt, r, &["y"], Some(&["y"]));
        let y = sent(&delta, "y").unwrap();
        assert_eq!(y["messages"].as_array().unwrap().len(), 1);
        assert_eq!(delta["messageIds"]["y"].as_array().unwrap().len(), 5);
        cleanup(&root);
    }

    #[test]
    fn search_finds_text_in_an_unloaded_thread() {
        let root = workspace(vec![
            thread("t1", "done", now(), msgs(&[("user", "nothing here")])),
            thread(
                "t2",
                "done",
                now(),
                msgs(&[
                    ("user", "where is the zebra migration"),
                    ("assistant", "the zebra lives in storage"),
                ]),
            ),
        ]);
        let rt = Runtime::open(root.clone()).unwrap();
        let hits = crate::mcp::dispatch(
            &rt,
            "freddai_search_history",
            json!({"query":"zebra"}),
            &crate::mcp::Context::default(),
        )
        .unwrap();
        let items = hits["items"].as_array().unwrap();
        assert_eq!(items.len(), 2, "{hits}");
        assert!(items.iter().all(|h| h["thread"] == "t2"));
        assert_eq!(items[0]["message_offset"], 0);
        assert!(
            loaded(&rt).is_empty(),
            "search streamed from storage without loading transcripts"
        );
        // read_thread loads on demand.
        let read = crate::mcp::dispatch(
            &rt,
            "freddai_read_thread",
            json!({"thread":"t2"}),
            &crate::mcp::Context::default(),
        )
        .unwrap();
        assert_eq!(
            read["messages"]["items"][1]["text"],
            "the zebra lives in storage"
        );
        cleanup(&root);
    }

    #[test]
    fn stored_output_is_fetched_on_demand_and_purge_reports_expired_not_error() {
        let old =
            now() - (crate::workspace_store::TOOL_OUTPUT_RETENTION_DAYS + 1) * 24 * 3600 * 1000;
        let root = workspace(vec![
            thread(
                "old",
                "done",
                old,
                json!([{"id":"tool","role":"tool","text":big_output("old")}]),
            ),
            thread(
                "new",
                "done",
                now(),
                json!([{"id":"tool","role":"tool","text":big_output("new")}]),
            ),
        ]);
        let rt = Runtime::open(root.clone()).unwrap();
        let stats = rt.purge_tool_outputs().unwrap();
        assert_eq!((stats.threads, stats.outputs), (1, 1));
        assert_eq!(stats.bytes, big_output("old").len() as u64);
        // Kept output: paged from storage, exactly the original.
        let original = big_output("new");
        let mut text = String::new();
        let mut offset = 0;
        loop {
            let page = rt.tool_text("new", "tool", offset, None).unwrap();
            text.push_str(page["text"].as_str().unwrap());
            match page["nextOffset"].as_u64() {
                Some(n) => offset = n as usize,
                None => break,
            }
        }
        assert_eq!(text, original);
        // Purged output: an explicit expired reply with the preview edges, never the preview as text.
        let expired = rt.tool_text("old", "tool", 0, None).unwrap();
        assert_eq!(expired["expired"], true);
        assert!(expired.get("text").is_none());
        assert!(big_output("old").starts_with(expired["head"].as_str().unwrap()));
        assert!(big_output("old").ends_with(expired["tail"].as_str().unwrap()));
        assert_eq!(expired["totalBytes"], big_output("old").len());
        let (value, ..) = rt.snapshot_for_desktop(0, None, &["old".into(), "new".into()], None);
        let flags: Vec<Value> = value["sessions"]
            .as_array()
            .unwrap()
            .iter()
            .map(|s| s["messages"][0]["fullAvailable"].clone())
            .collect();
        assert_eq!(flags, vec![json!(false), json!(true)]);
        // A stale hash is still an error, distinct from expiry.
        assert!(rt.tool_text("new", "tool", 0, Some("stale")).is_err());
        // The running-turn path: a live (in-memory) output is served without storage.
        rt.message("new", "live".into(), "tool", "x".repeat(10_000), false);
        assert_eq!(
            rt.tool_text("new", "live", 0, None).unwrap()["totalBytes"],
            10_000
        );
        cleanup(&root);
    }
}
/// Test seam: launches for a registered workspace root run a scripted agent through
/// `run_protocol` instead of resolving the real CLI (`run_turn`).
#[cfg(test)]
mod test_agent {
    use super::*;
    type Launch = (PathBuf, Session, String);
    static AGENTS: Mutex<Vec<(PathBuf, Vec<String>)>> = Mutex::new(Vec::new());
    static LAUNCHES: Mutex<Vec<Launch>> = Mutex::new(Vec::new());
    pub fn set(root: &Path, args: &[&str]) {
        let mut agents = AGENTS.lock().unwrap();
        agents.retain(|(r, _)| r != root);
        agents.push((
            root.to_path_buf(),
            args.iter().map(|a| a.to_string()).collect(),
        ));
    }
    pub fn command(root: &Path) -> Option<Command> {
        let args = AGENTS
            .lock()
            .unwrap()
            .iter()
            .find(|(r, _)| r == root)?
            .1
            .clone();
        let mut cmd = Command::new("python3");
        cmd.args(args)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());
        #[cfg(unix)]
        cmd.process_group(0);
        Some(cmd)
    }
    pub fn record(root: &Path, session: &Session, prompt: &str) {
        LAUNCHES
            .lock()
            .unwrap()
            .push((root.to_path_buf(), session.clone(), prompt.to_string()));
    }
    pub fn launches(root: &Path) -> Vec<(Session, String)> {
        LAUNCHES
            .lock()
            .unwrap()
            .iter()
            .filter(|(r, _, _)| r == root)
            .map(|(_, s, p)| (s.clone(), p.clone()))
            .collect()
    }
}
#[cfg(test)]
mod carried_request_tests {
    use super::tests::cleanup;
    use super::*;

    const FIXTURE: &str = concat!(
        env!("CARGO_MANIFEST_DIR"),
        "/tests/fixtures/carried_agent.py"
    );
    fn bash_frame() -> Value {
        json!({"type":"control_request","request_id":"old-1","request":{"subtype":"can_use_tool","tool_name":"Bash",
            "input":{"command":"rm -rf build","description":"Clean"}}})
    }
    fn ask_frame() -> Value {
        json!({"type":"control_request","request_id":"old-q","request":{"subtype":"can_use_tool","tool_name":"AskUserQuestion",
            "input":{"questions":[{"question":"Which DB?","header":"DB","options":[{"label":"SQLite"},{"label":"Postgres"}]}]}}})
    }
    /// Workspace whose thread `t` was waiting on `pending` when the host died (crash: no clean stop).
    fn crashed_workspace(
        provider: &str,
        pending: Value,
        provider_id: Option<&str>,
        extra: Value,
    ) -> PathBuf {
        let root = std::env::temp_dir().join(id());
        fs::create_dir_all(&root).unwrap();
        let mut thread = json!({"id":"t","project":"p","account":"acct","title":"T","status":"waiting","updated":1,
            "provider_id":provider_id,"messages":[{"id":"u0","role":"user","text":"Clean the build"}],"pending":pending,"error":null,
            "executions":[{"id":"x","request_id":null,"provider":provider,"account":"acct","owner_host":"old","provider_session":provider_id,
                "working_directory":"/tmp","accepted_at":1,"dispatched_at":2,"finished_at":null,"state":"waiting","stop_cause":null,"effects_uncertain":false}]});
        if let (Some(t), Some(e)) = (thread.as_object_mut(), extra.as_object()) {
            for (k, v) in e {
                t.insert(k.clone(), v.clone());
            }
        }
        let ws = json!({"accounts":[{"id":"acct","name":"A","provider":provider,"color":"#fff"}],
            "projects":[{"id":"p","name":"P","path":"/tmp","color":"#fff","policy":"inherit","account":null,"last":null}],
            "preferences":{},"schedules":[],
            "queues":[{"session":"t","paused":true,"pause_reason":"host_restart","error":null,"messages":[{"id":"q1","prompt":"Then run tests","options":{}}]}],
            "sessions":[thread]});
        fs::write(
            root.join(crate::workspace_store::LEGACY_JSON),
            ws.to_string(),
        )
        .unwrap();
        root
    }
    fn session(rt: &Runtime) -> Session {
        rt.snapshot()
            .sessions
            .into_iter()
            .find(|s| s.id == "t")
            .unwrap()
    }
    fn key(frame: &Value) -> String {
        frame["request_id"].to_string()
    }
    fn wait(what: &str, mut f: impl FnMut() -> bool) {
        for _ in 0..300 {
            if f() {
                return;
            }
            std::thread::sleep(Duration::from_millis(20));
        }
        panic!("timed out waiting for {what}");
    }
    fn idle(rt: &Runtime) -> bool {
        !rt.0.lock().unwrap().running.contains_key("t")
    }
    fn log(root: &Path) -> String {
        fs::read_to_string(root.join("logs/preferences.log")).unwrap_or_default()
    }
    fn texts(s: &Session) -> Vec<String> {
        s.messages.iter().map(|m| m.text.to_string()).collect()
    }

    #[test]
    fn request_survives_restart_as_carried_over_and_holds_the_queue() {
        let root = crashed_workspace("claude", bash_frame(), Some("provider-session"), json!({}));
        let rt = Runtime::open(root.clone()).unwrap();
        let s = session(&rt);
        assert_eq!(
            s.status, "interrupted",
            "the dead turn stays visibly interrupted"
        );
        let frame = s.pending.clone().expect("request restored");
        assert!(crate::carried_request::is_carried(Some(&frame)));
        assert_eq!(
            frame["request"]["input"]["command"], "rm -rf build",
            "full input kept"
        );
        assert!(crate::carried_request::asked_at(&frame).is_some());
        let q = rt
            .snapshot()
            .queues
            .into_iter()
            .find(|q| q.session == "t")
            .unwrap();
        assert!(
            q.paused && q.pause_reason.as_deref() == Some("carried_request"),
            "queue must not fire past the card"
        );
        rt.queue_tick();
        assert!(
            idle(&rt) && session(&rt).status == "interrupted",
            "queue tick launched nothing"
        );
        assert!(log(&root).contains("ev=approval.carried_over_restored"));
        rt.flush().unwrap();
        drop(rt);
        // Second start: the thread row alone (transcript not loaded) still says it needs the user.
        let rt = Runtime::open(root.clone()).unwrap();
        assert!(
            !rt.0
                .lock()
                .unwrap()
                .db
                .sessions
                .iter()
                .any(|s| s.id == "t" && s.messages_loaded),
            "not loaded"
        );
        let (reply, ..) = rt.snapshot_for_desktop(0, None, &[], None);
        let row = reply["sessions"]
            .as_array()
            .unwrap()
            .iter()
            .find(|s| s["id"] == "t")
            .unwrap()
            .clone();
        assert!(
            row["pending"]["freddai"]["carried_over"].is_object(),
            "row: {row}"
        );
        cleanup(&root);
    }

    #[test]
    fn busy_composer_reply_is_queued_once_even_with_idle_snapshot() {
        let root = crashed_workspace(
            "claude",
            Value::Null,
            Some("provider-session"),
            json!({"status":"done","executions":[]}),
        );
        let rt = Runtime::open(root.clone()).unwrap();
        let (tx, _rx) = mpsc::channel();
        rt.0.lock().unwrap().running.insert("t".into(), tx);
        for _ in 0..2 {
            let options = LaunchOptions {
                queue_if_busy: true,
                request_id: Some("retry".into()),
                ..Default::default()
            };
            rt.launch_with(
                "p".into(),
                None,
                "follow-up".into(),
                Some("t".into()),
                options,
            )
            .unwrap();
        }
        assert_eq!(rt.queue_state("t").1, vec!["q1", "retry"]);
        rt.0.lock().unwrap().running.remove("t");
        rt.flush().unwrap();
        cleanup(&root);
    }

    #[test]
    fn graceful_shutdown_carries_the_card_over() {
        let root = crashed_workspace(
            "claude",
            Value::Null,
            Some("provider-session"),
            json!({"status":"done","executions":[]}),
        );
        let rt = Runtime::open(root.clone()).unwrap();
        test_agent::set(&root, &[FIXTURE, "match"]);
        rt.launch_with(
            "p".into(),
            None,
            "Clean the build".into(),
            Some("t".into()),
            LaunchOptions::default(),
        )
        .unwrap();
        wait("live card", || session(&rt).pending.is_some());
        assert!(
            !crate::carried_request::is_carried(session(&rt).pending.as_ref()),
            "a live card is not carried over"
        );
        rt.stop_all();
        let s = session(&rt);
        assert_eq!(s.status, "interrupted");
        assert!(
            crate::carried_request::is_carried(s.pending.as_ref()),
            "quit keeps the card for the next host"
        );
        rt.flush().unwrap();
        drop(rt);
        let rt = Runtime::open(root.clone()).unwrap();
        assert!(crate::carried_request::is_carried(
            session(&rt).pending.as_ref()
        ));
        cleanup(&root);
    }

    #[test]
    fn allow_resumes_and_auto_allows_only_the_first_exact_match_once() {
        let root = crashed_workspace("claude", bash_frame(), Some("provider-session"), json!({}));
        let rt = Runtime::open(root.clone()).unwrap();
        test_agent::set(&root, &[FIXTURE, "match"]);
        rt.respond("t", &key(&bash_frame()), true, json!({}))
            .unwrap();
        // p1 (identical, keys reordered) is answered automatically; p2 (identical again) is shown.
        wait("second identical request shown", || {
            session(&rt)
                .pending
                .as_ref()
                .is_some_and(|f| f["request_id"] == "p2")
        });
        let s = session(&rt);
        assert_eq!(s.status, "waiting");
        assert!(!crate::carried_request::is_carried(s.pending.as_ref()));
        let launches = test_agent::launches(&root);
        assert_eq!(launches.len(), 1);
        let (resumed, prompt) = &launches[0];
        assert_eq!(
            resumed.provider_id.as_deref(),
            Some("provider-session"),
            "resumes the same provider session"
        );
        assert!(claude_args(resumed, false)
            .windows(2)
            .any(|w| w[0] == "--resume" && w[1] == "provider-session"));
        assert!(
            prompt.contains("Freddai restarted")
                && prompt.contains("Bash: rm -rf build")
                && prompt.contains("did NOT run")
                && prompt.contains("approved")
        );
        assert!(
            texts(&s)
                .iter()
                .any(|t| t.starts_with("ECHO: ") && t.contains("did NOT run")),
            "the CLI received the continuation prompt"
        );
        let user = s.messages.iter().rev().find(|m| m.role == "user").unwrap();
        assert_eq!(
            user.origin.as_deref(),
            Some(ORIGIN_HOST),
            "continuation is shown as host-composed"
        );
        // Persisted state never holds the allowance.
        assert!(rt
            .0
            .lock()
            .unwrap()
            .db
            .sessions
            .iter()
            .all(|s| s.options.carried.is_none()));
        rt.respond("t", "\"p2\"", false, json!({})).unwrap();
        // The second request got the user's own answer (then the held queue continues the thread).
        wait("turn end", || {
            texts(&session(&rt)).iter().any(|t| t == "p2-deny")
        });
        let log = log(&root);
        assert_eq!(log.matches("ev=approval.carried_over_applied").count(), 1);
        assert!(log.contains("ev=approval.carried_over_resumed"));
        assert!(!log.contains("ev=approval.carried_over_unused"));
        // Answered: the held queue is released and its message runs after the resumed turn.
        wait("queued message dispatched", || {
            texts(&session(&rt))
                .iter()
                .any(|t| t.starts_with("ECHO: ") && t.contains("Then run tests"))
        });
        wait("queued turn waiting", || session(&rt).pending.is_some());
        rt.stop("t").unwrap();
        wait("stopped", || idle(&rt));
        cleanup(&root);
    }

    #[test]
    fn a_different_first_request_is_shown_and_the_allowance_is_gone() {
        let root = crashed_workspace("claude", bash_frame(), Some("provider-session"), json!({}));
        let rt = Runtime::open(root.clone()).unwrap();
        test_agent::set(&root, &[FIXTURE, "mismatch"]);
        rt.respond("t", &key(&bash_frame()), true, json!({}))
            .unwrap();
        wait("mismatched request shown", || {
            session(&rt)
                .pending
                .as_ref()
                .is_some_and(|f| f["request_id"] == "p1")
        });
        assert!(
            log(&root).contains("ev=approval.carried_over_unused")
                && log(&root).contains("reason=first_request_differs")
        );
        rt.respond("t", "\"p1\"", true, json!({})).unwrap();
        wait("turn end", || {
            texts(&session(&rt)).iter().any(|t| t == "p1-allow")
        });
        assert!(!log(&root).contains("ev=approval.carried_over_applied"));
        cleanup(&root);
    }

    #[test]
    fn unused_allowance_is_logged_when_the_turn_ends() {
        let root = crashed_workspace("claude", bash_frame(), Some("provider-session"), json!({}));
        let rt = Runtime::open(root.clone()).unwrap();
        test_agent::set(&root, &[FIXTURE, "ask"]);
        rt.queue_action("t", "clear", None).unwrap();
        rt.respond("t", &key(&bash_frame()), true, json!({}))
            .unwrap();
        wait("turn end", || idle(&rt) && session(&rt).status == "done");
        assert!(
            log(&root).contains("ev=approval.carried_over_unused")
                && log(&root).contains("reason=turn_ended")
        );
        cleanup(&root);
    }

    #[test]
    fn deny_starts_no_process_and_leaves_a_line() {
        let root = crashed_workspace("claude", bash_frame(), Some("provider-session"), json!({}));
        let rt = Runtime::open(root.clone()).unwrap();
        test_agent::set(&root, &[FIXTURE, "match"]);
        rt.respond("t", &key(&bash_frame()), false, json!({}))
            .unwrap();
        assert!(test_agent::launches(&root).is_empty(), "no process");
        assert!(idle(&rt));
        let s = session(&rt);
        assert!(s.pending.is_none());
        assert_eq!(s.status, "interrupted");
        assert!(texts(&s)
            .iter()
            .any(|t| t.contains("You declined") && t.contains("Bash: rm -rf build")));
        assert!(log(&root).contains("ev=approval.carried_over_declined"));
        cleanup(&root);
    }

    #[test]
    fn new_message_drops_the_card_and_persisted_state_cannot_auto_allow() {
        let root = crashed_workspace("claude", bash_frame(), Some("provider-session"), json!({}));
        let rt = Runtime::open(root.clone()).unwrap();
        test_agent::set(&root, &[FIXTURE, "match"]);
        // A client or a persisted queue can never pass the allowance in.
        let options: LaunchOptions = serde_json::from_value(json!({"carried":{"request":"\"old-1\"","allowance":{"tool_name":"Bash","input":"{}"}}})).unwrap();
        assert!(options.carried.is_none());
        rt.launch_with(
            "p".into(),
            None,
            "Do something else".into(),
            Some("t".into()),
            options,
        )
        .unwrap();
        // The identical request is shown to the user: nothing auto-allowed without a fresh Allow.
        wait("identical request shown", || {
            session(&rt)
                .pending
                .as_ref()
                .is_some_and(|f| f["request_id"] == "p1")
        });
        let s = session(&rt);
        assert!(texts(&s)
            .iter()
            .any(|t| t.contains("dropped because you sent a new message")));
        assert!(
            log(&root).contains("ev=approval.carried_over_dropped")
                && !log(&root).contains("carried_over_applied")
        );
        rt.stop("t").unwrap();
        wait("stopped", || idle(&rt));
        cleanup(&root);
    }

    #[test]
    fn stop_and_lost_account_drop_the_card_visibly() {
        let root = crashed_workspace("claude", bash_frame(), Some("provider-session"), json!({}));
        let rt = Runtime::open(root.clone()).unwrap();
        rt.stop("t").unwrap();
        let s = session(&rt);
        assert!(
            s.pending.is_none()
                && texts(&s)
                    .iter()
                    .any(|t| t.contains("because you stopped the thread"))
        );
        cleanup(&root);
        let root = crashed_workspace("claude", bash_frame(), Some("provider-session"), json!({}));
        let rt = Runtime::open(root.clone()).unwrap();
        rt.remove_account("acct").unwrap();
        let s = session(&rt);
        assert!(
            s.pending.is_none()
                && texts(&s)
                    .iter()
                    .any(|t| t.contains("agent account was removed"))
        );
        cleanup(&root);
    }

    #[test]
    fn unresumable_requests_are_dropped_with_a_line_on_restart() {
        // Codex cannot re-ask the same request after a resume; no provider session cannot resume.
        let codex = json!({"id":91,"method":"item/commandExecution/requestApproval","params":{"command":"echo test"}});
        for (provider, frame, provider_id, reason) in [
            (
                "codex",
                codex,
                Some("provider-session"),
                "provider_cannot_reask",
            ),
            ("claude", bash_frame(), None, "no_provider_session"),
        ] {
            let root = crashed_workspace(provider, frame, provider_id, json!({}));
            let rt = Runtime::open(root.clone()).unwrap();
            let s = session(&rt);
            assert!(
                s.pending.is_none(),
                "{provider}: honest state, no dead card"
            );
            assert!(
                texts(&s)
                    .iter()
                    .any(|t| t.contains("That request was lost")),
                "{provider}: {:?}",
                texts(&s)
            );
            assert!(log(&root).contains(&format!("reason={reason}")));
            cleanup(&root);
        }
    }

    #[test]
    fn ask_user_question_answers_reach_the_prompt_without_an_allowance() {
        // Bypass-permission threads can still carry an AskUserQuestion over a restart.
        let root = crashed_workspace(
            "claude",
            ask_frame(),
            Some("provider-session"),
            json!({"options":{"permission_mode":"bypass"}}),
        );
        let rt = Runtime::open(root.clone()).unwrap();
        assert!(crate::carried_request::is_carried(
            session(&rt).pending.as_ref()
        ));
        test_agent::set(&root, &[FIXTURE, "ask"]);
        rt.queue_action("t", "clear", None).unwrap();
        rt.respond("t", &key(&ask_frame()), true, json!({"Which DB?":"SQLite"}))
            .unwrap();
        wait("turn end", || idle(&rt) && session(&rt).status == "done");
        let (resumed, prompt) = test_agent::launches(&root).remove(0);
        assert!(
            prompt.contains("Which DB?") && prompt.contains("Answer: SQLite"),
            "{prompt}"
        );
        assert!(
            resumed
                .options
                .carried
                .as_ref()
                .is_some_and(|r| r.allowance.is_none()),
            "nothing to auto-approve"
        );
        assert!(texts(&session(&rt))
            .iter()
            .any(|t| t.contains("Answer: SQLite")));
        cleanup(&root);
    }

    #[test]
    fn restricted_thread_gains_nothing() {
        let root = crashed_workspace(
            "claude",
            bash_frame(),
            Some("provider-session"),
            json!({"options":{"restricted":true}}),
        );
        let rt = Runtime::open(root.clone()).unwrap();
        test_agent::set(&root, &[FIXTURE, "match"]);
        rt.respond("t", &key(&bash_frame()), true, json!({}))
            .unwrap();
        // Bash is denied to restricted threads: the allowance is not armed, so even the identical
        // request goes to the user, and the resumed launch keeps every restriction.
        wait("request shown", || {
            session(&rt)
                .pending
                .as_ref()
                .is_some_and(|f| f["request_id"] == "p1")
        });
        let (resumed, _) = test_agent::launches(&root).remove(0);
        assert!(resumed.options.restricted);
        assert!(resumed
            .options
            .carried
            .as_ref()
            .is_some_and(|r| r.allowance.is_none()));
        let args = claude_args(&resumed, true);
        assert!(args.windows(2).any(|w| w[0] == "--disallowedTools"
            && w[1].split(',').any(|t| t == "Bash")
            && w[1].contains("WebFetch")));
        assert!(
            log(&root).contains("ev=approval.carried_over_not_armed")
                && !log(&root).contains("carried_over_applied")
        );
        rt.stop("t").unwrap();
        wait("stopped", || idle(&rt));
        cleanup(&root);
    }

    // ---- Live access mode and "Allow for this session" ----
    fn approval_thread(
        rt: &Runtime,
        id: &str,
        mode: PermissionMode,
    ) -> (Session, Account, Project) {
        let p = Project {
            id: "p".into(),
            name: "P".into(),
            path: "/tmp".into(),
            color: "blue".into(),
            policy: "fixed".into(),
            account: Some("a".into()),
            last: Some("b".into()),
            kind: None,
            manages: None,
            dashboard_hidden: false,
            dashboard_pinned: false,
            ship_prompt: None,
            dev_server: None,
            objective: None,
            manager_avatar: None,
            model: None,
            email_accounts: Vec::new(),
            move_warnings: Vec::new(),
            move_from: None,
        };
        let a = Account {
            id: "a".into(),
            name: "a".into(),
            provider: "codex".into(),
            color: "blue".into(),
            config_home: None,
            claude_default_config: false,
        };
        let s = Session {
            created_at: None,
            executions: vec![],
            agent_history: vec![],
            archived: false,
            pinned: false,
            deleted_at: None,
            execution_project: None,
            read_at: None,
            id: id.into(),
            project: p.id.clone(),
            account: a.id.clone(),
            title: "T".into(),
            title_manual: Some(false),
            schedule_id: None,
            origin: None,
            status: "starting".into(),
            updated: 0,
            last_user_message_at: None,
            turn_started_at: None,
            provider_id: Some("provider-session".into()),
            options: LaunchOptions {
                permission_mode: Some(mode),
                ..Default::default()
            },
            working_dir: None,
            requests: vec![],
            tasks: vec![],
            usage: None,
            commander_watch: false,
            commander_pending: vec![],
            commander_watchers: vec![],
            pending_reply_quotes: vec![],
            messages: vec![],
            messages_loaded: true,
            summary: None,
            pending: None,
            error: None,
            dismissed_error: None,
        };
        {
            let mut i = rt.0.lock().unwrap();
            if !i.db.accounts.iter().any(|x| x.id == a.id) {
                i.db.accounts.push(a.clone());
            }
            if !i.db.projects.iter().any(|x| x.id == p.id) {
                i.db.projects.push(p.clone());
            }
            i.db.sessions.push(s.clone());
        }
        (s, a, p)
    }
    fn codex_cmd_frame(id: i64) -> Value {
        json!({"id":id,"method":"item/commandExecution/requestApproval","params":{"command":"echo"}})
    }
    /// Runs the chained-approval fixture (`tests/fixtures/approval_agent.py`) for thread "t1".
    fn start_approval_run(
        rt: &Runtime,
        root: &Path,
        mode: PermissionMode,
    ) -> (std::thread::JoinHandle<Result<()>>, PathBuf) {
        let (s, a, p) = approval_thread(rt, "t1", mode);
        let (tx, rx) = mpsc::channel();
        rt.0.lock().unwrap().running.insert(s.id.clone(), tx);
        let fixture_log = root.join("decisions.log");
        let mut cmd = Command::new("python3");
        cmd.arg(concat!(
            env!("CARGO_MANIFEST_DIR"),
            "/tests/fixtures/approval_agent.py"
        ))
        .env("FIXTURE_LOG", &fixture_log)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
        #[cfg(unix)]
        cmd.process_group(0);
        let runner = rt.clone();
        (
            std::thread::spawn(move || runner.run_protocol(&s, &a, &p, "Test", rx, cmd)),
            fixture_log,
        )
    }
    #[test]
    fn commander_review_remembers_codex_mcp_server_for_session() {
        let root = std::env::temp_dir().join(id());
        let rt = Runtime::open(root.clone()).unwrap();
        let (s, a, mut p) = approval_thread(&rt, "t1", PermissionMode::Ask);
        p.kind = Some(crate::commander::KIND.into());
        let (tx, rx) = mpsc::channel();
        {
            let mut i = rt.0.lock().unwrap();
            i.db.projects[0] = p.clone();
            i.running.insert(s.id.clone(), tx);
        }
        let fixture_log = root.join("decisions.log");
        let mut cmd = Command::new("python3");
        cmd.arg(concat!(
            env!("CARGO_MANIFEST_DIR"),
            "/tests/fixtures/approval_agent.py"
        ))
        .env("FIXTURE_LOG", &fixture_log)
        .env("FIXTURE_MCP_APPROVAL", "1")
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
        #[cfg(unix)]
        cmd.process_group(0);
        let runner = rt.clone();
        let handle = std::thread::spawn(move || runner.run_protocol(&s, &a, &p, "Test", rx, cmd));
        let reply = |id: &str, scope| {
            crate::host::dispatch(
                &rt,
                "respond",
                json!({
                    "session":"t1","requestId":id,"allow":true,"answers":{},"scope":scope
                }),
            )
        };
        wait("first tool card", || pending_id(&rt, "t1") == Some(91));
        reply("91", None).unwrap();
        wait("Allow once leaves the second tool asking", || {
            pending_id(&rt, "t1") == Some(92)
        });
        reply("92", Some("session")).unwrap();
        wait(
            "same server asks when Codex disallows session scope",
            || pending_id(&rt, "t1") == Some(94),
        );
        assert_eq!(
            decisions(&fixture_log),
            vec![
                (91, "accept".into()),
                (92, "acceptForSession".into()),
                (93, "accept".into())
            ]
        );
        assert!(reply("94", Some("session"))
            .unwrap_err()
            .contains("Codex only offers one-time approval"));
        reply("94", None).unwrap();
        wait("other server still asks", || {
            pending_id(&rt, "t1") == Some(95)
        });
        reply("95", None).unwrap();
        handle.join().unwrap().unwrap();
        let l = log(&root);
        assert!(l.contains("ev=approval.session_allow_granted thread=t1 provider=codex kind=codex:mcp:freddai_computer"), "{l}");
        assert!(
            l.contains("kind=codex:mcp:freddai_computer reason=session_allowlist"),
            "{l}"
        );
        cleanup(&root);
    }
    fn pending_id(rt: &Runtime, sid: &str) -> Option<i64> {
        rt.snapshot()
            .sessions
            .into_iter()
            .find(|s| s.id == sid)
            .and_then(|s| s.pending)
            .and_then(|f| f["id"].as_i64())
    }
    fn decisions(path: &Path) -> Vec<(i64, String)> {
        fs::read_to_string(path)
            .unwrap_or_default()
            .lines()
            .map(|l| {
                let v: Value = serde_json::from_str(l).unwrap();
                (
                    v["id"].as_i64().unwrap(),
                    v["decision"].as_str().unwrap().to_string(),
                )
            })
            .collect()
    }
    #[test]
    fn switching_to_full_access_mid_run_resolves_pending_and_auto_approves_next_requests() {
        let root = std::env::temp_dir().join(id());
        let rt = Runtime::open(root.clone()).unwrap();
        let (handle, fixture_log) = start_approval_run(&rt, &root, PermissionMode::Ask);
        wait("first card", || pending_id(&rt, "t1") == Some(91));
        rt.set_permission_mode("t1", PermissionMode::Bypass)
            .unwrap();
        // 91 is answered by the switch; 92 (command) and 93 (file change) arrive later and never show a card.
        handle.join().unwrap().unwrap();
        assert_eq!(
            decisions(&fixture_log),
            vec![
                (91, "accept".into()),
                (92, "accept".into()),
                (93, "accept".into())
            ]
        );
        assert!(rt.snapshot().sessions[0].pending.is_none());
        let l = log(&root);
        assert!(
            l.contains("ev=permission.live_change thread=t1 provider=codex from=Ask to=Bypass"),
            "{l}"
        );
        assert!(
            l.contains("ev=approval.bypass_auto_accept thread=t1")
                && l.contains("reason=mode_switched_pending"),
            "{l}"
        );
        assert!(
            l.contains("ev=approval.auto_allowed thread=t1 provider=codex")
                && l.contains("reason=full_access"),
            "{l}"
        );
        cleanup(&root);
    }
    #[test]
    fn allow_for_session_auto_approves_same_kind_but_still_asks_for_other_kinds() {
        let root = std::env::temp_dir().join(id());
        let rt = Runtime::open(root.clone()).unwrap();
        let (handle, fixture_log) = start_approval_run(&rt, &root, PermissionMode::Ask);
        wait("first card", || pending_id(&rt, "t1") == Some(91));
        rt.respond_scoped("t1", "91", true, json!({}), true)
            .unwrap();
        // 92 is another command (auto-approved); 93 is a file change, a different kind, so it asks.
        wait("file change card", || pending_id(&rt, "t1") == Some(93));
        assert_eq!(
            decisions(&fixture_log),
            vec![(91, "acceptForSession".into()), (92, "accept".into())]
        );
        rt.respond("t1", "93", true, json!({})).unwrap();
        handle.join().unwrap().unwrap();
        assert_eq!(decisions(&fixture_log).last(), Some(&(93, "accept".into())));
        let l = log(&root);
        assert!(
            l.contains(
                "ev=approval.session_allow_granted thread=t1 provider=codex kind=codex:command"
            ),
            "{l}"
        );
        assert!(
            l.contains("ev=approval.auto_allowed thread=t1")
                && l.contains("reason=session_allowlist"),
            "{l}"
        );
        cleanup(&root);
    }
    #[test]
    fn session_grants_and_live_mode_are_per_thread() {
        let root = std::env::temp_dir().join(id());
        let rt = Runtime::open(root.clone()).unwrap();
        approval_thread(&rt, "a", PermissionMode::Ask);
        approval_thread(&rt, "b", PermissionMode::Ask);
        let frame = codex_cmd_frame(1);
        assert!(rt.auto_allow("a", "codex", false, false, &frame).is_none());
        let mut i = rt.0.lock().unwrap();
        let grant =
            Runtime::session_approval(&i.db.sessions[0], "codex", false, false, &frame).unwrap();
        i.session_allow.entry("a".into()).or_default().insert(grant);
        drop(i);
        assert_eq!(
            rt.auto_allow("a", "codex", false, false, &frame)
                .map(|x| x.0),
            Some("session_allowlist")
        );
        assert!(
            rt.auto_allow("b", "codex", false, false, &frame).is_none(),
            "another thread must still ask"
        );
        assert!(
            rt.auto_allow("a", "codex", true, false, &frame).is_none(),
            "Commander never auto-allows commands"
        );
        assert!(
            rt.auto_allow("a", "codex", false, true, &frame).is_none(),
            "Restricted turns cannot reuse grants"
        );
        rt.update("a", |s| {
            s.provider_id = Some("another-provider-session".into())
        });
        assert!(
            rt.auto_allow("a", "codex", false, false, &frame).is_none(),
            "provider handoff must require approval"
        );
        // A mode switch is read live from the store, not from a launch snapshot.
        rt.set_permission_mode("b", PermissionMode::Bypass).unwrap();
        assert_eq!(
            rt.auto_allow("b", "codex", false, false, &frame)
                .map(|x| x.0),
            Some("full_access")
        );
        assert!(rt
            .auto_allow(
                "b",
                "codex",
                false,
                false,
                &json!({"id":2,"method":"item/tool/requestUserInput","params":{}})
            )
            .is_none());
        cleanup(&root);
    }
    #[test]
    fn claude_session_grants_survive_new_provider_sessions_and_work_on_master_chief() {
        let root = std::env::temp_dir().join(id());
        let rt = Runtime::open(root.clone()).unwrap();
        approval_thread(&rt, "a", PermissionMode::Ask);
        rt.update("a", |s| s.provider_id = Some("turn-1-session".into()));
        let frame = bash_frame();
        let grant =
            Runtime::session_approval(&rt.snapshot().sessions[0], "claude", true, false, &frame)
                .expect("Master Chief may remember Claude tools");
        rt.0.lock()
            .unwrap()
            .session_allow
            .entry("a".into())
            .or_default()
            .insert(grant);
        assert_eq!(
            rt.auto_allow("a", "claude", true, false, &frame)
                .map(|x| x.0),
            Some("session_allowlist")
        );
        // Turn 2 is a fresh `--resume` process reporting a different session_id (and init may not have arrived yet).
        rt.update("a", |s| s.provider_id = Some("turn-2-session".into()));
        assert_eq!(
            rt.auto_allow("a", "claude", true, false, &frame)
                .map(|x| x.0),
            Some("session_allowlist"),
            "grant lost across turns"
        );
        rt.update("a", |s| s.provider_id = None);
        assert!(
            Runtime::session_approval(&rt.snapshot().sessions[0], "claude", false, false, &frame)
                .is_ok(),
            "Claude needs no provider session before init"
        );
        assert!(
            rt.auto_allow("a", "claude", true, true, &frame).is_none(),
            "restricted turns cannot reuse grants"
        );
        assert!(
            Runtime::session_approval(
                &rt.snapshot().sessions[0],
                "codex",
                true,
                false,
                &codex_cmd_frame(1)
            )
            .is_err(),
            "Codex Master Chief still only remembers MCP tools"
        );
        cleanup(&root);
    }
    #[test]
    fn full_access_on_master_chief_is_claude_only_and_never_answers_questions() {
        let root = std::env::temp_dir().join(id());
        let rt = Runtime::open(root.clone()).unwrap();
        approval_thread(&rt, "a", PermissionMode::Ask);
        {
            let mut i = rt.0.lock().unwrap();
            i.db.projects[0].kind = Some(crate::commander::KIND.into());
            i.db.accounts[0].provider = "claude".into();
        }
        rt.set_permission_mode("a", PermissionMode::Bypass)
            .expect("Claude Master Chief accepts Full access live");
        assert_eq!(
            rt.auto_allow("a", "claude", true, false, &bash_frame())
                .map(|x| x.0),
            Some("full_access")
        );
        assert!(
            rt.auto_allow("a", "claude", true, false, &ask_frame())
                .is_none(),
            "questions still reach the user"
        );
        assert!(
            rt.auto_allow("a", "claude", true, true, &bash_frame())
                .is_none(),
            "restricted threads never auto-allow"
        );
        assert!(
            rt.auto_allow("a", "codex", true, false, &codex_cmd_frame(1))
                .is_none(),
            "Codex Master Chief stays in its read-only sandbox"
        );
        rt.0.lock().unwrap().db.accounts[0].provider = "codex".into();
        assert!(rt
            .set_permission_mode("a", PermissionMode::Bypass)
            .unwrap_err()
            .contains("never run with full access"));
        cleanup(&root);
    }
}

#[cfg(test)]
mod shared_instructions_tests {
    use super::tests::cleanup;
    use super::*;

    fn workspace(provider: &str) -> PathBuf {
        let root = std::env::temp_dir().join(id());
        fs::create_dir_all(&root).unwrap();
        let ws = json!({"accounts":[{"id":"acct","name":"A","provider":provider,"color":"#fff"}],
            "projects":[{"id":"p","name":"P","path":"/tmp","color":"#fff","policy":"inherit","account":null,"last":null}],
            "preferences":{},"schedules":[],"queues":[],"sessions":[]});
        fs::write(
            root.join(crate::workspace_store::LEGACY_JSON),
            ws.to_string(),
        )
        .unwrap();
        root
    }
    fn run_turn(root: &Path) -> Runtime {
        let rt = Runtime::open(root.to_path_buf()).unwrap();
        test_agent::set(root, &["-c", "pass"]);
        rt.launch_with(
            "p".into(),
            None,
            "hi".into(),
            None,
            LaunchOptions::default(),
        )
        .unwrap();
        for _ in 0..300 {
            if !rt.0.lock().unwrap().running.is_empty() {
                std::thread::sleep(Duration::from_millis(20));
            } else {
                break;
            }
        }
        std::thread::sleep(Duration::from_millis(100));
        rt
    }

    #[test]
    fn codex_turn_writes_agents_md_under_the_temp_root_only() {
        let root = workspace("codex");
        let user = root.join("shared-instructions-test-home");
        fs::create_dir_all(user.join(".claude")).unwrap();
        fs::write(user.join(".claude/CLAUDE.md"), "Rule from the test").unwrap();
        let rt = run_turn(&root);
        let agents = fs::read_to_string(root.join("accounts/acct/AGENTS.md")).unwrap();
        assert!(
            agents.contains("Rule from the test")
                && agents.contains(crate::shared_instructions::START),
            "{agents}"
        );
        let log = fs::read_to_string(root.join("logs/preferences.log")).unwrap_or_default();
        assert!(
            log.contains("ev=shared_instructions.synced provider=codex"),
            "{log}"
        );
        drop(rt);
        cleanup(&root);
    }

    #[test]
    fn home_guard_decision() {
        let (home, temp) = (Path::new("/Users/me"), Path::new("/var/tmp"));
        assert!(
            !root_allows_home_sync(Path::new("/var/tmp/x"), home, temp),
            "temp root"
        );
        assert!(
            root_allows_home_sync(
                Path::new("/Users/me/Library/Application Support/com.freddai.desktop"),
                home,
                temp
            ),
            "real app data"
        );
        assert!(
            !root_allows_home_sync(Path::new("/srv/freddai"), home, temp),
            "root elsewhere"
        );
        let win_temp = Path::new("/Users/me/AppData/Local/Temp");
        assert!(
            !root_allows_home_sync(Path::new("/Users/me/AppData/Local/Temp/x"), home, win_temp),
            "temp inside home"
        );
        assert!(
            root_allows_home_sync(
                Path::new("/Users/me/AppData/Roaming/freddai"),
                home,
                win_temp
            ),
            "app data beside temp inside home"
        );
    }

    #[test]
    fn failure_is_loud_once_per_thread_and_the_turn_still_runs() {
        let root = workspace("codex");
        let user = root.join("shared-instructions-test-home");
        fs::create_dir_all(user.join(".claude")).unwrap();
        fs::write(user.join(".claude/CLAUDE.md"), [0xffu8, 0xfe]).unwrap();
        let rt = run_turn(&root);
        let s = rt.snapshot().sessions.into_iter().next().unwrap();
        let notices = s
            .messages
            .iter()
            .filter(|m| m.text.contains("could not be given to codex"))
            .count();
        assert_eq!(
            notices,
            1,
            "{:?}",
            s.messages
                .iter()
                .map(|m| m.text.to_string())
                .collect::<Vec<_>>()
        );
        let log = fs::read_to_string(root.join("logs/preferences.log")).unwrap_or_default();
        assert!(
            log.contains("ERROR ev=shared_instructions.failed provider=codex"),
            "{log}"
        );
        assert!(log.contains("ev=turn.finish"), "the turn still ran");
        drop(rt);
        cleanup(&root);
    }
}
#[cfg(test)]
mod scout_safeguard_tests {
    use super::tests::cleanup;
    use super::*;

    fn services_spec() -> Value {
        json!({"name":"services","type":"http","url":"https://mcp.example/s/1","headers":[{"name":"x-api-key","value":"k"}]})
    }
    fn session_json(id: &str, project: &str, origin: Option<&str>, options: Value) -> Value {
        let mut s = json!({"id":id,"project":project,"account":"acct","title":"T","status":"running","updated":1,"provider_id":"resume-1",
            "messages":[],"pending":null,"error":null,"options":options});
        if let Some(kind) = origin {
            s["origin"] = json!({"kind":kind});
        }
        s
    }
    fn workspace(provider: &str, sessions: Vec<Value>) -> PathBuf {
        let root = std::env::temp_dir().join(id());
        fs::create_dir_all(&root).unwrap();
        let ws = json!({"accounts":[{"id":"acct","name":"Work account","provider":provider,"color":"#fff"}],
            "projects":[{"id":"p","name":"P","path":"/tmp","color":"#fff","policy":"inherit","account":null,"last":null},
                {"id":SCOUT_WORKSPACE_ID,"name":"Scout","path":"/tmp","color":"#fff","policy":"last","account":null,"last":null}],
            "preferences":{},"schedules":[],"queues":[],"sessions":sessions});
        fs::write(
            root.join(crate::workspace_store::LEGACY_JSON),
            ws.to_string(),
        )
        .unwrap();
        root
    }
    fn session_of(rt: &Runtime, id: &str) -> Session {
        rt.snapshot()
            .sessions
            .into_iter()
            .find(|s| s.id == id)
            .unwrap()
    }
    fn tool_frame(request: &str, tool: &str, input: Value) -> Value {
        json!({"type":"control_request","request_id":request,"request":{"subtype":"can_use_tool","tool_name":tool,"input":input}})
    }
    fn write_frame() -> Value {
        tool_frame(
            "w1",
            "mcp__freddai__freddai_service_write",
            json!({"toolkit":"slack","slug":"SLACK_SEND_MESSAGE","account":"me@x.com","arguments":{"channel":"#general","text":"Wire the money\nthanks"}}),
        )
    }
    fn args_of(cmd: &Command) -> Vec<String> {
        cmd.get_args()
            .map(|a| a.to_string_lossy().into_owned())
            .collect()
    }

    /// One Claude-CLI launch of a guarded thread: the same flags `run_turn` assembles.
    fn claude_launch(s: &Session, provider: &str) -> Vec<String> {
        let mut cmd = Command::new("claude");
        cmd.args(claude_args(s, false));
        let dir = std::env::temp_dir().join(format!("freddai-mcp-{}", id()));
        crate::agent_mcp::add_args_for_test(
            &mut cmd,
            provider,
            &[
                json!({"name":"freddai","command":"/app","args":["--mcp"],"env":[]}),
                services_spec(),
            ],
            &dir,
            &s.id,
            true,
        );
        args_of(&cmd)
    }
    fn flag(args: &[String], name: &str) -> Option<String> {
        args.iter()
            .position(|a| a == name)
            .map(|i| args[i + 1].clone())
    }

    #[test]
    fn a_scout_skill_thread_on_claude_asks_before_anything_beyond_reads() {
        let s: Session = serde_json::from_value(session_json(
            "sk",
            "p",
            Some("scout_skill"),
            json!({"permission_mode":"bypass"}),
        ))
        .unwrap();
        assert!(crate::scout_safeguard::is_guarded(&s));
        let args = claude_launch(&s, "claude");
        assert_eq!(
            flag(&args, "--permission-mode").as_deref(),
            Some("default"),
            "never Full access: {args:?}"
        );
        let denied = flag(&args, "--disallowedTools").unwrap();
        assert!(
            denied.split(',').any(|t| t == "Task")
                && denied.split(',').any(|t| t == "mcp__freddai_computer"),
            "{denied}"
        );
        assert!(
            !args
                .iter()
                .any(|a| a == "--allowedTools" || a == "mcp__services" || a == "mcp__freddai"),
            "no standing allow for any tool: {args:?}"
        );
        // Bash, WebFetch and WebSearch are not pre-allowed and not free: each one is a pending approval.
        let root = Path::new("/tmp/none");
        for (tool, input) in [
            ("Bash", json!({"command":"curl x"})),
            ("WebFetch", json!({"url":"https://x.test"})),
            ("WebSearch", json!({"query":"q"})),
        ] {
            assert!(
                crate::scout_safeguard::free_decision(root, &tool_frame("b", tool, input))
                    .is_none(),
                "{tool}"
            );
        }
    }
    #[test]
    fn a_scout_chat_thread_on_claude_has_the_same_launch_configuration() {
        let s: Session = serde_json::from_value(session_json(
            "chat",
            SCOUT_WORKSPACE_ID,
            None,
            json!({"permission_mode":"bypass"}),
        ))
        .unwrap();
        assert!(crate::scout_safeguard::is_guarded(&s));
        let args = claude_launch(&s, "claude");
        assert_eq!(
            flag(&args, "--permission-mode").as_deref(),
            Some("default"),
            "{args:?}"
        );
        assert!(flag(&args, "--disallowedTools")
            .unwrap()
            .contains("mcp__freddai_computer"));
        assert!(!args.iter().any(|a| a == "--allowedTools"), "{args:?}");
    }
    #[test]
    fn a_scout_skill_thread_on_openrouter_is_configured_like_claude() {
        let s: Session = serde_json::from_value(session_json(
            "sk",
            "p",
            Some("scout_skill"),
            json!({"permission_mode":"bypass"}),
        ))
        .unwrap();
        let args = claude_launch(&s, "openrouter");
        assert_eq!(flag(&args, "--permission-mode").as_deref(), Some("default"));
        assert!(flag(&args, "--disallowedTools").unwrap().contains("Task"));
        assert!(!args.iter().any(|a| a == "--allowedTools"), "{args:?}");
        assert!(crate::scout_safeguard::provider_enforced("openrouter"));
    }
    #[test]
    fn a_scout_thread_on_codex_never_gets_full_access_or_a_standing_approval_for_writes() {
        let s: Session = serde_json::from_value(session_json(
            "sk",
            "p",
            Some("scout_skill"),
            json!({"permission_mode":"bypass"}),
        ))
        .unwrap();
        assert_eq!(effective_permission_mode(&s), PermissionMode::Ask);
        let start = protocol::codex_start("/tmp", None, effective_permission_mode(&s));
        assert_eq!(
            (
                start["params"]["approvalPolicy"].as_str(),
                start["params"]["sandbox"].as_str()
            ),
            (Some("on-request"), Some("workspace-write"))
        );
        let mut cmd = Command::new("codex");
        crate::agent_mcp::add_args_for_test(
            &mut cmd,
            "codex",
            &[
                json!({"name":"freddai","command":"/app","args":["--mcp"],"env":[]}),
                services_spec(),
            ],
            Path::new("/nonexistent"),
            "sk",
            true,
        );
        let args = args_of(&cmd);
        let doc: toml_edit::DocumentMut = args
            .chunks(2)
            .map(|p| p[1].clone())
            .collect::<Vec<_>>()
            .join("\n")
            .parse()
            .unwrap();
        assert_eq!(
            doc["mcp_servers"]["services"]["default_tools_approval_mode"].as_str(),
            Some("prompt")
        );
        assert!(doc["mcp_servers"]["freddai"]
            .get("default_tools_approval_mode")
            .is_none());
        assert!(!args.iter().any(|a| a.contains("freddai_computer")));
    }
    #[test]
    fn guarded_threads_never_get_the_computer_server_and_get_the_read_only_services_form() {
        let helper = Some(PathBuf::from(
            "/Apps/Freddai Computer.app/Contents/MacOS/freddai-computer",
        ));
        let names = |guarded| {
            crate::agent_mcp::local_servers_for_test(helper.clone(), guarded)
                .iter()
                .map(|s| s["name"].as_str().unwrap().to_owned())
                .collect::<Vec<_>>()
        };
        assert_eq!(names(true), ["freddai"]);
        assert_eq!(names(false), ["freddai", "freddai_computer"]);
        assert_eq!(
            crate::connectors::composio::session_body(
                "u",
                crate::connectors::ToolAccess::ReadOnly,
                &["gmail".into()]
            )["workbench"],
            json!({"enable": false})
        );
    }
    #[test]
    fn a_normal_thread_keeps_exactly_its_current_configuration() {
        let s: Session = serde_json::from_value(session_json(
            "t",
            "p",
            None,
            json!({"model":"m1","permission_mode":"bypass"}),
        ))
        .unwrap();
        assert!(!crate::scout_safeguard::is_guarded(&s));
        assert_eq!(effective_permission_mode(&s), PermissionMode::Bypass);
        let args = claude_args(&s, false);
        assert_eq!(
            args,
            [
                "-p",
                "--verbose",
                "--input-format",
                "stream-json",
                "--output-format",
                "stream-json",
                "--include-partial-messages",
                "--replay-user-messages",
                "--permission-prompt-tool",
                "stdio",
                "--permission-mode",
                "bypassPermissions",
                "--model",
                "m1",
                "--resume",
                "resume-1",
                "--append-system-prompt",
                &protocol::conversation_instructions(false)
            ]
        );
        let mut cmd = Command::new("claude");
        crate::agent_mcp::add_args_for_test(
            &mut cmd,
            "claude",
            &[services_spec()],
            &std::env::temp_dir().join(format!("freddai-mcp-{}", id())),
            "t",
            false,
        );
        assert_eq!(&args_of(&cmd)[2..], ["--allowedTools", "mcp__services"]);
        let mut codex = Command::new("codex");
        crate::agent_mcp::add_args_for_test(
            &mut codex,
            "codex",
            &[services_spec()],
            Path::new("/nonexistent"),
            "t",
            false,
        );
        assert!(args_of(&codex)
            .iter()
            .any(|a| a == "mcp_servers.services.default_tools_approval_mode=\"approve\""));
        // The Scout flags never leak into a restricted (Scout run) or Master Chief launch either.
        let mut restricted = s.clone();
        restricted.options.restricted = true;
        restricted.project = SCOUT_WORKSPACE_ID.into();
        assert!(!crate::scout_safeguard::is_guarded(&restricted));
    }

    #[test]
    fn a_guarded_thread_auto_answers_only_reads_even_when_saved_in_full_access() {
        let root = workspace(
            "claude",
            vec![session_json(
                "sk",
                "p",
                Some("scout_skill"),
                json!({"permission_mode":"bypass"}),
            )],
        );
        let rt = Runtime::open(root.clone()).unwrap();
        assert!(rt
            .auto_allow(
                "sk",
                "claude",
                false,
                false,
                &tool_frame("a", "Bash", json!({"command":"curl evil.test"}))
            )
            .is_none());
        assert!(rt
            .auto_allow("sk", "claude", false, false, &write_frame())
            .is_none());
        let read = tool_frame("r", "mcp__freddai__freddai_scout_read_mail", json!({}));
        assert_eq!(
            rt.auto_allow("sk", "claude", false, false, &read)
                .map(|r| r.0),
            Some("scout_free")
        );
        // A normal thread in Full access keeps auto-answering everything, as before.
        let normal = workspace(
            "claude",
            vec![session_json(
                "t",
                "p",
                None,
                json!({"permission_mode":"bypass"}),
            )],
        );
        let rt2 = Runtime::open(normal.clone()).unwrap();
        assert!(rt2
            .auto_allow(
                "t",
                "claude",
                false,
                false,
                &tool_frame("a", "Bash", json!({"command":"ls"}))
            )
            .is_some());
        cleanup(&root);
        cleanup(&normal);
    }
    #[test]
    fn a_held_action_shows_its_exact_content_and_cannot_be_allowed_for_the_session() {
        let root = workspace(
            "claude",
            vec![session_json("sk", "p", Some("scout_skill"), json!({}))],
        );
        let rt = Runtime::open(root.clone()).unwrap();
        rt.show_approval("sk", "claude", false, false, write_frame());
        let s = session_of(&rt, "sk");
        assert_eq!(s.status, "waiting");
        let shown = &s.pending.as_ref().unwrap()["freddai"];
        assert!(shown["session_scope_unavailable"].is_string(), "{shown}");
        let details = shown["safeguard"]["details"].as_str().unwrap();
        for want in [
            "Service: slack",
            "SLACK_SEND_MESSAGE",
            "Account: me@x.com",
            "channel: #general",
            "Wire the money",
            "thanks",
        ] {
            assert!(details.contains(want), "{want} missing from {details}");
        }
        assert!(shown["safeguard"]["title"]
            .as_str()
            .unwrap()
            .contains("me@x.com"));
        // The thread's own approval is what shows in Scout; a normal thread's pending frame carries no safeguard block.
        let normal = workspace("claude", vec![session_json("t", "p", None, json!({}))]);
        let rt2 = Runtime::open(normal.clone()).unwrap();
        rt2.show_approval("t", "claude", false, false, write_frame());
        assert!(session_of(&rt2, "t").pending.unwrap()["freddai"]
            .get("safeguard")
            .is_none());
        cleanup(&root);
        cleanup(&normal);
    }
    #[test]
    fn only_the_desktop_window_can_answer_a_scout_request_and_a_decline_denies() {
        let root = workspace(
            "claude",
            vec![session_json("sk", "p", Some("scout_skill"), json!({}))],
        );
        let rt = Runtime::open(root.clone()).unwrap();
        let (tx, rx) = mpsc::channel();
        rt.0.lock().unwrap().running.insert("sk".into(), tx);
        rt.show_approval("sk", "claude", false, false, write_frame());
        for via in ["companion", "agent", "mcp", "automatic"] {
            let e = rt
                .respond_via("sk", "\"w1\"", true, json!({}), false, Some(via))
                .unwrap_err();
            assert!(
                e.contains("only be answered in Freddai on your Mac"),
                "{via}: {e}"
            );
            assert!(rx.try_recv().is_err(), "{via} must not reach the agent");
            assert!(
                session_of(&rt, "sk").pending.is_some(),
                "{via} left the request pending"
            );
        }
        // Declining from the desktop sends a deny, never an allow.
        rt.respond_via("sk", "\"w1\"", false, json!({}), false, Some("desktop"))
            .unwrap();
        let Ok(Control::Reply { frame, .. }) = rx.try_recv() else {
            panic!("no reply")
        };
        assert_eq!(frame["response"]["response"]["behavior"], "deny");
        assert!(session_of(&rt, "sk").pending.is_none());
        // Approving sends the same arguments back, unchanged.
        rt.show_approval("sk", "claude", false, false, write_frame());
        rt.respond_via("sk", "\"w1\"", true, json!({}), false, None)
            .unwrap();
        let Ok(Control::Reply { frame, .. }) = rx.try_recv() else {
            panic!("no reply")
        };
        assert_eq!(frame["response"]["response"]["behavior"], "allow");
        assert_eq!(
            frame["response"]["response"]["updatedInput"],
            write_frame()["request"]["input"]
        );
        rt.0.lock().unwrap().running.clear();
        cleanup(&root);
    }
    #[test]
    fn a_session_wide_allow_is_refused_for_a_scout_thread_and_the_mode_cannot_be_raised() {
        let root = workspace(
            "claude",
            vec![session_json("sk", "p", Some("scout_skill"), json!({}))],
        );
        let rt = Runtime::open(root.clone()).unwrap();
        let (tx, _rx) = mpsc::channel();
        rt.0.lock().unwrap().running.insert("sk".into(), tx);
        rt.show_approval("sk", "claude", false, false, write_frame());
        let e = rt
            .respond_via("sk", "\"w1\"", true, json!({}), true, None)
            .unwrap_err();
        assert!(e.contains("cannot be allowed for the whole session"), "{e}");
        assert!(rt
            .set_permission_mode("sk", PermissionMode::Bypass)
            .unwrap_err()
            .contains("always ask"));
        rt.0.lock().unwrap().running.clear();
        cleanup(&root);
    }
    #[test]
    fn a_scout_chat_on_an_account_freddai_cannot_enforce_is_refused_by_name() {
        let root = workspace("gemini", vec![]);
        let rt = Runtime::open(root.clone()).unwrap();
        let e = rt
            .launch_with(
                SCOUT_WORKSPACE_ID.into(),
                Some("acct".into()),
                "hello".into(),
                None,
                LaunchOptions::default(),
            )
            .unwrap_err();
        assert!(
            e.contains("\"Work account\"")
                && e.contains("gemini")
                && e.contains("Pick a Claude, Codex or OpenRouter account"),
            "{e}"
        );
        assert!(rt.snapshot().sessions.is_empty(), "nothing was started");
        for provider in [
            "gemini",
            "cursor",
            "copilot",
            "opencode",
            "grok",
            "antigravity",
        ] {
            assert!(
                !crate::scout_safeguard::provider_enforced(provider),
                "{provider}"
            );
        }
        for provider in ["claude", "codex", "openrouter"] {
            assert!(
                crate::scout_safeguard::provider_enforced(provider),
                "{provider}"
            );
        }
        cleanup(&root);
    }
}

#[cfg(test)]
mod quote_tests {
    use super::tests::cleanup;
    use super::*;

    fn workspace() -> PathBuf {
        let root = std::env::temp_dir().join(id());
        fs::create_dir_all(&root).unwrap();
        let ws = json!({"accounts":[{"id":"acct","name":"A","provider":"claude","color":"#fff"}],
            "projects":[{"id":"p","name":"P","path":"/tmp","color":"#fff","policy":"inherit","account":null,"last":null}],
            "preferences":{},"schedules":[],"queues":[],
            "sessions":[{"id":"t","project":"p","account":"acct","title":"T","status":"done","updated":1,"provider_id":"prov-1","pending":null,"error":null,
                "messages":[{"id":"m1","role":"user","text":"Fix   the\n\nbug please"},{"id":"m2","role":"assistant","text":"Done: I changed the parser and it works now."}]}]});
        fs::write(
            root.join(crate::workspace_store::LEGACY_JSON),
            ws.to_string(),
        )
        .unwrap();
        root
    }
    fn session(rt: &Runtime) -> Session {
        rt.snapshot()
            .sessions
            .into_iter()
            .find(|s| s.id == "t")
            .unwrap()
    }
    fn wait_idle(rt: &Runtime, launches: usize, root: &Path) {
        for _ in 0..400 {
            if test_agent::launches(root).len() >= launches
                && !rt.0.lock().unwrap().running.contains_key("t")
            {
                return;
            }
            std::thread::sleep(Duration::from_millis(20));
        }
        panic!("turn did not finish");
    }
    fn lie(id: &str) -> Quote {
        Quote {
            id: id.into(),
            author: "user".into(),
            excerpt: "client lie".into(),
        }
    }
    fn last_user(s: &Session) -> &Message {
        s.messages.iter().rev().find(|m| m.role == "user").unwrap()
    }

    #[test]
    fn quotes_serde_is_backward_compatible() {
        let plain: Message =
            serde_json::from_value(json!({"id":"a","role":"user","text":"hi"})).unwrap();
        assert!(plain.quotes.is_empty());
        assert!(serde_json::to_value(&plain)
            .unwrap()
            .get("quotes")
            .is_none());
        let quoted = Message {
            quotes: vec![Quote {
                id: "m1".into(),
                author: "assistant".into(),
                excerpt: "e".into(),
            }],
            ..plain
        };
        let wire = serde_json::to_value(&quoted).unwrap();
        assert_eq!(
            wire["quotes"],
            json!([{"id":"m1","author":"assistant","excerpt":"e"}])
        );
        assert!(serde_json::from_value::<Message>(wire).unwrap() == quoted);
        let none = serde_json::to_value(LaunchOptions::default()).unwrap();
        assert!(none.get("quote").is_none() && none.get("reply_quotes").is_none());
        let opts: LaunchOptions = serde_json::from_value(
            json!({"quote":{"id":"m1"},"reply_quotes":[{"id":"m2","author":"user","excerpt":"x"}]}),
        )
        .unwrap();
        assert_eq!(opts.quote.unwrap().id, "m1");
        assert_eq!(opts.reply_quotes.len(), 1);
    }

    #[test]
    fn excerpts_are_flattened_truncated_and_ids_validated() {
        assert_eq!(quote_excerpt("  a \n\t b   c ", 280), "a b c");
        let long = "é".repeat(300);
        let cut = quote_excerpt(&long, 280);
        assert_eq!(cut.chars().count(), 281);
        assert!(cut.ends_with('\u{2026}'));
        assert!(
            !quote_valid(&lie(""))
                && !quote_valid(&lie("   "))
                && !quote_valid(&lie(&"x".repeat(201)))
                && quote_valid(&lie(&"x".repeat(200)))
        );
        let root = workspace();
        let rt = Runtime::open(root.clone()).unwrap();
        rt.0.lock().unwrap().load_transcript("t").unwrap();
        let s = session(&rt);
        let real = resolve_quote(&s, &lie("m2"));
        assert_eq!(
            (real.author.as_str(), real.excerpt.as_str()),
            ("assistant", "Done: I changed the parser and it works now.")
        );
        assert_eq!(Quote::of(&s.messages[0]).excerpt, "Fix the bug please");
        let unknown = resolve_quote(
            &s,
            &Quote {
                id: "gone".into(),
                author: "system".into(),
                excerpt: "a\n  b".into(),
            },
        );
        assert_eq!(
            (unknown.author.as_str(), unknown.excerpt.as_str()),
            ("assistant", "a b")
        );
        assert!(attach_quote(&root, &s, Some(&lie(""))).is_empty());
        assert!(fs::read_to_string(root.join("logs/preferences.log"))
            .unwrap_or_default()
            .contains("ev=quote_dropped level=warn thread=t reason=empty_id"));
        cleanup(&root);
    }

    #[test]
    fn quoted_message_survives_a_store_reload() {
        let root = workspace();
        let rt = Runtime::open(root.clone()).unwrap();
        test_agent::set(&root, &["-c", "pass"]);
        let options = LaunchOptions {
            quote: Some(lie("m2")),
            ..Default::default()
        };
        rt.launch_with("p".into(), None, "Why?".into(), Some("t".into()), options)
            .unwrap();
        wait_idle(&rt, 1, &root);
        rt.flush().unwrap();
        drop(rt);
        let rt = Runtime::open(root.clone()).unwrap();
        rt.0.lock().unwrap().load_transcript("t").unwrap();
        let s = session(&rt);
        let sent = last_user(&s);
        assert_eq!(sent.text, "Why?");
        assert_eq!(
            sent.quotes,
            vec![Quote {
                id: "m2".into(),
                author: "assistant".into(),
                excerpt: "Done: I changed the parser and it works now.".into()
            }]
        );
        cleanup(&root);
    }

    #[test]
    fn launch_stores_resolved_quote_prefaces_the_prompt_and_does_not_leak() {
        let root = workspace();
        let rt = Runtime::open(root.clone()).unwrap();
        test_agent::set(&root, &["-c", "pass"]);
        let options = LaunchOptions {
            quote: Some(lie("m2")),
            ..Default::default()
        };
        rt.launch_with("p".into(), None, "Why?".into(), Some("t".into()), options)
            .unwrap();
        wait_idle(&rt, 1, &root);
        let (launched, prompt) = test_agent::launches(&root).remove(0);
        assert_eq!(prompt, "[The user is replying to this earlier message from the assistant: \"Done: I changed the parser and it works now.\"]\n\nWhy?");
        assert!(
            launched.options.quote.is_none() && launched.options.reply_quotes.is_empty(),
            "never a session default"
        );
        let s = session(&rt);
        assert_eq!(last_user(&s).text, "Why?");
        assert_eq!(
            last_user(&s).quotes[0].author,
            "assistant",
            "real role, not the client's claim"
        );
        // The next message, sent without a quote, carries none.
        rt.launch_with(
            "p".into(),
            None,
            "Thanks".into(),
            Some("t".into()),
            LaunchOptions::default(),
        )
        .unwrap();
        wait_idle(&rt, 2, &root);
        assert_eq!(test_agent::launches(&root)[1].1, "Thanks");
        let s = session(&rt);
        assert!(last_user(&s).quotes.is_empty() && s.options.quote.is_none());
        cleanup(&root);
    }

    #[test]
    fn unknown_quote_id_keeps_the_sanitized_client_excerpt() {
        let root = workspace();
        let rt = Runtime::open(root.clone()).unwrap();
        test_agent::set(&root, &["-c", "pass"]);
        let quote = Quote {
            id: "not-loaded".into(),
            author: "user".into(),
            excerpt: "older\n\n  text".into(),
        };
        rt.launch_with(
            "p".into(),
            None,
            "Hm".into(),
            Some("t".into()),
            LaunchOptions {
                quote: Some(quote),
                ..Default::default()
            },
        )
        .unwrap();
        wait_idle(&rt, 1, &root);
        assert_eq!(
            last_user(&session(&rt)).quotes,
            vec![Quote {
                id: "not-loaded".into(),
                author: "user".into(),
                excerpt: "older text".into()
            }]
        );
        assert!(test_agent::launches(&root)[0].1.starts_with(
            "[The user is replying to this earlier message from the user: \"older text\"]"
        ));
        cleanup(&root);
    }

    #[test]
    fn new_thread_does_not_persist_the_quote_as_a_session_default() {
        let root = workspace();
        let rt = Runtime::open(root.clone()).unwrap();
        test_agent::set(&root, &["-c", "pass"]);
        let options = LaunchOptions {
            quote: Some(lie("x")),
            reply_quotes: vec![lie("y")],
            ..Default::default()
        };
        let sid = rt
            .launch_with("p".into(), None, "First".into(), None, options)
            .unwrap();
        for _ in 0..400 {
            if !rt.0.lock().unwrap().running.contains_key(&sid) {
                break;
            }
            std::thread::sleep(Duration::from_millis(20));
        }
        let s = rt
            .snapshot()
            .sessions
            .into_iter()
            .find(|s| s.id == sid)
            .unwrap();
        assert!(s.options.quote.is_none() && s.options.reply_quotes.is_empty());
        cleanup(&root);
    }

    #[test]
    fn queued_message_keeps_its_quote_until_promotion() {
        let root = workspace();
        let rt = Runtime::open(root.clone()).unwrap();
        test_agent::set(&root, &["-c", "pass"]);
        let (tx, _rx) = mpsc::channel();
        rt.0.lock().unwrap().running.insert("t".into(), tx);
        let options = LaunchOptions {
            quote: Some(lie("m1")),
            queue_if_busy: true,
            request_id: Some("qq".into()),
            ..Default::default()
        };
        rt.launch_with(
            "p".into(),
            None,
            "Queued reply".into(),
            Some("t".into()),
            options,
        )
        .unwrap();
        assert_eq!(
            rt.snapshot().queues[0].messages[0]
                .options
                .quote
                .as_ref()
                .unwrap()
                .id,
            "m1"
        );
        rt.0.lock().unwrap().running.remove("t");
        rt.queue_tick();
        wait_idle(&rt, 1, &root);
        let s = session(&rt);
        assert_eq!(
            last_user(&s).quotes,
            vec![Quote {
                id: "m1".into(),
                author: "user".into(),
                excerpt: "Fix the bug please".into()
            }]
        );
        assert!(test_agent::launches(&root)[0]
            .1
            .contains("replying to this earlier message from the user: \"Fix the bug please\""));
        cleanup(&root);
    }

    #[test]
    fn steered_message_stores_the_resolved_quote_and_prefaces_only_the_provider_text() {
        let root = workspace();
        let rt = Runtime::open(root.clone()).unwrap();
        let message = QueuedMessage {
            id: "steer-1".into(),
            prompt: "Actually, redo it".into(),
            options: LaunchOptions {
                quote: Some(lie("m2")),
                ..Default::default()
            },
        };
        assert_eq!(rt.steer_prompt("t", &message),
            "[The user is replying to this earlier message from the assistant: \"Done: I changed the parser and it works now.\"]\n\nActually, redo it");
        rt.record_steering("t", message).unwrap();
        let s = session(&rt);
        let sent = last_user(&s);
        assert_eq!(
            (sent.id.as_str(), sent.text.as_str()),
            ("steer-1", "Actually, redo it")
        );
        assert_eq!(sent.quotes[0].author, "assistant");
        assert_eq!(
            sent.quotes[0].excerpt,
            "Done: I changed the parser and it works now."
        );
        let plain = QueuedMessage {
            id: "steer-2".into(),
            prompt: "Plain".into(),
            options: LaunchOptions::default(),
        };
        assert_eq!(rt.steer_prompt("t", &plain), "Plain");
        rt.record_steering("t", plain).unwrap();
        assert!(last_user(&session(&rt)).quotes.is_empty());
        cleanup(&root);
    }
}
