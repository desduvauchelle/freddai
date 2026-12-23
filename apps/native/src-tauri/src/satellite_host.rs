//! Host side of a Mac satellite: runs desktop (Tauri) commands by name for the `/v1/desktop` companion route.
//!
//! The satellite runs the full desktop UI and forwards each `invoke(command, args)` here. This process is
//! the headless companion server (no `AppHandle`), so every command is mapped onto what the desktop command
//! body does: a host RPC (via `desktop::rpc`, which keeps host restart/upgrade recovery), a free function
//! against the host's data root, a git action, or a headless PTY. Commands that only make sense on the
//! satellite's own screen/machine return a loud error so a mis-route cannot go unnoticed.
//!
//! Args arrive exactly as the webview sent them. Tauri accepts camelCase and snake_case from JS, so
//! `get` tries the snake_case name and then its camelCase form.
use crate::{desktop, satellite_terminals as terminals};
use desktop::Host;
use serde::{de::DeserializeOwned, Serialize};
use serde_json::{json, Value};
use std::{
    path::{Path, PathBuf},
    sync::Mutex,
};

/// Commands that act on the satellite's own windows, screen, microphone, updater or show-and-tell state.
/// Each prefix/name is matched by `runs_on_satellite`.
const SATELLITE_PREFIXES: [&str; 4] = ["voice_", "show_and_tell_", "satellite_", "updater_"];
const SATELLITE_ONLY: [&str; 17] = [
    "open_project_vscode",
    "open_thread_window",
    "open_app_window",
    "focus_main_window",
    "dashboard_home_ack",
    "dashboard_take_recovery",
    "ui_error_log",
    "browser_view",
    "preview_open",
    "preview_port_listening",
    "preview_file_url",
    "capture_screenshot",
    "stage_pasted_files",
    "platform",
    "check_for_updates",
    "install_update",
    "restart_app",
];
/// Host-side flows that open a browser or loopback listener on the host Mac.
const HOST_BROWSER_FLOWS: [&str; 10] = [
    "google_config_get",
    "google_config_set",
    "google_connect_start",
    "google_connect_status",
    "login",
    "cancel_login",
    "mcp_status",
    "mcp_login",
    "mcp_login_state",
    "mcp_login_cancel",
];

/// Scout commands forwarded to the host by name; the host owns all Scout data (`<root>/scout-v6/`).
const SCOUT_OPS: [&str; 24] = [
    "scout_auto_state",
    "scout_sync_now",
    "scout_import_status",
    "scout_import_run",
    "scout_list_archived",
    "scout_mail_thread",
    "scout_mail_attachment",
    "scout_mail_send",
    "scout_mail_draft",
    "scout_mail_archive",
    "scout_mail_mark_read",
    "scout_auto_delete_bucket",
    "scout_auto_run_item",
    "scout_feed_list",
    "scout_feed_mark_read",
    "scout_notify_pending",
    "scout_notify_ack",
    "scout_notes_list",
    "scout_notes_get",
    "scout_notes_passes",
    "scout_notes_run_pass",
    "scout_notes_restore",
    "scout_notes_mark_read",
    "scout_notes_set_thread",
];
const SKILL_SOURCE_PATH_ERROR: &str = "Uploading skill files from this Mac's disk is only available on the host Mac: the file is not on the host. Use the host Mac, or add the skill text in the editor.";
const SCOUT_THREAD_ERROR: &str =
    "Scout chat and skill threads can only be started on the host Mac.";

fn scout_op(command: &str) -> Result<&'static str, String> {
    SCOUT_OPS
        .iter()
        .find(|c| **c == command)
        .copied()
        .ok_or_else(|| format!("Unknown desktop command: {command}"))
}

/// The `params` object Scout commands take; absent is an error, like a missing Tauri argument.
fn params_arg(args: &Value) -> Result<Value, String> {
    match get::<Value>(args, "params")? {
        Value::Null => Err("Invalid argument `params`: missing".into()),
        v => Ok(v),
    }
}

fn runs_on_satellite(command: &str) -> bool {
    SATELLITE_ONLY.contains(&command)
        || command == "open_release_page"
        || SATELLITE_PREFIXES.iter().any(|p| command.starts_with(p))
}

/// Read-only commands the satellite polls continuously; the relay skips its exactly-once receipt for them.
pub fn is_read_only(command: &str) -> bool {
    matches!(
        command,
        "snapshot"
            | "snapshot_since"
            | "terminal_poll"
            | "tool_text"
            | "thread_message"
            | "generated_file"
            | "markdown_file_read"
            | "preview_attachment"
            | "load_project_order"
            | "load_account_order"
            | "startup_status"
            | "awake_status"
            | "auth_status"
            | "login_state"
            | "account_usage"
            | "recommended_agent"
            | "account_models"
            | "git_status"
            | "git_history"
            | "git_diff_file"
            | "git_branches"
            | "git_pr_status"
            | "git_ship_preview"
            | "git_commit_message_state"
            | "detect_agents"
            | "detect_existing_sign_ins"
            | "list_slash_commands"
            | "list_project_files"
            | "import_candidates"
            | "commander_state"
            | "commander_todos"
            | "commander_notes"
            | "commander_note_read"
            | "commander_activity"
            | "commander_proposals"
            | "commander_settings_get"
            | "commander_token_maxing_get"
            | "commander_profile"
            | "commander_memory"
            | "commander_procedures"
            | "vault_list"
            | "vault_operations"
            | "vault_handoffs"
            | "project_server_status"
            | "project_servers_status"
            | "vanity_stats"
            | "day_summary"
            | "google_accounts"
            | "google_triggers"
            | "email_followups_status"
            | "google_capability"
            | "companion_devices"
            | "vscode_available"
            | "scout_auto_state"
            | "scout_auto_proposals"
            | "scout_auto_run_status"
            | "scout_import_status"
            | "scout_feed_list"
            | "scout_notify_pending"
            | "scout_notes_list"
            | "scout_notes_get"
            | "scout_notes_passes"
            | "scout_inbox_read"
            | "scout_sources_read"
            | "scout_file_read"
            | "scout_skill_list"
            | "scout_skill_read_text"
            | "scout_skill_read_bytes"
            | "openrouter_status"
            | "connectors_status"
            | "connectors_provider"
            | "apple_mail_status"
            | "boards_list"
            | "boards_get"
            | "pages_list"
            | "pages_get"
    )
}

fn camel(name: &str) -> String {
    let mut out = String::new();
    let mut upper = false;
    for c in name.chars() {
        if c == '_' {
            upper = true
        } else if upper {
            out.extend(c.to_uppercase());
            upper = false
        } else {
            out.push(c)
        }
    }
    out
}

/// Deserializes one argument like Tauri would: absent/null becomes `None` for `Option`, an error otherwise.
fn get<T: DeserializeOwned>(args: &Value, name: &str) -> Result<T, String> {
    let value = args
        .get(name)
        .or_else(|| args.get(camel(name)))
        .cloned()
        .unwrap_or(Value::Null);
    serde_json::from_value(value).map_err(|e| format!("Invalid argument `{name}`: {e}"))
}

/// Adds the optional managed-project id to host params; absent or null leaves them untouched (Master Chief).
fn with_project(args: &Value, mut params: Value) -> Result<Value, String> {
    if let Some(project) = get::<Option<String>>(args, "project")? {
        params["project"] = json!(project);
    }
    Ok(params)
}

fn ser<T: Serialize>(value: T) -> Result<Value, String> {
    serde_json::to_value(value).map_err(|e| e.to_string())
}

struct Ctx<'a> {
    root: &'a Path,
    make: &'a dyn Fn() -> Result<Host, String>,
    host: std::cell::OnceCell<Host>,
}

impl Ctx<'_> {
    /// Built at most once per dispatch, and only for commands that need the host.
    fn host(&self) -> Result<&Host, String> {
        if let Some(h) = self.host.get() {
            return Ok(h);
        }
        let h = (self.make)()?;
        Ok(self.host.get_or_init(|| h))
    }
    fn rpc(&self, op: &'static str, payload: Value) -> Result<Value, String> {
        let host = self.host()?.clone();
        tauri::async_runtime::block_on(desktop::rpc(host, op, payload))
    }
}

