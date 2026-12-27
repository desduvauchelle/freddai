//! Local host: Unix sockets on macOS/Linux, owner-restricted named pipes on Windows.
#[cfg(windows)]
#[path = "windows_host.rs"]
mod windows_host;
use crate::runtime::Runtime;
use serde_json::{json, Value};
#[cfg(unix)]
use std::io::Write;
#[cfg(unix)]
use std::os::unix::{
    fs::PermissionsExt,
    net::{UnixListener, UnixStream},
};
use std::{
    fs,
    io::{BufRead, BufReader, Read},
    path::{Path, PathBuf},
    time::Duration,
};
pub const VERSION: &str = "2";
/// Longest a `wait_change` long poll parks; the client read timeout (40 s) must stay above it.
const WAIT_CHANGE_MAX_MS: u64 = 25_000;
/// Set by `upgrade_idle` / `upgrade_force`: the serve loop exits the process only after the reply is flushed.
static IN_FLIGHT: std::sync::atomic::AtomicUsize = std::sync::atomic::AtomicUsize::new(0);
static EXIT_AFTER_REPLY: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);
/// Upper bound for one newline-delimited host message (snapshot replies carry every transcript).
pub const MAX_HOST_MESSAGE_BYTES: u64 = 512 * 1024 * 1024;
/// Read one newline-terminated message, failing loudly if it was truncated by `cap` or is not valid JSON.
fn read_json_line(reader: impl Read, cap: u64, method: &str) -> Result<Value, String> {
    let mut line = String::new();
    BufReader::new(reader)
        .take(cap)
        .read_line(&mut line)
        .map_err(|e| e.to_string())?;
    let n = line.len();
    let invalid = |reason: String| {
        eprintln!(
            "{}",
            json!({"event":"host_call.invalid_reply","method":method,"bytes":n,"cap":cap,"reason":reason})
        );
        reason
    };
    if !line.ends_with('\n') && n as u64 >= cap {
        return Err(invalid(format!(
            "Host reply for `{method}` exceeded {cap} bytes and was truncated"
        )));
    }
    serde_json::from_str(&line).map_err(|e| {
        invalid(format!(
            "Invalid host response for `{method}` ({n} bytes): {e}"
        ))
    })
}
/// Launch options from a client's RPC params. Host-set call-focus receipt fields are never taken from a client.
fn client_options(mut options: Value) -> Result<crate::runtime::LaunchOptions, String> {
    crate::call_focus::CallFocus::scrub_client_options(&mut options);
    serde_json::from_value(options).map_err(|e| e.to_string())
}
#[cfg(unix)]
pub fn call(root: &Path, method: &str, params: Value) -> Result<Value, String> {
    // Snapshots are read-only, so one retry across a host swap is safe. Other methods may have side effects.
    let attempts = if matches!(method, "snapshot" | "snapshot_since") {
        2
    } else {
        1
    };
    for attempt in 1..=attempts {
        match call_once(root, method, &params) {
            Err(e) if e == crate::desktop_snapshot::EMPTY_REPLY => {
                eprintln!(
                    "{}",
                    json!({"event":"host_call.empty_reply","method":method,"attempt":attempt,"retrying":attempt < attempts})
                );
                if attempt < attempts {
                    std::thread::sleep(Duration::from_millis(400));
                    continue;
                }
                return Err(format!("Freddai host closed the connection without replying to `{method}` (restarting?). Try again in a moment."));
            }
            other => return other,
        }
    }
    unreachable!()
}
#[cfg(unix)]
fn call_once(root: &Path, method: &str, params: &Value) -> Result<Value, String> {
    let voice = params["prompt"].as_str().is_some_and(|p| p.contains("<voice-call>"));
    let connecting = std::time::Instant::now();
    let mut socket = UnixStream::connect(root.join("host.sock"))
        .map_err(|_| "Freddai host is unavailable. Reopen the app to recover.".to_string())?;
    socket
        .set_read_timeout(Some(Duration::from_secs(40)))
        .map_err(|e| e.to_string())?;
    socket
        .set_write_timeout(Some(Duration::from_secs(40)))
        .map_err(|e| e.to_string())?;
    let connected = std::time::Instant::now();
    let request = json!({"version":VERSION,"method":method,"params":params});
    if voice {
        let wire = format!("{request}\n");
        let encoded = std::time::Instant::now();
        socket.write_all(wire.as_bytes()).map_err(|e| e.to_string())?;
        crate::timing::log("client", format_args!(
            "ev=call_wire.ipc bytes={} connect_setup_us={} encode_us={} write_us={}",
            wire.len(), connected.duration_since(connecting).as_micros(),
            encoded.duration_since(connected).as_micros(), encoded.elapsed().as_micros()
        ));
    } else {
        writeln!(socket, "{request}").map_err(|e| e.to_string())?;
    }
    let scope: Option<Vec<String>> = if matches!(method, "snapshot" | "snapshot_since") {
        params
            .get("openThreads")
            .filter(|v| v.is_array())
            .map(|v| serde_json::from_value(v.clone()))
            .transpose()
            .map_err(|e| format!("Invalid desktop scope: {e}"))?
    } else {
        None
    };
    let mut reply = if let Some(open) = scope {
        crate::desktop_snapshot::read_reply(socket.take(MAX_HOST_MESSAGE_BYTES), &open).map_err(
            |e| {
                if e == crate::desktop_snapshot::EMPTY_REPLY {
                    e
                } else {
                    format!("Invalid or truncated desktop snapshot: {e}")
                }
            },
        )?
    } else {
        read_json_line(socket, MAX_HOST_MESSAGE_BYTES, method)?
    };
    if let Some(error) = reply["error"].as_str() {
        return Err(error.into());
    }
    let mut result = reply["result"].take();
    if matches!(method, "snapshot" | "snapshot_since" | "companion_snapshot") {
        filter_retired_connections(&mut result);
    }
    Ok(result)
}

// Keep historical accounts on disk, but don't offer them in either picker,
// even while an older host is still finishing active turns.
#[cfg(unix)]
fn filter_retired_connections(snapshot: &mut Value) {
    if let Some(accounts) = snapshot.get_mut("accounts").and_then(Value::as_array_mut) {
        accounts.retain(|a| a["provider"] != crate::runtime::RETIRED_PROFILE);
    }
}
/// The project of a `launch` call. Scout's own runs start in the hidden Scout workspace (an empty project, or that
/// project's id on a NEW thread) and only when the caller sets `scout: true`; only the desktop window's `launch`
/// command does. Phone companions, satellites and agents never do, so they cannot start a thread that carries the Scout mail tools.
pub(crate) fn launch_project(p: &Value) -> Result<String, String> {
    let project = p["project"].as_str().ok_or("Missing project")?.to_owned();
    let scout = p["scout"].as_bool() == Some(true);
    let hidden = project.trim().is_empty() || project == crate::runtime::SCOUT_WORKSPACE_ID;
    let is_new = p["existing"].as_str().is_none_or(|e| e.trim().is_empty());
    if hidden && is_new && !scout {
        return Err("Missing project: choose a project to start a thread (the Scout workspace is only used by Scout itself).".into());
    }
    Ok(project)
}
pub fn dispatch(rt: &Runtime, method: &str, p: Value) -> Result<Value, String> {
    fn text(p: &Value, key: &str) -> Result<String, String> {
        p[key]
            .as_str()
            .map(String::from)
            .ok_or_else(|| format!("Missing {key}"))
    }
    fn optional(p: &Value, key: &str) -> Option<String> {
        p[key].as_str().map(String::from)
    }
    Ok(match method {
        #[cfg(target_os = "macos")]
        "call_window_stage" => json!(crate::call_window::stage(&p)?),
        #[cfg(target_os = "macos")]
        "call_window_clear" => {
            crate::call_window::clear(&text(&p, "grant")?);
            Value::Null
        }
        "hello" => {
            json!({"version":VERSION,"chief_direct":true,"approval_failure_notices":true,"schedule_end_dates":true,"schedule_run_limits":true,"schedule_delivery":true,"schedule_model_sequence":true,"schedule_permission_mode":true,"mcp_bridge":1,"google_accounts":1,"gmail_cards":1,"model_configuration":1,"thread_todo_card":1,"task_routing":2,"call_model_override":true,"scout_phone":1,"boards":true,"pages":true,"quotes":true,"retry_failed":true,"wait_change":1,"private_threads":1,"build":std::env::current_exe().ok().map(|p|p.to_string_lossy().into_owned())})
        }
        // Long poll behind the desktop's change push: returns as soon as the runtime revision moves past `revision`
        // (or at once for another host id), else after `timeoutMs` (clamped) with `changed:false`.
        #[cfg(target_os = "macos")]
        "whatsapp_control" => crate::whatsapp::control(&p)?,
        "whatsapp_read" => crate::whatsapp_groups::host_read(&rt.root_dir(), &p)?,
        "wait_change" => {
            let timeout = Duration::from_millis(
                p["timeoutMs"]
                    .as_u64()
                    .unwrap_or(WAIT_CHANGE_MAX_MS)
                    .min(WAIT_CHANGE_MAX_MS),
            );
            let revision = p["revision"].as_u64().unwrap_or(0);
            let host_id = p["hostId"].as_str();
            let deadline = std::time::Instant::now() + timeout;
            // Waits in slices so a pending host swap (`EXIT_AFTER_REPLY`) is never held up by a parked poll.
            let (current, changed) = loop {
                let left = deadline.saturating_duration_since(std::time::Instant::now());
                let (current, changed) =
                    rt.wait_for_change(host_id, revision, left.min(Duration::from_millis(250)));
                if changed
                    || left <= Duration::from_millis(250)
                    || EXIT_AFTER_REPLY.load(std::sync::atomic::Ordering::SeqCst)
                {
                    break (current, changed);
                }
            };
            json!({"hostId":rt.boot_id(),"revision":current,"changed":changed})
        }
        "upgrade_idle" => {
            rt.prepare_upgrade()?;
            EXIT_AFTER_REPLY.store(true, std::sync::atomic::Ordering::SeqCst);
            Value::Null
        }
        "upgrade_force" => {
            let interrupted = rt.force_upgrade()?;
            eprintln!(
                "{}",
                json!({"event":"host_upgrade.forced","interrupted":interrupted})
            );
            EXIT_AFTER_REPLY.store(true, std::sync::atomic::Ordering::SeqCst);
            json!({"interrupted":interrupted})
        }
        "mcp_tool" => crate::mcp::dispatch(
            rt,
            &text(&p, "name")?,
            p.get("arguments").cloned().unwrap_or(json!({})),
            &crate::mcp::Context {
                project: p["context"]["project"].as_str().map(str::to_owned),
                thread: p["context"]["thread"].as_str().map(str::to_owned),
            },
        )?,
        "mcp_is_commander" => json!(crate::mcp::is_commander_context(
            rt,
            &crate::mcp::Context {
                project: p["context"]["project"].as_str().map(str::to_owned),
                thread: p["context"]["thread"].as_str().map(str::to_owned),
            }
        )),
        "mcp_chief_kind" => json!(crate::mcp::chief_kind_of_context(
            rt,
            &crate::mcp::Context {
                project: p["context"]["project"].as_str().map(str::to_owned),
                thread: p["context"]["thread"].as_str().map(str::to_owned),
            }
        )),
        "mcp_is_scout" => json!(rt.is_scout_thread(p["context"]["thread"].as_str())),
        "mcp_is_scout_guarded" => {
            json!(rt.is_scout_guarded_thread(p["context"]["thread"].as_str()))
        }
        m if crate::scout_auto::is_host_command(m) => crate::scout_auto::host_call(rt, m, &p)?,
        m if crate::scout_import::is_host_command(m) => crate::scout_import::host_call(rt, m, &p)?,
        m if crate::scout_mail_host::is_host_command(m) => {
            crate::scout_mail_host::host_call(rt, m, &p)?
        }
        m if crate::apple_mail::is_host_command(m) => {
            crate::apple_mail::host_call(&rt.root_dir(), m, &p)?
        }
        m if crate::connectors::is_host_command(m) => {
            crate::connectors::host_call(&rt.root_dir(), m, &p)?
        }
        m if crate::openrouter::is_host_command(m) => crate::openrouter::host_call(rt, m, &p)?,
        m if crate::vault::is_host_command(m) => crate::vault::host_call(&rt.root_dir(), m, &p)?,
        m if crate::crm::is_host_command(m) => crate::crm::host_call(&rt.root_dir(), m, &p)?,
        m if crate::boards::is_host_command(m) => crate::boards::host_call(rt, m, &p)?,
        m if crate::browser_bridge::is_host_command(m) => {
            crate::browser_bridge::host_call(&rt.root_dir(), m, &p)?
        }
        m if crate::commander::is_host_command(m) => crate::commander::host_call(rt, m, &p)?,
        m if crate::google::triggers::is_host_command(m) => {
            crate::google::triggers::host_call(rt, m, &p)?
        }
        m if crate::google::is_host_command(m) => crate::google::host_call(&rt.root_dir(), m, &p)?,
        "snapshot" => {
            let (db, wait, held) = rt.snapshot_timed();
            let t = std::time::Instant::now();
            let value = json!(db);
            crate::timing::log(
                "host",
                format_args!(
                    "ev=snapshot_served lock_wait_ms={wait:.2} clone_ms={held:.2} to_value_ms={:.2} sessions={}",
                    crate::timing::ms(t),
                    db.sessions.len()
                ),
            );
            let mut value = value;
            crate::vault::attach_snapshot(&rt.root_dir(), &mut value);
            value
        }
        "snapshot_since" => {
            let revision = p["revision"].as_u64().unwrap_or(0);
            let open: Option<Vec<String>> = p
                .get("openThreads")
                .filter(|v| !v.is_null())
                .map(|v| serde_json::from_value(v.clone()))
                .transpose()
                .map_err(|e| format!("Invalid thread scope: {e}"))?;
            // Open threads whose full message list the client already holds; any other open thread is sent whole.
            let have: Option<Vec<String>> = p
                .get("loadedThreads")
                .filter(|v| !v.is_null())
                .map(|v| serde_json::from_value(v.clone()))
                .transpose()
                .map_err(|e| format!("Invalid loadedThreads: {e}"))?;
            let (mut value, wait, held, sent, total) = match open {
                Some(ids) => {
                    rt.snapshot_for_desktop(revision, p["hostId"].as_str(), &ids, have.as_deref())
                }
                None => rt.snapshot_since_with_messages(
                    revision,
                    p["hostId"].as_str(),
                    p["messageDeltas"].as_bool().unwrap_or(false),
                ),
            };
            crate::vault::attach_snapshot(&rt.root_dir(), &mut value);
            value["build"] = json!(std::env::current_exe()
                .ok()
                .map(|p| p.to_string_lossy().into_owned()));
            crate::timing::log(
                "host",
                format_args!(
                    "ev=snapshot_since_served client_revision={revision} revision={} unchanged={} lock_wait_ms={wait:.2} clone_ms={held:.2} sessions_sent={sent} sessions_total={total} full_reason={}",
                    value["revision"],
                    value["unchanged"].as_bool().unwrap_or(false),
                    value["fullReason"].as_str().unwrap_or("none")
                ),
            );
            value
        }
        "companion_snapshot" => {
            let mut value = rt.companion_snapshot(p["thread"].as_str())?;
            #[cfg(target_os = "macos")]
            if let Ok(status) = crate::whatsapp::control(&json!({"action":"status"})) {
                value["whatsapp"] = json!({"state":status["state"],"number":status["number"],"error":status["error"]});
            }
            crate::vault::attach_snapshot(&rt.root_dir(), &mut value);
            value
        }
        "thread_history" => {
            let thread = text(&p, "thread")?;
            // The companion server names the calling device: a private thread answers only the device that owns it.
            if let Some(viewer) = p["viewer"].as_str() {
                rt.assert_private_viewer(&thread, viewer)?;
            }
            rt.thread_history(&thread, p["before"].as_str())?
        }
        // One message of a thread by id (whole text, voice-call block stripped): `{found, id, role, author, text, at}`.
        "thread_message" => rt.thread_message(&text(&p, "thread")?, &text(&p, "id")?)?,
        // Live view of one thread for a phone call. `waitMs` parks the request here until `cursor` moves (long poll).
        "thread_reply_state" => {
            let thread = text(&p, "thread")?;
            crate::thread_reply::wait(
                &thread,
                p["cursor"].as_str(),
                p["waitMs"].as_u64().unwrap_or(0),
                Duration::from_millis(crate::thread_reply::SLICE_MS),
                || rt.thread_reply_snapshot(&thread),
                |revision, delay| {
                    rt.wait_for_change(Some(rt.boot_id()), revision, delay);
                },
                || EXIT_AFTER_REPLY.load(std::sync::atomic::Ordering::SeqCst),
            )?
        }
        // Narrow session lookup for a phone reply (replaces a full snapshot_since). Unknown/archived/deleted/hidden: "Thread unavailable".
        "reply_target" => rt
            .reply_target(&text(&p, "thread")?, p["requestId"].as_str())
            .ok_or("Thread unavailable")?,
        "generated_file" => rt.generated_file(
            &text(&p, "thread")?,
            &text(&p, "href")?,
            p["offset"].as_u64().unwrap_or(0),
            p["length"].as_u64(),
        )?,
        "markdown_file_read" => rt.markdown_file_read(
            &text(&p, "thread")?,
            &text(&p, "href")?,
            p["known"].as_u64(),
        )?,
        "markdown_file_write" => rt.markdown_file_write(
            &text(&p, "thread")?,
            &text(&p, "href")?,
            p["text"].as_str().ok_or("text required")?,
            p["expected"].as_u64(),
        )?,
        "tool_text" => rt.tool_text(
            &text(&p, "thread")?,
            &text(&p, "message")?,
            p["offset"].as_u64().unwrap_or(0) as usize,
            p["hash"].as_str(),
        )?,
        "detect_agents" => json!(crate::runtime::detect_agents()),
        "detect_existing_sign_ins" => json!(crate::runtime::detect_existing_sign_ins()),
        "connect_existing" => json!(rt.connect_existing_named(
            &text(&p, "provider")?,
            p["name"].as_str(),
            p["color"].as_str()
        )?),
        "rename_account" => {
            rt.rename_account(&text(&p, "account")?, &text(&p, "name")?)?;
            Value::Null
        }
        "recolor_account" => {
            rt.recolor_account(&text(&p, "account")?, &text(&p, "color")?)?;
            Value::Null
        }
        "set_account_enabled" => {
            rt.set_account_enabled(text(&p, "account")?, p["enabled"].as_bool().ok_or("enabled must be a boolean")?)?;
            Value::Null
        }
        "remove_account" => {
            rt.remove_account(&text(&p, "account")?)?;
            Value::Null
        }
        "add_account" => {
            json!(rt.account(text(&p, "name")?, text(&p, "provider")?, text(&p, "color")?)?)
        }
        "import_project" => json!(rt.import_project(&text(&p, "path")?, text(&p, "color")?)?),
        "import_candidates" => json!(rt.import_candidates()?),
        "import_sessions" => json!(rt.import_sessions(
            serde_json::from_value(p["sessions"].clone())
                .map_err(|e| format!("Invalid import request: {e}"))?
        )?),
        "set_project_hidden" => {
            let hidden = p["hidden"].as_bool().ok_or("Invalid visibility")?;
            rt.update_project(&text(&p, "project")?, |project| {
                if !project.is_chief() {
                    project.dashboard_hidden = hidden;
                }
            })?;
            Value::Null
        }
        "set_project_pinned" => {
            let pinned = p["pinned"].as_bool().ok_or("Invalid pin state")?;
            rt.update_project(&text(&p, "project")?, |project| {
                if !project.is_chief() {
                    project.dashboard_pinned = pinned;
                }
            })?;
            Value::Null
        }
        // Projects with a dev server, for the project-server commands and preview links (cheap: no snapshot clone).
        "project_dev_servers" => json!(crate::project_server::entries_of(rt)),
        "update_project_organization" => {
            let name = text(&p, "name")?.trim().to_owned();
            let color = text(&p, "color")?;
            if name.is_empty()
                || name.len() > 200
                || color.len() != 7
                || !color.starts_with('#')
                || !color[1..].bytes().all(|b| b.is_ascii_hexdigit())
            {
                return Err("Invalid project name or color".into());
            }
            rt.update_project(&text(&p, "project")?, |project| {
                project.name = name;
                project.color = color;
            })?;
            Value::Null
        }
        "update_project_email_accounts" => {
            let accounts: Vec<String> = serde_json::from_value(p["email_accounts"].clone())
                .map_err(|_| "email_accounts must be an array of addresses")?;
            json!(rt.update_project_email_accounts(&text(&p, "project")?, &accounts)?)
        }
        "save_project" => json!(rt.project_from_json(&p["project"])?),
        "save_preferences" => {
            if p["patch"].is_object() {
                rt.preferences_patch(p["patch"].clone())?;
            } else {
                rt.preferences(
                    serde_json::from_value(p["preferences"].clone()).map_err(|e| e.to_string())?,
                )?;
            }
            Value::Null
        }
        "consume_reset" => json!(rt.consume_reset(
            &text(&p, "account")?,
            &text(&p, "creditId")?,
            &text(&p, "idempotencyKey")?
        )?),
        "account_models" => rt.account_models(&text(&p, "account")?)?,
        "account_usage" => rt.account_usage_shown(&text(&p, "account")?)?,
        "recommended_agent" => json!(rt.recommended_agent(&text(&p, "project")?)),
        "login" => {
            rt.login(&text(&p, "account")?)?;
            Value::Null
        }
        "login_state" => json!(rt.login_state(&text(&p, "account")?)),
        "cancel_login" => {
            rt.cancel_login(&text(&p, "account")?);
            Value::Null
        }
        "mcp_status" => json!(rt.mcp_status(
            &text(&p, "account")?,
            &text(&p, "name")?,
            p["project"].as_str()
        )?),
        "mcp_login" => {
            rt.mcp_login(&text(&p, "account")?, &text(&p, "name")?, p["project"].as_str())?;
            Value::Null
        }
        "mcp_login_state" => json!(rt.mcp_login_state(&text(&p, "account")?, &text(&p, "name")?)),
        "mcp_login_cancel" => {
            rt.mcp_login_cancel(&text(&p, "account")?, &text(&p, "name")?);
            Value::Null
        }
        "auth_check" => {
            let state = serde_json::to_value(rt.auth_check(&text(&p, "account")?)?)
                .map_err(|e| e.to_string())?;
            let mut state = state;
            state["expired_accounts"] = json!(crate::runtime::auth_expired_accounts());
            state
        }
        "auth_status" => json!(rt.auth_status(&text(&p, "account")?)?),
        "launch" => json!(rt.launch_with(
            match launch_project(&p)? {
                project if project.trim().is_empty() => rt.ensure_scout_workspace()?,
                project => project,
            },
            optional(&p, "account"),
            text(&p, "prompt")?,
            optional(&p, "existing"),
            client_options(p.get("options").filter(|x| !x.is_null()).cloned().unwrap_or(json!({})))?
        )?),
        "hidden_launch" => json!(rt.launch_hidden(
            text(&p, "project")?,
            optional(&p, "account"),
            text(&p, "prompt")?,
            client_options(p.get("options").filter(|x| !x.is_null()).cloned().unwrap_or(json!({})))?
        )?),
        "hidden_result" => rt.hidden_result(&text(&p, "session")?)?,
        "hidden_purge" => json!(rt.purge_hidden(p["session"].as_str())?),
        // Closes private threads for good. `session`: that thread; otherwise a sweep (see `Runtime::purge_private`).
        "private_purge" => json!(rt.purge_private(
            p["session"].as_str(),
            p["devices"].as_str().unwrap_or("keep")
        )?),
        "list_slash_commands" => {
            let (account, dir) = rt.composer_context(
                optional(&p, "session").as_deref(),
                optional(&p, "project").as_deref(),
                optional(&p, "account").as_deref(),
            )?;
            let account = account.ok_or("Choose an agent account to list its slash commands")?;
            let home =
                crate::commands::default_home(&account.provider, account.config_home.as_deref());
            let root = rt.root_dir();
            json!(crate::commands::discover_with_root(
                &account.provider,
                home.as_deref(),
                dir.as_deref(),
                optional(&p, "session").as_deref(),
                Some(&root)
            ))
        }
        "list_project_files" => {
            let (_, dir) = rt.composer_context(
                optional(&p, "session").as_deref(),
                optional(&p, "project").as_deref(),
                None,
            )?;
            json!(crate::commands::list_files(
                &dir.ok_or("Choose a project to list its files")?
            )?)
        }
        "queue_message" => {
            rt.queue_message(
                &text(&p, "session")?,
                text(&p, "prompt")?,
                client_options(p["options"].clone())?,
            )?;
            // Persist first, then dispatch eligible FIFO work now rather than waiting
            // for the two-second scheduler tick. Busy and paused queues stay queued.
            rt.queue_tick();
            Value::Null
        }
        "steer_message" => {
            rt.steer_message(
                &text(&p, "session")?,
                text(&p, "prompt")?,
                client_options(p["options"].clone())?,
            )?;
            Value::Null
        }
        "stop_background_task" => {
            rt.stop_background_task(&text(&p, "session")?, text(&p, "task_id")?)?;
            Value::Null
        }
        "queue_action" if p["action"] == "edit" => {
            rt.edit_queued_message(
                &text(&p, "session")?,
                &text(&p, "message")?,
                text(&p, "prompt")?,
            )?;
            Value::Null
        }
        "queue_action" if p["action"] == "move" => {
            rt.move_queued_message(
                &text(&p, "session")?,
                &text(&p, "message")?,
                p["before"].as_str(),
            )?;
            Value::Null
        }
        "queue_action" => {
            rt.queue_action(
                &text(&p, "session")?,
                &text(&p, "action")?,
                p["message"].as_str(),
            )?;
            if p["action"] == "resume" {
                rt.queue_tick();
            }
            Value::Null
        }
        "stop" => {
            rt.stop(&text(&p, "session")?)?;
            Value::Null
        }
        "respond" => {
            rt.respond_via(
                &text(&p, "session")?,
                &text(&p, "requestId")?,
                p["allow"].as_bool().unwrap_or(false),
                p["answers"].clone(),
                p["scope"] == "session",
                p["via"].as_str(),
            )?;
            Value::Null
        }
        "set_permission_mode" => {
            let mode = match p["mode"].as_str() {
                Some("bypass") => crate::runtime::PermissionMode::Bypass,
                Some("ask") => crate::runtime::PermissionMode::Ask,
                _ => return Err("`mode` must be \"ask\" or \"bypass\"".into()),
            };
            rt.set_permission_mode(&text(&p, "session")?, mode)?;
            Value::Null
        }
        "stage_attachments" => json!(rt.stage_attachments(
            serde_json::from_value(p["paths"].clone()).map_err(|e| e.to_string())?
        )?),
        "thread_action" => {
            rt.thread_action(
                &text(&p, "session")?,
                &text(&p, "action")?,
                p["project"].as_str(),
            )?;
            Value::Null
        }
        "rename_session" => {
            rt.rename_session(&text(&p, "session")?, &text(&p, "title")?)?;
            Value::Null
        }
        "remove_worktree" => {
            rt.remove_worktree(&text(&p, "session")?)?;
            Value::Null
        }
        "schedule_notifications" => {
            serde_json::to_value(rt.schedule_notifications()).map_err(|e| e.to_string())?
        }
        "ack_schedule_notification" => {
            rt.acknowledge_schedule_notification(&text(&p, "notice")?)?;
            Value::Null
        }
        "schedule_phone_notifications" => {
            serde_json::to_value(rt.pending_schedule_notifications(true))
                .map_err(|e| e.to_string())?
        }
        "ack_schedule_phone_notification" => {
            rt.acknowledge_schedule_delivery(&text(&p, "notice")?, true)?;
            Value::Null
        }
        "save_schedule" => {
            rt.save_schedule(
                serde_json::from_value(p["schedule"].clone()).map_err(|e| e.to_string())?,
            )?;
            Value::Null
        }
        "schedule_action" => {
            rt.schedule_action(&text(&p, "schedule")?, &text(&p, "action")?)?;
            Value::Null
        }
        "mark_read" => {
            rt.mark_read(&text(&p, "thread")?, p["at"].as_u64().ok_or("Missing at")?)?;
            Value::Null
        }
        "dismiss_callbacks" => {
            let ids = p["ids"]
                .as_array()
                .ok_or("ids: expected an array of strings")?
                .iter()
                .map(|v| {
                    v.as_str()
                        .map(str::to_string)
                        .ok_or("ids: every id must be a string")
                })
                .collect::<Result<Vec<_>, _>>()?;
            json!({"added": rt.dismiss_callbacks(&text(&p, "thread")?, &ids)?})
        }
        "merge_read" => {
            let cursors = p["cursors"].as_object().ok_or("Missing cursors")?;
            let list = cursors
                .iter()
                .filter_map(|(id, at)| at.as_u64().map(|at| (id.clone(), at)))
                .collect::<Vec<_>>();
            json!({"unknown": rt.merge_read(&list)?})
        }
        "vanity_stats" => {
            let request: crate::vanity_stats::Request =
                serde_json::from_value(p).map_err(|e| format!("vanity_stats request: {e}"))?;
            // Streams user messages thread by thread instead of holding every transcript.
            let mut acc = crate::vanity_stats::Accumulator::new(&request);
            rt.scan_transcripts(
                &["user"],
                |s| s.deleted_at.is_none() && !s.private && !crate::runtime::is_hidden(s),
                |s, items| {
                    let users: Vec<&crate::runtime::Message> =
                        items.iter().map(|(_, m)| m).collect();
                    acc.add(s, &users);
                },
            )?;
            serde_json::to_value(acc.out).map_err(|e| e.to_string())?
        }
        "day_summary" => crate::day_summary::state(rt, &text(&p, "date")?)?,
        "summarize_day" => crate::day_summary::start(
            rt,
            &text(&p, "date")?,
            p["force"].as_bool().unwrap_or(false),
        )?,
        "commit_message_start" => crate::commit_message::start(
            rt,
            &text(&p, "project")?,
            &text(&p, "stat")?,
            &text(&p, "diff")?,
        )?,
        "commit_message_state" => crate::commit_message::state(&text(&p, "project")?),
        "stop_all" => {
            rt.stop_all();
            Value::Null
        }
        _ => return Err(format!("Unknown host command: {method}")),
    })
}
#[cfg(unix)]
static SHUTDOWN_SIGNAL: std::sync::atomic::AtomicI32 = std::sync::atomic::AtomicI32::new(0);
#[cfg(unix)]
extern "C" fn on_shutdown_signal(sig: libc::c_int) {
    SHUTDOWN_SIGNAL.store(sig, std::sync::atomic::Ordering::SeqCst);
}
/// Persistence is debounced, so a terminating signal must flush before the process dies.
/// The handler only sets a flag (async-signal-safe); a watcher thread flushes and re-raises.
#[cfg(unix)]
fn install_shutdown_flush(rt: Runtime) {
    unsafe {
        for sig in [libc::SIGTERM, libc::SIGINT, libc::SIGHUP] {
            libc::signal(
                sig,
                on_shutdown_signal as extern "C" fn(libc::c_int) as libc::sighandler_t,
            );
        }
    }
    std::thread::spawn(move || loop {
        let sig = SHUTDOWN_SIGNAL.load(std::sync::atomic::Ordering::SeqCst);
        if sig != 0 {
            // A panicking flush (poisoned runtime lock) must not leave the host unkillable: this thread is the only
            // one that can end the process once the signal handler has replaced the default action.
            match std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| rt.flush())) {
                Ok(Ok(())) => {}
                Ok(Err(e)) => eprintln!("Workspace flush on shutdown failed: {e}"),
                Err(_) => eprintln!(
                    "{}",
                    json!({"event":"host_shutdown.flush_panicked","signal":sig})
                ),
            }
            unsafe {
                libc::signal(sig, libc::SIG_DFL);
                libc::raise(sig);
            }
            std::process::exit(128 + sig);
        }
        std::thread::sleep(Duration::from_millis(50));
    });
}
pub fn serve(root: PathBuf) -> Result<(), String> {
    use fs2::FileExt;
    crate::runtime::private_dir(&root)?;
    let lock = fs::OpenOptions::new()
        .create(true)
        .truncate(false)
        .read(true)
        .write(true)
        .open(root.join("host.lock"))
        .map_err(|e| e.to_string())?;
    lock.try_lock_exclusive()
        .map_err(|_| "A Freddai host already owns this workspace")?;
    // Scout data v2 -> v3 (projects removed): once, before the runtime, the first sync and any UI read. A failure is a named
    // `storage.*` error, so the host refuses to start and the desktop reports it like any other storage failure.
    crate::scout_migrate::migrate_inbox_workspaces(&root)?;
    // One inbox per Scout bucket: narrow any bucket that still lists several, detach other accounts' mail/examples. Loud (named
    // `scout_buckets.one_inbox_migration_failed` event) but not fatal: the matcher and execute guard already ignore a multi-inbox bucket.
    let _ = crate::scout_auto::one_inbox::migrate_one_inbox(&root);
    let rt = Runtime::open(root.clone())?;
    // Loud, but not fatal: the rest of the app must still work if the Commander folder is unusable.
    if let Err(error) = rt.ensure_commander() {
        eprintln!(
            "{}",
            json!({"event":"commander.ensure_failed","error":error})
        );
    }
    #[cfg(unix)]
    install_shutdown_flush(rt.clone());
    #[cfg(target_os = "macos")]
    crate::whatsapp::start(&root, rt.clone());
    rt.spawn_schedule_problem_check();
    let scheduler = rt.clone();
    std::thread::spawn(move || {
        // macOS only: poll the screen-lock state so a routine blocked by `mac_locked` retries once after unlock.
        // Elsewhere the state stays unknown (None) and no unlock retry ever runs.
        #[cfg(target_os = "macos")]
        let mut lock_poll: Option<(std::time::Instant, Option<bool>)> = None;
        loop {
            #[cfg(target_os = "macos")]
            if lock_poll.is_none_or(|(at, _)| at.elapsed() >= Duration::from_secs(15)) {
                let locked = mac_session_locked();
                let before = lock_poll.and_then(|(_, last)| last);
                if locked != before {
                    if let Some(locked) = locked {
                        eprintln!("scheduler: session lock changed locked={locked}");
                    }
                }
                scheduler.set_session_locked(locked);
                lock_poll = Some((std::time::Instant::now(), locked));
            }
            scheduler.scheduler_tick();
            scheduler.queue_tick();
            scheduler.usage_notice_tick();
            scheduler.chief_usage_refresh_tick();
            crate::commander_autonomy::tick(&scheduler);
            crate::token_maxing::tick(&scheduler);
            crate::day_summary::auto_tick(&scheduler);
            std::thread::sleep(Duration::from_secs(2));
        }
    });
    // Google triggers poll on their own thread: blocking HTTP must never stall the tick above.
    // (Also covers Windows: `windows_host::serve` below shares this start path.)
    crate::google::triggers::spawn_poller(rt.clone());
    // Scout newsletter poll: its own thread too (blocking mail provider calls).
    crate::scout_auto::newsletter_poll::spawn(rt.clone());
    // Tool-output retention: shortly after start, then once a day. Bounded batches inside.
    let maintenance = rt.clone();
    std::thread::spawn(move || loop {
        std::thread::sleep(Duration::from_secs(30));
        if let Err(e) = maintenance.purge_tool_outputs() {
            eprintln!("{}", json!({"event":"storage.purge_failed","reason":e}));
        }
        std::thread::sleep(Duration::from_secs(24 * 3600 - 30));
    });
    #[cfg(windows)]
    return windows_host::serve(&root, rt);
    #[cfg(unix)]
    {
        let path = root.join("host.sock");
        if path.exists() {
            fs::remove_file(&path).map_err(|e| e.to_string())?;
        }
        let listener = UnixListener::bind(&path).map_err(|e| e.to_string())?;
        fs::set_permissions(&path, fs::Permissions::from_mode(0o600)).map_err(|e| e.to_string())?;
        for socket in listener.incoming() {
            let Ok(mut socket) = socket else { continue };
            let rt = rt.clone();
            IN_FLIGHT.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
            std::thread::spawn(move || {
                let _ = socket.set_read_timeout(Some(Duration::from_secs(10)));
                let mut line = String::new();
                let mut method = String::new();
                let result = (|| {
                    BufReader::new(socket.try_clone().map_err(|e| e.to_string())?)
                        .take(MAX_HOST_MESSAGE_BYTES)
                        .read_line(&mut line)
                        .map_err(|e| e.to_string())?;
                    let req: Value = serde_json::from_str(&line).map_err(|e| e.to_string())?;
                    if req["version"] != VERSION {
                        return Err(
                        "Host version mismatch. Stop active work and restart the background host."
                            .into(),
                    );
                    }
                    method = req["method"].as_str().unwrap_or("").to_string();
                    // A panicking handler must still answer, never drop the connection silently.
                    std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
                        dispatch(&rt, &method, req["params"].clone())
                    }))
                    .unwrap_or_else(|_| {
                        eprintln!(
                            "{}",
                            json!({"event":"host_dispatch.panicked","method":method})
                        );
                        Err(format!(
                            "Host handler for `{method}` panicked; see host.log"
                        ))
                    })
                })();
                let reply = match result {
                    Ok(result) => {
                        let mut envelope = serde_json::Map::new();
                        envelope.insert("result".into(), result);
                        Value::Object(envelope)
                    }
                    Err(error) => json!({"error":error}),
                };
                let t = std::time::Instant::now();
                let mut writer = std::io::BufWriter::new(&mut socket);
                let written = serde_json::to_writer(&mut writer, &reply)
                    .map_err(std::io::Error::other)
                    .and_then(|_| writer.write_all(b"\n"))
                    .and_then(|_| writer.flush());
                if method.starts_with("snapshot") {
                    crate::timing::log(
                        "host",
                        format_args!(
                            "ev=snapshot_reply method={method} write_ms={:.2} success={}",
                            crate::timing::ms(t),
                            written.is_ok()
                        ),
                    );
                }
                IN_FLIGHT.fetch_sub(1, std::sync::atomic::Ordering::SeqCst);
                if EXIT_AFTER_REPLY.load(std::sync::atomic::Ordering::SeqCst) {
                    // Let other in-flight requests finish so a swap never drops their replies (zero-byte EOF on the client).
                    let deadline = std::time::Instant::now() + Duration::from_secs(10);
                    while IN_FLIGHT.load(std::sync::atomic::Ordering::SeqCst) > 0
                        && std::time::Instant::now() < deadline
                    {
                        std::thread::sleep(Duration::from_millis(20));
                    }
                    std::process::exit(0);
                }
            });
        }
        Ok(())
    }
}
#[cfg(windows)]
pub fn call(root: &Path, method: &str, params: Value) -> Result<Value, String> {
    windows_host::call(root, method, params)
}