/// Process-wide host handle per root: `host_binary` hashes the whole executable, which must not happen per poll.
fn shared_host(root: &Path) -> Result<Host, String> {
    static CACHE: Mutex<Option<(PathBuf, Host)>> = Mutex::new(None);
    let mut cache = CACHE
        .lock()
        .map_err(|_| "Host handle is unavailable".to_string())?;
    if let Some((cached_root, host)) = cache.as_ref() {
        if cached_root == root {
            return Ok(host.clone());
        }
    }
    let host = Host::new(root.to_path_buf(), desktop::host_binary(root)?);
    *cache = Some((root.to_path_buf(), host.clone()));
    Ok(host)
}

pub fn dispatch(root: &Path, command: &str, args: &Value) -> Result<Value, String> {
    let make = || shared_host(root);
    dispatch_with(root, &make, command, args)
}

fn dispatch_with(
    root: &Path,
    make: &dyn Fn() -> Result<Host, String>,
    command: &str,
    args: &Value,
) -> Result<Value, String> {
    let ctx = Ctx {
        root,
        make,
        host: Default::default(),
    };
    let result = run(&ctx, command, args);
    if let Err(error) = &result {
        eprintln!(
            "{}",
            json!({"event": "satellite.desktop_command_failed", "command": command, "error": error})
        );
    }
    result
}

/// The user's one voice dictionary lives on the host; satellites edit and read it here (payloads mirror desktop.rs).
fn voice_dictionary_command(root: &Path, command: &str, args: &Value) -> Result<Value, String> {
    use freddai_core::voice_dictionary as dict;
    fn json_of<T: serde::Serialize>(v: T) -> Result<Value, String> {
        serde_json::to_value(v).map_err(|e| e.to_string())
    }
    match command {
        "voice_dictionary_list" => dict::list(root).map(|rules| json!({ "rules": rules })),
        "voice_dictionary_add" => json_of(dict::add(root, get(args, "input")?, "settings")?),
        "voice_dictionary_update" => json_of(dict::update(
            root,
            &get::<String>(args, "id")?,
            get(args, "patch")?,
        )?),
        "voice_dictionary_remove" => json_of(dict::remove(root, &get::<String>(args, "id")?)?),
        "voice_dictionary_preview" => {
            json_of(dict::apply_from_disk(root, &get::<String>(args, "text")?)?)
        }
        _ => Err(format!("Unknown desktop command: {command}")),
    }
}

fn run(ctx: &Ctx, command: &str, args: &Value) -> Result<Value, String> {
    if crate::companion_operations::is_desktop_only(command) {
        return Err("desktop-only operation".into());
    }
    if command == "vscode_available" {
        return Ok(json!(false));
    } // the editor would open on the host, never here
      // The one `voice_` command a satellite sends to the host: speech synthesis (headless local TTS in this process).
    if command == "voice_local_remote" {
        let (operation, input): (String, Value) = (get(args, "operation")?, get(args, "input")?);
        return crate::voice::local_tts::local_speech_remote(ctx.root, &operation, &input);
    }
    if command.starts_with("voice_dictionary_") {
        return voice_dictionary_command(ctx.root, command, args);
    }
    if runs_on_satellite(command) {
        return Err(format!("{command} runs on the satellite Mac, not the host"));
    }
    if HOST_BROWSER_FLOWS.contains(&command) {
        // `login` spawns the provider CLI's browser/loopback sign-in (codex/grok `login`, or a Terminal
        // session for Claude/Gemini) on the host Mac, and Google OAuth redirects to a loopback listener on the
        // host, so neither can be completed from a satellite. `cancel_login` only pairs with `login`.
        return Err(match command {
            "login" | "cancel_login" => "Sign in on your original Mac: the login flow opens a browser there.".to_string(),
            // MCP servers are edited in this Mac's own agent config files, while sign-in and its status run through the host's CLI profiles.
            "mcp_status" | "mcp_login" | "mcp_login_state" | "mcp_login_cancel" => "MCP server sign-in must be done on your original Mac: the login flow opens a browser there.".to_string(),
            _ => format!("{command} must be done on your original Mac: the Google sign-in lands on its browser."),
        });
    }
    let root = ctx.root;
    match command {
        // ---- forwarded host ops (payloads mirror desktop.rs) ----
        "snapshot" => ctx.rpc("snapshot", json!({})),
        "snapshot_since" => {
            let (revision, host_id, open, have): (u64, Option<String>, Option<Vec<String>>, Option<Vec<String>>) =
                (get(args, "revision")?, get(args, "host_id")?, get(args, "open_threads")?, get(args, "loaded_threads")?);
            // Older hosts ignore openThreads; request whole changed sessions so compatibility projection is lossless.
            ctx.rpc("snapshot_since", json!({"revision": revision, "hostId": host_id, "messageDeltas": open.is_none(), "openThreads": open, "loadedThreads": have}))
        }
        "tool_text" => {
            let (thread, message, offset, hash): (String, String, u64, Option<String>) =
                (get(args, "thread")?, get(args, "message")?, get(args, "offset")?, get(args, "hash")?);
            let host = ctx.host()?;
            match desktop::call_with_recovery(host, "tool_text", json!({"thread": thread, "message": message, "offset": offset, "hash": hash})) {
                Err(e) if e.contains("Unknown host command") => {
                    let db = desktop::call_with_recovery(host, "snapshot", json!({}))?;
                    let text = db["sessions"].as_array().and_then(|s| s.iter().find(|s| s["id"] == thread))
                        .and_then(|s| s["messages"].as_array()).and_then(|m| m.iter().find(|m| m["id"] == message && m["role"] == "tool"))
                        .and_then(|m| m["text"].as_str()).ok_or("Tool output unavailable")?;
                    freddai_core::desktop_snapshot::text_chunk(text, offset as usize, hash.as_deref())
                }
                other => other,
            }
        }
        "thread_message" => {
            let (thread, id): (String, String) = (get(args, "thread")?, get(args, "id")?);
            ctx.rpc("thread_message", json!({"thread": thread, "id": id}))
        }
        "generated_file" => {
            let (thread, href, offset, length): (String, String, u64, Option<u64>) =
                (get(args, "thread")?, get(args, "href")?, get(args, "offset")?, get(args, "length")?);
            tauri::async_runtime::block_on(desktop::generated_chunk(ctx.host()?.clone(), thread, href, offset, length))
        }
        "markdown_file_read" => {
            let (thread, href, known): (String, String, Option<u64>) = (get(args, "thread")?, get(args, "href")?, get(args, "known")?);
            tauri::async_runtime::block_on(desktop::markdown_read_call(ctx.host()?.clone(), thread, href, known))
        }
        "markdown_file_write" => {
            let (thread, href, text, expected): (String, String, String, Option<u64>) = (get(args, "thread")?, get(args, "href")?, get(args, "text")?, get(args, "expected")?);
            tauri::async_runtime::block_on(desktop::markdown_write_call(ctx.host()?.clone(), thread, href, text, expected))
        }
        "detect_agents" => ctx.rpc("detect_agents", json!({})),
        "detect_existing_sign_ins" => ctx.rpc("detect_existing_sign_ins", json!({})),
        "connect_existing" => ctx.rpc("connect_existing", json!({"provider": get::<String>(args, "provider")?, "name": get::<Option<String>>(args, "name")?, "color": get::<Option<String>>(args, "color")?})),
        "add_account" => ctx.rpc("add_account", json!({"name": get::<String>(args, "name")?, "provider": get::<String>(args, "provider")?, "color": get::<String>(args, "color")?})),
        "set_account_enabled" => ctx.rpc("set_account_enabled", json!({"account": get::<String>(args, "account")?, "enabled": get::<bool>(args, "enabled")?})),
        "remove_account" => ctx.rpc("remove_account", json!({"account": get::<String>(args, "account")?})),
        "rename_account" => ctx.rpc("rename_account", json!({"account": get::<String>(args, "account")?, "name": get::<String>(args, "name")?})),
        "recolor_account" => ctx.rpc("recolor_account", json!({"account": get::<String>(args, "account")?, "color": get::<String>(args, "color")?})),
        "set_project_pinned" => ctx.rpc("set_project_pinned", json!({"project": get::<String>(args, "project")?, "pinned": get::<bool>(args, "pinned")?})),
        "set_project_hidden" => ctx.rpc("set_project_hidden", json!({"project": get::<String>(args, "project")?, "hidden": get::<bool>(args, "hidden")?})),
        "save_project" => ctx.rpc("save_project", json!({"project": get::<Value>(args, "project")?})),
        // ---- project dev servers: run on the host Mac, where the projects and servers live ----
        "project_server_status" | "project_server_start" | "project_server_stop" | "project_servers_status" => {
            use freddai_core::project_server as ps;
            let entries = ctx.rpc("project_dev_servers", json!({})).map_err(|e| format!("project_server_unavailable: {e}")).and_then(ps::parse)?;
            match command {
                "project_server_status" => Ok(ps::status(root, &entries, &get::<String>(args, "project")?)),
                "project_server_start" => ps::start(root, &entries, &get::<String>(args, "project")?, std::time::Duration::from_secs(5)),
                "project_server_stop" => ps::stop(root, &entries, &get::<String>(args, "project")?),
                _ => Ok(ps::all_status(root, &entries)),
            }
        }
        "import_project" => ctx.rpc("import_project", json!({"path": get::<String>(args, "path")?, "color": get::<String>(args, "color")?})),
        "import_candidates" => ctx.rpc("import_candidates", json!({})),
        "import_sessions" => ctx.rpc("import_sessions", json!({"sessions": get::<Value>(args, "sessions")?})),
        "save_preferences" => ctx.rpc("save_preferences", json!({"preferences": get::<Option<Value>>(args, "preferences")?, "patch": get::<Option<Value>>(args, "patch")?})),
        "commander_state" => ctx.rpc("commander_state", with_project(args, json!({}))?),
        "commander_todos" => ctx.rpc("commander_todos", with_project(args, json!({}))?),
        "commander_todo_save" => ctx.rpc("commander_todo_save", with_project(args, json!({"todo": get::<Value>(args, "todo")?}))?),
        "commander_notes" => ctx.rpc("commander_notes", with_project(args, json!({}))?),
        "commander_note_read" => ctx.rpc("commander_note_read", with_project(args, json!({"name": get::<String>(args, "name")?}))?),
        "commander_note_write" => ctx.rpc("commander_note_write", with_project(args, json!({"name": get::<String>(args, "name")?, "body": get::<String>(args, "body")?}))?),
        "commander_note_delete" => ctx.rpc("commander_note_delete", with_project(args, json!({"name": get::<String>(args, "name")?}))?),
        "commander_proposals" => ctx.rpc("commander_proposals", with_project(args, json!({}))?),
        "commander_proposal_respond" => {
            let mut p = with_project(args, json!({"id": get::<String>(args, "id")?, "approve": get::<bool>(args, "approve")?, "prompt": get::<Option<String>>(args, "prompt")?}))?;
            if let Some(mode) = get::<Option<String>>(args, "permission_mode")? {
                p["permission_mode"] = json!(mode);
            }
            ctx.rpc("commander_proposal_respond", p)
        }
        "manager_ensure" => ctx.rpc("manager_ensure", json!({"project": get::<String>(args, "project")?})),
        "commander_activity" => {
            let mut p = with_project(args, json!({}))?;
            if let Some(limit) = get::<Option<u32>>(args, "limit")? { p["limit"] = json!(limit); }
            ctx.rpc("commander_activity", p)
        }
        "commander_settings_get" => ctx.rpc("commander_settings_get", json!({})),
        "commander_settings_save" => ctx.rpc("commander_settings_save", json!({"settings": get::<Value>(args, "settings")?})),
        "commander_token_maxing_get" => ctx.rpc("commander_token_maxing_get", json!({})),
        "commander_token_maxing_save" => ctx.rpc("commander_token_maxing_save", json!({"settings": get::<Value>(args, "settings")?})),
        "commander_profile" => ctx.rpc("commander_profile", json!({})),
        "commander_profile_save" => ctx.rpc("commander_profile_save", json!({"name": get::<Option<String>>(args, "name")?, "soul": get::<Option<String>>(args, "soul")?, "user": get::<Option<String>>(args, "user")?, "reason": get::<Option<String>>(args, "reason")?})),
        "commander_revision_restore" => ctx.rpc("commander_revision_restore", json!({"file": get::<String>(args, "file")?, "at": get::<String>(args, "at")?})),
        "commander_memory" => ctx.rpc("commander_memory", with_project(args, json!({}))?),
        "vault_list" => ctx.rpc("vault_list", json!({})),
        "connectors_status" => ctx.rpc("connectors_status", json!({})),
        "connectors_provider" => ctx.rpc("connectors_provider", json!({})),
        "connectors_refresh" => ctx.rpc("connectors_refresh", json!({})),
        "connectors_connect" => ctx.rpc("connectors_connect", json!({"toolkit": get::<String>(args, "toolkit")?})),
        "connectors_disconnect" => ctx.rpc("connectors_disconnect", json!({"id": get::<String>(args, "id")?})),
        "connectors_cancel_pending" => ctx.rpc("connectors_cancel_pending", json!({"id": get::<String>(args, "id")?})),
        "connectors_set_credential" => ctx.rpc("connectors_set_credential", json!({"value": get::<Option<String>>(args, "value")?})),
        "connectors_set_provider" => ctx.rpc("connectors_set_provider", json!({"provider": get::<String>(args, "provider")?})),
        "openrouter_status" => ctx.rpc("openrouter_status", json!({})),
        "openrouter_set_key" => ctx.rpc("openrouter_set_key", json!({"key": get::<Option<String>>(args, "key")?})),
        "openrouter_check_model" => ctx.rpc("openrouter_check_model", json!({"model": get::<String>(args, "model")?})),
        "openrouter_decision_models" => ctx.rpc("openrouter_decision_models", json!({})),
        // ---- Scout (mail triage). Everything runs on the host and reads/writes the HOST's `<root>/scout-v6/`. ----
        "connectors_apple_mail_accounts" => ctx.rpc("connectors_apple_mail_accounts", json!({})),
        "apple_mail_status" => ctx.rpc("apple_mail_status", json!({})),
        "apple_mail_set_enabled" => ctx.rpc("apple_mail_set_enabled", json!({"enabled": get::<bool>(args, "enabled")?})),
        "apple_mail_check_access" => ctx.rpc("apple_mail_check_access", json!({})),
        "scout_auto_state" | "scout_sync_now" | "scout_import_status" | "scout_import_run" => ctx.rpc(scout_op(command)?, json!({})),
        "scout_list_archived" | "scout_mail_thread" | "scout_mail_attachment" | "scout_mail_send" | "scout_mail_draft" | "scout_mail_archive" | "scout_mail_mark_read"
        | "scout_auto_delete_bucket" | "scout_auto_run_item" | "scout_feed_list" | "scout_feed_mark_read" | "scout_notify_pending" | "scout_notify_ack"
        | "scout_notes_list" | "scout_notes_get" | "scout_notes_passes" | "scout_notes_run_pass" | "scout_notes_restore"
        | "scout_notes_mark_read" | "scout_notes_set_thread" => ctx.rpc(scout_op(command)?, params_arg(args)?),
        "scout_auto_activate" => ctx.rpc("scout_auto_activate", json!({"bucket_id": get::<String>(args, "bucket_id")?, "mode": get::<String>(args, "mode")?, "revision": get::<String>(args, "revision")?, "account": get::<Option<String>>(args, "account")?, "project": get::<Option<String>>(args, "project")?})),
        "scout_auto_pause" => ctx.rpc("scout_auto_pause", json!({"bucket_id": get::<String>(args, "bucket_id")?, "paused": get::<bool>(args, "paused")?})),
        "scout_auto_proposals" => ctx.rpc("scout_auto_proposals", json!({"state": get::<Option<String>>(args, "state")?, "bucket_id": get::<Option<String>>(args, "bucket_id")?})),
        "scout_auto_muted_senders" => ctx.rpc("scout_auto_muted_senders", json!({})),
        "scout_auto_unmute_sender" => ctx.rpc("scout_auto_unmute_sender", json!({"sender": get::<String>(args, "sender")?, "account": get::<String>(args, "account")?, "bucket_id": get::<String>(args, "bucket_id")?})),
        "scout_auto_respond" => ctx.rpc("scout_auto_respond", json!({"id": get::<String>(args, "id")?, "decision": get::<String>(args, "decision")?, "request_id": get::<Option<String>>(args, "request_id")?})),
        "scout_auto_issue_action" => ctx.rpc("scout_auto_issue_action", json!({"id": get::<String>(args, "id")?, "action": get::<String>(args, "action")?, "until": get::<Option<Value>>(args, "until")?, "note": get::<Option<String>>(args, "note")?})),
        "scout_auto_run_status" => ctx.rpc("scout_auto_run_status", json!({"proposal_id": get::<String>(args, "proposal_id")?})),
        "scout_auto_undo" => ctx.rpc("scout_auto_undo", json!({"proposal_id": get::<String>(args, "proposal_id")?})),
        "scout_auto_run_triage" => ctx.rpc("scout_auto_run_triage", json!({"model": get::<Option<String>>(args, "model")?, "project": get::<Option<String>>(args, "project")?, "account": get::<Option<String>>(args, "account")?, "prompt": get::<String>(args, "prompt")?, "request_id": get::<Option<String>>(args, "request_id")?})),
        "scout_history_signals" => ctx.rpc("google_history_signals", json!({"sources": get::<Vec<Value>>(args, "sources")?, "windowDays": get::<Option<i64>>(args, "window_days")?})),
        // The desktop commands return these files as JSON text, so the satellite UI gets the same string.
        "scout_inbox_read" => crate::scout_files::inbox_read(root).map(|v| json!(v.to_string())),
        "scout_sources_read" => crate::scout_files::sources_read(root).map(|v| json!(v.to_string())),
        "scout_sources_write" => crate::scout_files::sources_write(root, &get::<String>(args, "content")?).map(|v| json!(v.to_string())),
        "scout_file_read" => crate::scout_files::file_read(root, &get::<String>(args, "name")?).map(|v| json!(v.to_string())),
        "scout_file_write" => crate::scout_files::file_write(root, &get::<String>(args, "name")?, &get::<String>(args, "content")?).map(|v| json!(v.to_string())),
        "scout_skill_list" => crate::scout_skills::list(root, &get::<String>(args, "bucket_id")?, &get::<String>(args, "skill")?),
        "scout_skill_read_text" => crate::scout_skills::read_text(root, &get::<String>(args, "bucket_id")?, &get::<String>(args, "path")?).map(|v| json!(v)),
        "scout_skill_write_text" => crate::scout_skills::write_text(root, &get::<String>(args, "bucket_id")?, &get::<String>(args, "path")?, &get::<String>(args, "content")?),
        "scout_skill_upload" | "scout_skill_replace" => {
            // A `sourcePath` names a file on the satellite's disk. The host would read ITS OWN file at that path
            // (or fail with a misleading not-found), so refuse it; bytes sent as `dataBase64` work.
            if get::<Option<String>>(args, "source_path")?.is_some() { return Err(SKILL_SOURCE_PATH_ERROR.into()); }
            let (bucket, path, data) = (get::<String>(args, "bucket_id")?, get::<String>(args, "path")?, get::<Option<String>>(args, "data_base64")?);
            if command == "scout_skill_upload" { crate::scout_skills::upload(root, &bucket, &path, data.as_deref(), None) } else { crate::scout_skills::replace(root, &bucket, &path, data.as_deref(), None) }
        }
        "scout_skill_delete" => crate::scout_skills::delete(root, &get::<String>(args, "bucket_id")?, &get::<String>(args, "path")?),
        "scout_skill_mkdir" => crate::scout_skills::mkdir(root, &get::<String>(args, "bucket_id")?, &get::<String>(args, "path")?),
        "scout_skill_create_from_shared" => crate::scout_skills::create_from_shared(root, &get::<String>(args, "bucket_id")?, &get::<String>(args, "shared_skill_name")?),
        "scout_skill_read_bytes" => crate::scout_skills::read_bytes(root, &get::<String>(args, "bucket_id")?, &get::<String>(args, "path")?),
        "vault_operations" => ctx.rpc("vault_operations", json!({"limit": get::<Option<u64>>(args, "limit")?})),
        "vault_handoffs" => ctx.rpc("vault_handoffs", json!({})),
        "vault_handoff_resolve" => ctx.rpc("vault_handoff_resolve", json!({"id": get::<String>(args, "id")?, "outcome": get::<String>(args, "outcome")?, "note": get::<Option<String>>(args, "note")?})),
        "commander_procedures" => ctx.rpc("commander_procedures", json!({"include_inactive": get::<Option<bool>>(args, "include_inactive")?.unwrap_or(true)})),
        "commander_memory_save" => ctx.rpc("commander_memory_save", with_project(args, json!({"memory": get::<Value>(args, "memory")?}))?),
        "project_manager_avatar_set" => ctx.rpc("project_manager_avatar_set", json!({"project": get::<String>(args, "project")?, "avatar": get::<Option<Value>>(args, "avatar")?})),
        "project_objective_set" => ctx.rpc("project_objective_set", json!({"project": get::<String>(args, "project")?, "objective": get::<Option<String>>(args, "objective")?})),
        "commander_settings_set" => {
            // Raw body: an explicit `null` clears a setting, an absent key leaves it alone.
            let body = args.as_object().ok_or("commander_settings_set expects a JSON object")?;
            let mut p = serde_json::Map::new();
            for key in ["account", "model"] {
                if let Some(value) = body.get(key) { p.insert(key.into(), value.clone()); }
            }
            ctx.rpc("commander_settings_set", Value::Object(p))
        }
        "login_state" => ctx.rpc("login_state", json!({"account": get::<String>(args, "account")?})),
        "auth_status" => ctx.rpc("auth_status", json!({"account": get::<String>(args, "account")?})),
        "auth_check" => ctx.rpc("auth_check", json!({"account": get::<String>(args, "account")?})),
        "account_models" => ctx.rpc("account_models", json!({"account": get::<String>(args, "account")?})),
        "account_usage" => ctx.rpc("account_usage", json!({"account": get::<String>(args, "account")?})),
        "recommended_agent" => ctx.rpc("recommended_agent", json!({"project": get::<String>(args, "project")?})),
        "consume_reset" => ctx.rpc("consume_reset", json!({"account": get::<String>(args, "account")?, "creditId": get::<String>(args, "credit_id")?, "idempotencyKey": get::<String>(args, "idempotency_key")?})),
        "vanity_stats" => ctx.rpc("vanity_stats", json!({"day_starts":get::<Vec<u64>>(args,"dayStarts")?, "hour_starts":get::<Vec<u64>>(args,"hourStarts")?, "month_starts":get::<Option<Vec<u64>>>(args,"monthStarts")?.unwrap_or_default()})),
        "day_summary" => ctx.rpc("day_summary", json!({"date": get::<String>(args, "date")?})),
        "summarize_day" => ctx.rpc("summarize_day", json!({"date": get::<String>(args, "date")?, "force": get::<Option<bool>>(args, "force")?.unwrap_or(false)})),
        "launch" if get::<Option<bool>>(args, "scout")?.unwrap_or(false) => Err(SCOUT_THREAD_ERROR.into()),
        "launch" => ctx.rpc("launch", json!({"project": get::<String>(args, "project")?, "account": get::<Option<String>>(args, "account")?, "prompt": get::<String>(args, "prompt")?, "existing": get::<Option<String>>(args, "existing")?, "options": get::<Option<Value>>(args, "options")?})),
        "list_slash_commands" => ctx.rpc("list_slash_commands", json!({"session": get::<Option<String>>(args, "session")?, "project": get::<Option<String>>(args, "project")?, "account": get::<Option<String>>(args, "account")?})),
        "list_project_files" => ctx.rpc("list_project_files", json!({"session": get::<Option<String>>(args, "session")?, "project": get::<Option<String>>(args, "project")?})),
        "queue_message" => ctx.rpc("queue_message", json!({"session": get::<String>(args, "session")?, "prompt": get::<String>(args, "prompt")?, "options": get::<Value>(args, "options")?})),
        "steer_message" => ctx.rpc("steer_message", json!({"session": get::<String>(args, "session")?, "prompt": get::<String>(args, "prompt")?, "options": get::<Value>(args, "options")?})),
        "stop_background_task" => ctx.rpc("stop_background_task", json!({"session": get::<String>(args, "session")?, "task_id": match get::<Option<String>>(args, "taskId")? { Some(id) => id, None => get::<String>(args, "task_id")? }})),
        "queue_action" => ctx.rpc("queue_action", json!({"session": get::<String>(args, "session")?, "action": get::<String>(args, "action")?, "message": get::<Option<String>>(args, "message")?, "prompt": get::<Option<String>>(args, "prompt")?, "before": get::<Option<String>>(args, "before")?})),
        "stop" => ctx.rpc("stop", json!({"session": get::<String>(args, "session")?})),
        "stop_all" => ctx.rpc("stop_all", json!({})),
        "respond" => {
            let mut payload = json!({"session": get::<String>(args, "session")?, "requestId": get::<String>(args, "request_id")?, "allow": get::<bool>(args, "allow")?, "answers": get::<Value>(args, "answers")?});
            if let Some(scope) = get::<Option<String>>(args, "scope")? { payload["scope"] = json!(scope); }
            ctx.rpc("respond", payload)
        }
        "set_permission_mode" => ctx.rpc("set_permission_mode", json!({"session": get::<String>(args, "session")?, "mode": get::<String>(args, "mode")?})),
        // Paths are HOST paths: the satellite converts local files into uploads before calling.
        "stage_attachments" => ctx.rpc("stage_attachments", json!({"paths": get::<Vec<String>>(args, "paths")?})),
        "thread_action" => ctx.rpc("thread_action", json!({"session": get::<String>(args, "session")?, "action": get::<String>(args, "action")?, "project": get::<Option<String>>(args, "project")?})),
        "mark_read" => ctx.rpc("mark_read", json!({"thread": get::<String>(args, "thread")?, "at": get::<u64>(args, "at")?})),
        "merge_read" => ctx.rpc("merge_read", json!({"cursors": get::<Value>(args, "cursors")?})),
        "dismiss_callbacks" => ctx.rpc("dismiss_callbacks", json!({"thread": get::<String>(args, "thread")?, "ids": get::<Vec<String>>(args, "ids")?})),
        "rename_session" => ctx.rpc("rename_session", json!({"session": get::<String>(args, "session")?, "title": get::<String>(args, "title")?})),
        "remove_worktree" => ctx.rpc("remove_worktree", json!({"session": get::<String>(args, "session")?})),
        "save_schedule" => {
            let schedule: Value = get(args, "schedule")?;
            // Old hosts ignore unknown JSON fields; never silently discard routine controls.
            if crate::companion_operations::schedule_needs_hello(&schedule) {
                let hello = ctx.rpc("hello", json!({}))?;
                crate::companion_operations::require_schedule_support(&schedule, &hello)?;
            }
            ctx.rpc("save_schedule", json!({"schedule": schedule}))
        }
        "schedule_action" => ctx.rpc("schedule_action", json!({"schedule": get::<String>(args, "schedule")?, "action": get::<String>(args, "action")?})),
        "boards_list" => ctx.rpc("boards_list", json!({"includeArchived": get::<Option<bool>>(args, "includeArchived")?})),
        "boards_get" => ctx.rpc("boards_get", json!({"id": get::<String>(args, "id")?, "version": get::<Option<u32>>(args, "version")?, "viewed": get::<Option<bool>>(args, "viewed")?})),
        "boards_refresh" => ctx.rpc("boards_refresh", json!({"id": get::<String>(args, "id")?})),
        "boards_action" => ctx.rpc("boards_action", json!({"id": get::<String>(args, "id")?, "action": get::<String>(args, "action")?, "version": get::<Option<u32>>(args, "version")?})),
        "boards_data" => ctx.rpc("boards_data", args.clone()),
        "boards_set_scope" => ctx.rpc("boards_set_scope", json!({"id": get::<String>(args, "id")?, "scope": args.get("scope").cloned().unwrap_or(Value::Null)})),
        // Deprecated pre-rename names (an older satellite build); the host answers them with the old reply keys.
        "pages_list" => ctx.rpc("pages_list", json!({"includeArchived": get::<Option<bool>>(args, "includeArchived")?})),
        "pages_get" => ctx.rpc("pages_get", json!({"id": get::<String>(args, "id")?, "version": get::<Option<u32>>(args, "version")?})),
        "pages_refresh" => ctx.rpc("pages_refresh", json!({"id": get::<String>(args, "id")?})),
        "pages_action" => ctx.rpc("pages_action", json!({"id": get::<String>(args, "id")?, "action": get::<String>(args, "action")?, "version": get::<Option<u32>>(args, "version")?})),
        "google_accounts" => ctx.rpc("google_accounts", json!({})),
        "google_disconnect" => ctx.rpc("google_disconnect", json!({"email": get::<String>(args, "email")?})),
        "google_triggers" => ctx.rpc("google_triggers", json!({})),
        "email_followups_status" => ctx.rpc("email_followups_status", json!({})),
        "google_trigger_save" => ctx.rpc("google_trigger_save", json!({"trigger": get::<Value>(args, "trigger")?})),
        "google_trigger_delete" => ctx.rpc("google_trigger_delete", json!({"id": get::<String>(args, "id")?})),
        "git_commit_message_start" => ctx.rpc("commit_message_start", json!({"project": get::<String>(args, "project")?, "stat": get::<String>(args, "stat")?, "diff": get::<String>(args, "diff")?})),
        "git_commit_message_state" => ctx.rpc("commit_message_state", json!({"project": get::<String>(args, "project")?})),

        // ---- free functions against the host's data root ----
        "load_project_order" => ser(crate::thread_list_settings::project_order(root)?),
        "save_project_order" => ser(crate::thread_list_settings::save_project_order(root, &get::<Vec<String>>(args, "order")?)?),
        "load_account_order" => ser(crate::thread_list_settings::load_account_order(root)?),
        "save_account_order" => {
            crate::thread_list_settings::save_account_order(root, &get::<Vec<String>>(args, "order")?)?;
            // Same as the desktop command: the next snapshot_since must be answered in full so it carries the new order.
            desktop::ACCOUNT_ORDER_DIRTY.store(true, std::sync::atomic::Ordering::SeqCst);
            Ok(Value::Null)
        }
        "save_thread_list" => {
            let settings: crate::thread_list_settings::ThreadListSettings = get(args, "settings")?;
            let fail = |step: &str, p: &std::path::Path, e: &dyn std::fmt::Display| -> String {
                eprintln!("ev=thread_list.save_failed step={step} path={} error={e}", p.display());
                format!("save_thread_list {step} {}: {e}", p.display())
            };
            let dir = root.join("companion");
            std::fs::create_dir_all(&dir).map_err(|e| fail("create_dir", &dir, &e))?;
            let temporary = dir.join("thread-list.json.tmp");
            let target = dir.join("thread-list.json");
            std::fs::write(&temporary, serde_json::to_vec(&settings).map_err(|e| e.to_string())?).map_err(|e| fail("write_tmp", &temporary, &e))?;
            std::fs::rename(&temporary, &target).map_err(|e| fail("rename", &target, &format!("{e} (from {})", temporary.display())))?;
            Ok(Value::Null)
        }
        "agent_config" => {
            let request: freddai_core::agent_config::Request = serde_json::from_value(get::<Value>(args, "request")?).map_err(|e| format!("agent config request: {e}"))?;
            freddai_core::agent_config::handle(root, request)
        }
        "skills" => {
            let request: freddai_core::skills::Request = serde_json::from_value(get::<Value>(args, "request")?).map_err(|e| format!("skills request: {e}"))?;
            desktop::skills_with_accounts(ctx.host()?, request)
        }
        "preview_attachment" => ser(freddai_core::attachments::preview(root, &get::<String>(args, "id")?)?),
        "google_capability" => Ok(crate::companion_operations::google_capability(&ctx.rpc("hello", json!({}))?)),
        "startup_status" => Ok(json!(desktop::startup_status())),
        "set_start_at_login" => {
            desktop::configure_start_at_login(ctx.host()?, get::<bool>(args, "enabled")?)?;
            Ok(Value::Null)
        }
        "restart_host_now" => ser(desktop::force_upgrade_host(ctx.host()?)?),
        "companion_devices" => crate::companion_pairing::status(root),
        "companion_device_action" => {
            let (action, id): (String, String) = (get(args, "action")?, get(args, "id")?);
            // Desktop also (re)starts the companion server on "begin"; this process already is that server.
            if action == "begin" { crate::companion_pairing::provision(root)?; }
            crate::companion_pairing::control(root, &action, &id)
        }
        "awake_status" => crate::awake::status(root),
        "awake_set_settings" => {
            crate::awake::save_settings(root, &crate::awake::AwakeSettings { while_working: get(args, "while_working")?, while_paired: get(args, "while_paired")? })?;
            crate::awake::status(root)
        }

        // ---- git (blocking, in this process) ----
        "git_history" => ser(crate::git_history::read(&get::<String>(args, "path")?)?),
        "git_status" => ser(crate::git_actions::status(&get::<String>(args, "path")?)?),
        "git_diff_file" => ser(crate::git_actions::diff_file(&get::<String>(args, "path")?, &get::<String>(args, "file")?, &get::<String>(args, "group")?)?),
        "git_stage" => {
            let path: String = get(args, "path")?;
            match get::<Option<Vec<String>>>(args, "files")? { Some(f) => crate::git_actions::stage(&path, &f)?, None => crate::git_actions::stage_all(&path)? }
            Ok(Value::Null)
        }
        "git_unstage" => {
            let path: String = get(args, "path")?;
            match get::<Option<Vec<String>>>(args, "files")? { Some(f) => crate::git_actions::unstage(&path, &f)?, None => crate::git_actions::unstage_all(&path)? }
            Ok(Value::Null)
        }
        "git_discard" => {
            crate::git_actions::discard(&get::<String>(args, "path")?, &get::<String>(args, "file")?, &get::<String>(args, "group")?, &get::<String>(args, "code")?)?;
            Ok(Value::Null)
        }
        "git_commit" => ser(crate::git_actions::commit(&get::<String>(args, "path")?, &get::<String>(args, "message")?, get::<Option<bool>>(args, "all")?.unwrap_or(false))?),
        "git_push" => ser(crate::git_actions::push(&get::<String>(args, "path")?)?),
        "git_pull" => ser(crate::git_actions::pull(&get::<String>(args, "path")?)?),
        "git_branches" => ser(crate::git_actions::branches(&get::<String>(args, "path")?)?),
        "git_switch_branch" => {
            crate::git_actions::switch_branch(&get::<String>(args, "path")?, &get::<String>(args, "name")?, get::<Option<bool>>(args, "create")?.unwrap_or(false))?;
            Ok(Value::Null)
        }
        "git_pr_status" => ser(crate::git_actions::pr_status(&get::<String>(args, "path")?)),
        "git_create_pr" => ser(crate::git_actions::create_pr(&get::<String>(args, "path")?, &get::<String>(args, "title")?, &get::<String>(args, "body")?)?),
        "git_ship_preview" => ser(crate::git_actions::ship_preview(&get::<String>(args, "path")?)?),

        // ---- terminal (headless PTY, polled) ----
        "terminal_open" => ser(terminals::open(&get::<String>(args, "cwd")?, get(args, "cols")?, get(args, "rows")?)?),
        "terminal_write" => { terminals::write(get(args, "id")?, &get::<String>(args, "data")?)?; Ok(Value::Null) }
        "terminal_resize" => { terminals::resize(get(args, "id")?, get(args, "cols")?, get(args, "rows")?)?; Ok(Value::Null) }
        "terminal_close" => { terminals::close(get(args, "id")?)?; Ok(Value::Null) }
        "terminal_poll" => terminals::poll(get(args, "id")?, get::<Option<u64>>(args, "after")?.unwrap_or(0)),

        _ => Err(format!("Unknown desktop command: {command}")),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::{
        fs,
        io::{BufRead, BufReader, Write},
        os::unix::net::UnixListener,
        sync::mpsc,
    };

    /// Fake host answering `replies` in order; returns (root, received requests, join handle).
    fn fake_host(
        tag: &str,
        replies: Vec<(&'static str, Value)>,
    ) -> (PathBuf, mpsc::Receiver<Value>, std::thread::JoinHandle<()>) {
        let root = std::env::temp_dir().join(format!(
            "fr-sat-{tag}-{}",
            &crate::companion_crypto::random()[..12]
        ));
        fs::create_dir_all(&root).unwrap();
        let socket = UnixListener::bind(root.join("host.sock")).unwrap();
        let (tx, rx) = mpsc::channel();
        let handle = std::thread::spawn(move || {
            for (method, reply) in replies {
                let (mut connection, _) = socket.accept().unwrap();
                let mut line = String::new();
                BufReader::new(connection.try_clone().unwrap())
                    .read_line(&mut line)
                    .unwrap();
                let request: Value = serde_json::from_str(&line).unwrap();
                assert_eq!(request["method"], method);
                tx.send(request).unwrap();
                writeln!(connection, "{}", json!({"result": reply})).unwrap();
            }
        });
        (root.clone(), rx, handle)
    }
    fn run_with(root: &Path, command: &str, args: Value) -> Result<Value, String> {
        let make = || {
            Ok(Host::new(
                root.to_path_buf(),
                PathBuf::from("/fake/freddai"),
            ))
        };
        dispatch_with(root, &make, command, &args)
    }

    #[test]
    fn respond_forwards_with_host_payload_names() {
        let (root, rx, host) = fake_host("respond", vec![("respond", json!({"ok": true}))]);
        let out = run_with(
            &root,
            "respond",
            json!({"session":"s","requestId":"r","allow":true,"answers":{}}),
        )
        .unwrap();
        assert_eq!(out, json!({"ok": true}));
        assert_eq!(
            rx.recv().unwrap()["params"],
            json!({"session":"s","requestId":"r","allow":true,"answers":{}})
        );
        host.join().unwrap();
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn snake_case_args_are_accepted_too() {
        let (root, rx, host) = fake_host("snake", vec![("respond", json!(null))]);
        run_with(
            &root,
            "respond",
            json!({"session":"s","request_id":"r","allow":false,"answers":{"q":"a"}}),
        )
        .unwrap();
        assert_eq!(rx.recv().unwrap()["params"]["requestId"], "r");
        host.join().unwrap();
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn webview_capability_is_false_for_a_host_that_does_not_advertise_model_sequences() {
        let (root, rx, host) = fake_host(
            "caps-old",
            vec![
                (
                    "snapshot_since",
                    json!({"desktopProjection": true, "build": "/fake/freddai"}),
                ),
                (
                    "hello",
                    json!({"build": "/fake/freddai", "schedule_delivery": true}),
                ),
            ],
        );
        desktop::ACCOUNT_ORDER_DIRTY.store(false, std::sync::atomic::Ordering::SeqCst);
        let out = run_with(
            &root,
            "snapshot_since",
            json!({"revision":1,"hostId":"h","openThreads":["t"]}),
        )
        .unwrap();
        assert_eq!(
            out["host_capabilities"],
            json!({"schedule_model_sequence":false,"task_routing":1})
        );
        assert_eq!(rx.recv().unwrap()["method"], "snapshot_since");
        host.join().unwrap();
        fs::remove_dir_all(root).unwrap();
    }
    /// One test owns the process-wide ACCOUNT_ORDER_DIRTY flag so parallel tests cannot interleave with it.
    #[test]
    fn snapshot_since_payload_and_account_order_forcing_a_full_snapshot() {
        let current = json!({"desktopProjection": true, "build": "/fake/freddai"});
        let (root, rx, host) = fake_host(
            "since",
            vec![
                ("snapshot_since", current.clone()),
                (
                    "hello",
                    json!({"build": "/fake/freddai", "schedule_model_sequence": true}),
                ),
                ("snapshot_since", current.clone()),
                ("snapshot_since", current.clone()),
                ("hello", json!({"build": "/fake/freddai"})),
            ],
        );
        desktop::ACCOUNT_ORDER_DIRTY.store(false, std::sync::atomic::Ordering::SeqCst);
        let first = run_with(
            &root,
            "snapshot_since",
            json!({"revision":3,"hostId":"h","openThreads":["t"]}),
        )
        .unwrap();
        assert_eq!(
            rx.recv().unwrap()["params"],
            json!({"revision":3,"hostId":"h","messageDeltas":false,"openThreads":["t"],"loadedThreads":null})
        );
        // The webview's capability flag comes from the running host's hello (also through the satellite path).
        assert_eq!(rx.recv().unwrap()["method"], "hello");
        assert_eq!(
            first["host_capabilities"],
            json!({"schedule_model_sequence":true,"task_routing":1})
        );
        run_with(&root, "snapshot_since", json!({"revision":4})).unwrap();
        let p = rx.recv().unwrap()["params"].clone();
        assert_eq!(p["messageDeltas"], true);
        assert!(p["openThreads"].is_null());
        // Saving the account order makes the next snapshot_since a full snapshot, like the desktop command.
        run_with(&root, "save_account_order", json!({"order":["b","a"]})).unwrap();
        assert_eq!(
            run_with(&root, "load_account_order", json!({})).unwrap(),
            json!(["b", "a"])
        );
        let full = run_with(
            &root,
            "snapshot_since",
            json!({"revision":5,"hostId":"h","openThreads":["t"]}),
        )
        .unwrap();
        assert_eq!(full["hostId"], "reorder");
        // The forced full reply stays scoped: revision 0 of `snapshot_since`, never the unscoped `snapshot`.
        let p = rx.recv().unwrap()["params"].clone();
        assert_eq!(
            (
                p["revision"].clone(),
                p["hostId"].clone(),
                p["openThreads"].clone()
            ),
            (json!(0), Value::Null, json!(["t"]))
        );
        host.join().unwrap();
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn commander_settings_set_keeps_explicit_nulls() {
        let (root, rx, host) = fake_host("cmd-set", vec![("commander_settings_set", json!(null))]);
        run_with(
            &root,
            "commander_settings_set",
            json!({"account":null,"model":"m","ignored":1}),
        )
        .unwrap();
        assert_eq!(
            rx.recv().unwrap()["params"],
            json!({"account":null,"model":"m"})
        );
        host.join().unwrap();
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn commander_project_is_forwarded_only_when_present() {
        let (root, rx, host) = fake_host(
            "cmd-project",
            vec![
                ("commander_state", json!(null)),
                ("commander_state", json!(null)),
                ("commander_note_write", json!(null)),
                ("manager_ensure", json!({})),
                ("commander_activity", json!([])),
                ("commander_activity", json!([])),
            ],
        );
        run_with(&root, "commander_state", json!({})).unwrap();
        assert_eq!(rx.recv().unwrap()["params"], json!({}));
        run_with(&root, "commander_state", json!({"project":"p1"})).unwrap();
        assert_eq!(rx.recv().unwrap()["params"], json!({"project":"p1"}));
        run_with(
            &root,
            "commander_note_write",
            json!({"name":"n","body":"b","project":"p1"}),
        )
        .unwrap();
        assert_eq!(
            rx.recv().unwrap()["params"],
            json!({"name":"n","body":"b","project":"p1"})
        );
        run_with(&root, "manager_ensure", json!({"project":"p1"})).unwrap();
        assert_eq!(rx.recv().unwrap()["params"], json!({"project":"p1"}));
        run_with(
            &root,
            "commander_activity",
            json!({"project":"p1","limit":5}),
        )
        .unwrap();
        assert_eq!(
            rx.recv().unwrap()["params"],
            json!({"project":"p1","limit":5})
        );
        run_with(&root, "commander_activity", json!({})).unwrap();
        assert_eq!(rx.recv().unwrap()["params"], json!({}));
        host.join().unwrap();
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn blocked_and_satellite_commands_error_without_touching_the_host() {
        // No host socket exists: any host call would fail with "host is unavailable", not these messages.
        let root = std::env::temp_dir().join("fr-sat-no-host");
        for command in [
            "google_config_get",
            "google_connect_start",
            "login",
            "cancel_login",
            "mcp_status",
            "mcp_login",
            "mcp_login_state",
            "mcp_login_cancel",
        ] {
            let e = run_with(&root, command, json!({})).unwrap_err();
            assert!(e.contains("original Mac"), "{command}: {e}");
        }
        for command in [
            "preview_open",
            "voice_status",
            "voice_local_speak",
            "voice_local_warm",
            "voice_local_remote_x",
            "show_and_tell_start",
            "satellite_mode",
            "platform",
            "check_for_updates",
            "open_thread_window",
        ] {
            let e = run_with(&root, command, json!({})).unwrap_err();
            assert_eq!(
                e,
                format!("{command} runs on the satellite Mac, not the host")
            );
        }
        assert_eq!(
            run_with(&root, "vscode_available", json!(null)).unwrap(),
            json!(false)
        );
    }

    #[test]
    fn host_answers_voice_local_remote_from_satellites_and_refuses_other_voice_commands() {
        // Disabled local voice: the host handler answers with a coded error, not the satellite-only refusal.
        let root = std::env::temp_dir().join(format!(
            "fr-sat-voice-{}",
            &crate::companion_crypto::random()[..12]
        ));
        fs::create_dir_all(&root).unwrap();
        let e = run_with(
            &root,
            "voice_local_remote",
            json!({"operation": "synthesize", "input": {"text": "Hi."}}),
        )
        .unwrap_err();
        assert!(e.starts_with("local_voice:disabled: "), "{e}");
        assert_eq!(
            run_with(
                &root,
                "voice_local_remote",
                json!({"operation": "status", "input": {}})
            )
            .unwrap()["reason"],
            "disabled"
        );
        let e = run_with(
            &root,
            "voice_local_remote",
            json!({"operation": "bogus", "input": null}),
        )
        .unwrap_err();
        assert!(
            e.starts_with("local_voice:bad_request: ") && e.contains("`operation`"),
            "{e}"
        );
        assert!(run_with(&root, "voice_local_remote", json!({"input": {}}))
            .unwrap_err()
            .contains("`operation`"));
        // Working path through the same handler (fake helper).
        let ok_root = crate::voice::local_tts::tests::install_fake_headless("sat-host-voice", "ok");
        let out = run_with(
            &ok_root,
            "voice_local_remote",
            json!({"operation": "synthesize", "input": {"text": "Hi."}}),
        )
        .unwrap();
        assert_eq!(out["mime"], "audio/wav");
        assert!(out["audio"].as_str().is_some_and(|a| !a.is_empty()));
        run_with(
            &ok_root,
            "voice_local_remote",
            json!({"operation": "release", "input": {}}),
        )
        .unwrap();
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn host_serves_every_voice_dictionary_command_from_its_own_root() {
        let root = std::env::temp_dir().join(format!(
            "fr-sat-dict-{}",
            &crate::companion_crypto::random()[..12]
        ));
        fs::create_dir_all(root.join("voice")).unwrap();
        let rule = run_with(
            &root,
            "voice_dictionary_add",
            json!({"input": {"heard": "zorp wave", "replacement": "Zorpwave"}}),
        )
        .unwrap();
        let id = rule["id"].as_str().unwrap().to_string();
        let listed = run_with(&root, "voice_dictionary_list", json!({})).unwrap();
        assert!(listed["rules"]
            .as_array()
            .unwrap()
            .iter()
            .any(|r| r["id"] == id.as_str()));
        let preview = run_with(
            &root,
            "voice_dictionary_preview",
            json!({"text": "Open zorp wave."}),
        )
        .unwrap();
        assert_eq!(preview["text"], "Open Zorpwave.");
        let updated = run_with(
            &root,
            "voice_dictionary_update",
            json!({"id": id, "patch": {"enabled": false}}),
        )
        .unwrap();
        assert_eq!(updated["enabled"], false);
        run_with(&root, "voice_dictionary_remove", json!({"id": id})).unwrap();
        let listed = run_with(&root, "voice_dictionary_list", json!({})).unwrap();
        assert!(!listed["rules"]
            .as_array()
            .unwrap()
            .iter()
            .any(|r| r["id"] == id.as_str()));
        assert!(run_with(&root, "voice_dictionary_bogus", json!({}))
            .unwrap_err()
            .starts_with("Unknown desktop command"));
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn scout_commands_are_served_and_forwarded_with_host_payloads() {
        let (root, rx, host) = fake_host(
            "scout",
            vec![
                ("scout_auto_state", json!({"buckets": []})),
                ("scout_feed_list", json!({"entries": []})),
                ("scout_feed_mark_read", json!({})),
                ("scout_auto_pause", json!(null)),
                ("google_history_signals", json!({})),
                ("openrouter_status", json!({})),
            ],
        );
        assert_eq!(
            run_with(&root, "scout_auto_state", json!({})).unwrap(),
            json!({"buckets": []})
        );
        rx.recv().unwrap();
        run_with(&root, "scout_feed_list", json!({"params": {"limit": 5}})).unwrap();
        assert_eq!(rx.recv().unwrap()["params"], json!({"limit": 5}));
        assert!(!is_read_only("scout_feed_mark_read"));
        run_with(
            &root,
            "scout_feed_mark_read",
            json!({"params": {"ids": ["p1"]}}),
        )
        .unwrap();
        assert_eq!(rx.recv().unwrap()["params"], json!({"ids": ["p1"]}));
        run_with(
            &root,
            "scout_auto_pause",
            json!({"bucketId": "b", "paused": true}),
        )
        .unwrap();
        assert_eq!(
            rx.recv().unwrap()["params"],
            json!({"bucket_id": "b", "paused": true})
        );
        run_with(
            &root,
            "scout_history_signals",
            json!({"sources": [{"sourceId": "s"}], "windowDays": 30}),
        )
        .unwrap();
        let req = rx.recv().unwrap();
        assert_eq!(
            (req["method"].clone(), req["params"].clone()),
            (
                json!("google_history_signals"),
                json!({"sources": [{"sourceId": "s"}], "windowDays": 30})
            )
        );
        run_with(&root, "openrouter_status", json!({})).unwrap();
        rx.recv().unwrap();
        assert!(run_with(&root, "scout_feed_list", json!({}))
            .unwrap_err()
            .contains("`params`"));
        host.join().unwrap();
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn scout_files_and_skills_use_the_host_root() {
        let root = std::env::temp_dir().join(format!(
            "fr-sat-scout-{}",
            &crate::companion_crypto::random()[..12]
        ));
        fs::create_dir_all(&root).unwrap();
        run_with(
            &root,
            "scout_file_write",
            json!({"name": "scout-sources.json", "content": "[]"}),
        )
        .unwrap();
        assert!(root.join("scout-v6/scout-sources.json").is_file());
        let read: Value = serde_json::from_str(
            run_with(&root, "scout_sources_read", json!({}))
                .unwrap()
                .as_str()
                .unwrap(),
        )
        .unwrap();
        assert_eq!(read["content"], "[]");
        run_with(
            &root,
            "scout_skill_write_text",
            json!({"bucketId": "b1", "path": "s/SKILL.md", "content": "# hi"}),
        )
        .unwrap();
        assert_eq!(
            run_with(
                &root,
                "scout_skill_read_text",
                json!({"bucketId": "b1", "path": "s/SKILL.md"})
            )
            .unwrap(),
            json!("# hi")
        );
        run_with(
            &root,
            "scout_skill_upload",
            json!({"bucketId": "b1", "path": "s/a.bin", "dataBase64": "eA==", "sourcePath": null}),
        )
        .unwrap();
        assert!(root.join("scout-v6/scout-skills/b1/s/a.bin").is_file());
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn scout_host_only_flows_fail_loudly_without_touching_the_host() {
        let root = std::env::temp_dir().join("fr-sat-no-host");
        for command in ["scout_skill_upload", "scout_skill_replace"] {
            let e = run_with(&root, command, json!({"bucketId": "b", "path": "s/a.pdf", "dataBase64": null, "sourcePath": "/Users/me/a.pdf"})).unwrap_err();
            assert_eq!(e, SKILL_SOURCE_PATH_ERROR, "{command}");
        }
        let e = run_with(
            &root,
            "launch",
            json!({"project": null, "prompt": "p", "scout": true}),
        )
        .unwrap_err();
        assert_eq!(e, SCOUT_THREAD_ERROR);
        assert!(
            !is_read_only("scout_sync_now")
                && !is_read_only("scout_mail_send")
                && !is_read_only("scout_file_write")
        );
        for c in [
            "scout_auto_state",
            "scout_feed_list",
            "scout_notify_pending",
            "scout_inbox_read",
            "scout_file_read",
            "scout_skill_list",
        ] {
            assert!(is_read_only(c), "{c}");
        }
    }

    #[test]
    fn every_scout_command_the_desktop_registers_has_a_host_arm() {
        let desktop = include_str!("desktop.rs");
        let root = std::env::temp_dir().join("fr-sat-no-host");
        let mut checked = 0;
        for name in desktop
            .split(|c: char| !(c.is_ascii_alphanumeric() || c == '_'))
            .filter(|w| {
                w.starts_with("scout_")
                    || w.starts_with("openrouter_")
                    || w.starts_with("connectors_")
            })
        {
            if ["scout_files", "scout_skills"].contains(&name) || name.contains("test") {
                continue;
            }
            // Only names registered as commands are in the `generate_handler!` list as a bare word followed by a comma.
            if !desktop.contains(&format!("            {name},"))
                && !desktop.contains(&format!(" {name},"))
            {
                continue;
            }
            let e = run_with(&root, name, json!({})).err().unwrap_or_default();
            assert!(
                !e.starts_with("Unknown desktop command"),
                "{name} has no satellite host arm"
            );
            checked += 1;
        }
        assert!(
            checked >= 50,
            "only {checked} scout/openrouter/connectors commands found in desktop.rs"
        );
    }

    #[test]
    fn unknown_command_errors() {
        let root = std::env::temp_dir().join("fr-sat-no-host");
        assert_eq!(
            run_with(&root, "format_disk", json!({})).unwrap_err(),
            "Unknown desktop command: format_disk"
        );
    }

    #[test]
    fn missing_required_argument_is_named() {
        let root = std::env::temp_dir().join("fr-sat-no-host");
        assert!(run_with(&root, "stop", json!({}))
            .unwrap_err()
            .contains("`session`"));
    }

    #[test]
    fn read_only_classification() {
        for c in [
            "snapshot_since",
            "terminal_poll",
            "git_status",
            "load_account_order",
            "commander_memory",
            "commander_procedures",
            "commander_activity",
            "vault_list",
            "vault_operations",
            "vault_handoffs",
        ] {
            assert!(is_read_only(c), "{c}");
        }
        for c in [
            "manager_ensure",
            "vault_handoff_resolve",
            "vault_save",
            "vault_delete",
            "vault_fill_next",
            "vault_fill_report",
        ] {
            assert!(!is_read_only(c), "{c}");
        }
        for c in [
            "respond",
            "launch",
            "terminal_write",
            "git_push",
            "save_account_order",
            "unknown",
        ] {
            assert!(!is_read_only(c), "{c}");
        }
    }
}