#[cfg(test)]
mod tests {
    use super::read_json_line;
    #[cfg(unix)]
    #[test]
    fn retired_connections_are_hidden_without_changing_sessions() {
        let mut snapshot = serde_json::json!({
            "accounts": [{"provider":crate::runtime::RETIRED_PROFILE}, {"provider":"claude"}],
            "sessions": [{"account":"old"}]
        });
        super::filter_retired_connections(&mut snapshot);
        assert_eq!(snapshot["accounts"], serde_json::json!([{"provider":"claude"}]));
        assert_eq!(snapshot["sessions"][0]["account"], "old");
    }
    #[cfg(unix)]
    #[test]
    fn voice_ipc_round_trip_preserves_frames() {
        use std::io::Write;
        let root = std::env::temp_dir().join(format!("ipc-{}", uuid::Uuid::new_v4().simple()));
        std::fs::create_dir(&root).unwrap();
        let listener = super::UnixListener::bind(root.join("host.sock")).unwrap();
        let input = serde_json::json!({"prompt":"a\n<voice-call>reply 🎙</voice-call>", "options":{"steer":true}});
        let expected = input.clone();
        let server = std::thread::spawn(move || {
            for _ in 0..40 {
                let (mut socket, _) = listener.accept().unwrap();
                let v = read_json_line(&socket, 4096, "launch").unwrap();
                assert_eq!(v["params"], expected);
                assert_eq!(v["method"], "launch");
                writeln!(socket, "{}", serde_json::json!({"result":true})).unwrap();
            }
        });
        for pair in 0..20 {
            for pass in ["cold", "warm"] {
                let start = std::time::Instant::now();
                assert_eq!(super::call_once(&root, "launch", &input).unwrap(), true);
                eprintln!("ipc_bench pair={pair} pass={pass} us={}", start.elapsed().as_micros());
            }
        }
        server.join().unwrap();
        std::fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn launch_without_scout_flag_creates_no_scout_workspace_and_core_refuses_blank_projects() {
        use serde_json::json;
        let root = std::env::temp_dir().join(format!(
            "freddai-host-launch-{}",
            uuid::Uuid::new_v4().simple()
        ));
        let rt = crate::runtime::Runtime::open(root.clone()).unwrap();
        for project in ["", "scout-workspace"] {
            let e = super::dispatch(&rt, "launch", json!({"project": project, "account": null, "prompt": "hi", "existing": null, "options": null})).unwrap_err();
            assert!(e.contains("Missing project"), "{project:?}: {e}");
        }
        assert!(
            rt.snapshot()
                .projects
                .iter()
                .all(|p| p.id != crate::runtime::SCOUT_WORKSPACE_ID),
            "refused launches must not create the workspace"
        );
        let e = rt
            .launch_with(String::new(), None, "hi".into(), None, Default::default())
            .unwrap_err();
        assert!(e.contains("Missing project"), "{e}");
        let _ = std::fs::remove_dir_all(root);
    }
    #[test]
    fn launch_reaches_the_hidden_scout_workspace_only_when_scout_says_so() {
        use super::launch_project;
        use serde_json::json;
        for project in ["", "  ", "scout-workspace"] {
            let e = launch_project(&json!({"project": project, "existing": null})).unwrap_err();
            assert!(e.contains("Missing project"), "{e}");
            assert!(
                launch_project(&json!({"project": project, "existing": "", "scout": false}))
                    .is_err()
            );
            assert_eq!(
                launch_project(&json!({"project": project, "existing": null, "scout": true}))
                    .unwrap(),
                project
            );
        }
        // A reply inside an existing Scout thread and every ordinary project are unchanged.
        assert!(launch_project(&json!({"project": "scout-workspace", "existing": "t1"})).is_ok());
        assert_eq!(
            launch_project(&json!({"project": "p1", "existing": null})).unwrap(),
            "p1"
        );
        assert!(launch_project(&json!({"existing": null})).is_err());
    }
    #[test]
    fn hello_reports_the_private_threads_capability() {
        let root = std::env::temp_dir().join(format!(
            "freddai-host-private-hello-{}",
            uuid::Uuid::new_v4().simple()
        ));
        let rt = crate::runtime::Runtime::open(root.clone()).unwrap();
        let hello = super::dispatch(&rt, "hello", serde_json::json!({})).unwrap();
        // The app refuses private launches unless the running host reports this; older hosts ignore `options.private`.
        assert_eq!(hello["private_threads"], 1);
        let _ = std::fs::remove_dir_all(root);
    }
    #[test]
    fn wait_change_reports_stale_revisions_foreign_hosts_and_timeouts() {
        use serde_json::json;
        let root = std::env::temp_dir().join(format!(
            "freddai-host-wait-{}",
            uuid::Uuid::new_v4().simple()
        ));
        let rt = crate::runtime::Runtime::open(root.clone()).unwrap();
        let (host, revision) = (rt.boot_id().to_string(), rt.revision());
        let hello = super::dispatch(&rt, "hello", json!({})).unwrap();
        assert_eq!(hello["wait_change"], 1);
        let stale = super::dispatch(
            &rt,
            "wait_change",
            json!({"hostId":host,"revision":revision - 1,"timeoutMs":5000}),
        )
        .unwrap();
        assert_eq!(
            stale,
            json!({"hostId":host,"revision":revision,"changed":true})
        );
        let foreign = super::dispatch(
            &rt,
            "wait_change",
            json!({"hostId":"old-host","revision":revision,"timeoutMs":5000}),
        )
        .unwrap();
        assert_eq!(foreign["changed"], true);
        let t = std::time::Instant::now();
        let quiet = super::dispatch(
            &rt,
            "wait_change",
            json!({"hostId":host,"revision":revision,"timeoutMs":60}),
        )
        .unwrap();
        assert_eq!(
            quiet,
            json!({"hostId":host,"revision":revision,"changed":false})
        );
        assert!(
            t.elapsed() >= std::time::Duration::from_millis(50)
                && t.elapsed() < std::time::Duration::from_secs(2)
        );
        let _ = std::fs::remove_dir_all(root);
    }
    #[test]
    fn truncated_reply_is_explicit() {
        let data = format!("{{\"result\":\"{}\"}}\n", "x".repeat(100));
        let e = read_json_line(data.as_bytes(), 50, "snapshot").unwrap_err();
        assert!(
            e.contains("`snapshot` exceeded 50 bytes and was truncated"),
            "{e}"
        );
    }
    #[test]
    fn invalid_reply_names_method_and_size() {
        let e = read_json_line(&b"nope\n"[..], 1024, "snapshot").unwrap_err();
        assert!(
            e.contains("Invalid host response for `snapshot` (5 bytes)"),
            "{e}"
        );
    }
    #[test]
    fn valid_reply_parses() {
        assert_eq!(
            read_json_line(&b"{\"result\":1}\n"[..], 1024, "x").unwrap()["result"],
            1
        );
    }
}

/// `CGSSessionScreenIsLocked` from the current login session; `None` when the session dictionary or key is unavailable.
#[cfg(target_os = "macos")]
fn mac_session_locked() -> Option<bool> {
    use std::ffi::{c_char, c_void, CString};
    #[link(name = "CoreGraphics", kind = "framework")]
    extern "C" {
        fn CGSessionCopyCurrentDictionary() -> *const c_void;
    }
    #[link(name = "CoreFoundation", kind = "framework")]
    extern "C" {
        fn CFStringCreateWithCString(
            alloc: *const c_void,
            s: *const c_char,
            enc: u32,
        ) -> *const c_void;
        fn CFDictionaryGetValue(dict: *const c_void, key: *const c_void) -> *const c_void;
        fn CFBooleanGetValue(b: *const c_void) -> u8;
        fn CFRelease(o: *const c_void);
    }
    const UTF8: u32 = 0x0800_0100;
    let key = CString::new("CGSSessionScreenIsLocked").ok()?;
    // SAFETY: both CF objects are owned (Create/Copy rules) and released exactly once; the boolean is only read while the dictionary lives.
    unsafe {
        let dict = CGSessionCopyCurrentDictionary();
        if dict.is_null() {
            return None;
        }
        let cf_key = CFStringCreateWithCString(std::ptr::null(), key.as_ptr(), UTF8);
        // The key is absent while unlocked.
        let locked = if cf_key.is_null() {
            None
        } else {
            let value = CFDictionaryGetValue(dict, cf_key);
            Some(!value.is_null() && CFBooleanGetValue(value) != 0)
        };
        if !cf_key.is_null() {
            CFRelease(cf_key);
        }
        CFRelease(dict);
        locked
    }
}
