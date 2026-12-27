//! `freddai_share_preview`, `freddai_stop_preview` and `freddai_list_previews`.
//!
//! A preview link is only handed over once the page and its assets load. Freddai starts the dev server
//! itself (detached and supervised, see `preview_grants`) only for a thread whose agent may already run
//! shell commands without per-command approval; every other caller keeps the record-only behaviour and
//! the user starts the server with a click.
use crate::mcp::{tool, Context};
use crate::preview_grants as pg;
use crate::preview_verify;
use serde_json::{json, Value};
use std::{
    path::{Path, PathBuf},
    time::Duration,
};

const START_WAIT: Duration = Duration::from_secs(60);
const VERIFY_AFTER_START: Duration = Duration::from_secs(45);
const VERIFY_EXISTING: Duration = Duration::from_secs(15);
const LOG_LINES: usize = 30;
const NOT_STARTED_BY_US: &str = "Warning: Freddai did not start this server. If you started it from your shell it stops when your turn ends and this link will die. Call again with command and cwd so Freddai runs it detached.";

pub fn tool_specs() -> Vec<Value> {
    vec![
        tool(
            "freddai_share_preview",
            "Share a web app running on this Mac at http://localhost:<port> so the user can open it as a Preview in Freddai (desktop and phone). Do not start the dev server yourself for handoff: a server started from your shell stops when your turn ends. Pass `command` and `cwd` and Freddai starts it detached from your turn, restarts it if it crashes, verifies the page and its assets load, and only then returns the link. An error means: do not hand the link to the user. Use `{port}` in the command and omit `port` to get this project's stable port. The server must bind loopback only (for example `-H 127.0.0.1` or `--host 127.0.0.1`). Without `command`, the port must already be serving a page; Freddai verifies it but cannot keep it alive. In a thread that asks for approval before running commands, the command is only recorded and the user starts it with a click (the result says so and is not verified).",
            json!({
                "port":{"type":"integer","minimum":1024,"maximum":65535,"description":"Port the server listens on. Optional only when `command` contains `{port}`: then Freddai picks a stable port for this cwd and name."},
                "path":{"type":"string","description":"URL path to open and verify. Default \"/\"."},
                "title":{"type":"string","description":"Short label for the preview."},
                "command":{"type":"string","description":"Shell command that starts the dev server on this port, e.g. `npm run dev -- --port {port} -H 127.0.0.1`. Every `{port}` is replaced with the port. Freddai runs it detached and supervised in `cwd`."},
                "cwd":{"type":"string","description":"Absolute directory to run the command in. Required when command is given."},
                "expect_text":{"type":"string","description":"Text (at most 200 characters) that must appear in the page, so a wrong app on the port is caught."},
                "name":{"type":"string","description":"Short label telling several previews of one project apart (used for the stable port). Default \"default\"."}
            }),
            &[],
            false,
        ),
        tool(
            "freddai_stop_preview",
            "Stop a preview server Freddai started (through freddai_share_preview). Freddai never stops a process it did not start; stop those where you started them. Use it when a preview is no longer needed.",
            json!({"port":{"type":"integer","minimum":1024,"maximum":65535}}),
            &["port"],
            false,
        ),
        tool(
            "freddai_list_previews",
            "List the preview servers Freddai manages: port, url, state (running, starting, failed, stopped), command, cwd, pid, restarts, last exit, last use and log file. Read-only.",
            json!({}),
            &[],
            true,
        ),
    ]
}

/// Why this caller may not have Freddai start a command, or `Ok` when it may. The rule: the calling thread
/// exists, is not a chief or Scout thread, is not restricted or holding only a schedule permission, and has
/// Full Access (`permission_mode == bypass`) that is also its effective mode. Anything else is record-only.
fn may_start(rt: &crate::runtime::Runtime, context: &Context) -> Result<(), &'static str> {
    use crate::runtime::PermissionMode::Bypass;
    let Some(thread) = context.thread.as_deref() else {
        return Err("this caller is not a thread");
    };
    if crate::commander::chief_of_context(rt, context).is_some() {
        return Err("Master Chief and project managers do not run dev servers");
    }
    rt.with_db(|db| {
        let Some(s) = db.sessions.iter().find(|s| s.id == thread) else {
            return Err("the calling thread was not found");
        };
        if s.options.restricted || s.options.schedule_permission_only {
            return Err("this thread is restricted");
        }
        if crate::scout_safeguard::is_guarded(s) {
            return Err("Scout threads cannot start commands");
        }
        if s.options.permission_mode != Some(Bypass)
            || crate::runtime::effective_permission_mode(s) != Bypass
        {
            return Err("this thread asks for approval before running commands");
        }
        Ok(())
    })
}

fn state_name(s: &pg::ServerStatus) -> &'static str {
    match s {
        pg::ServerStatus::Running { .. } => "running",
        pg::ServerStatus::Starting { .. } => "starting",
        pg::ServerStatus::Failed { .. } => "failed",
        pg::ServerStatus::Stopped => "stopped",
    }
}

fn running_ports_note(root: &Path) -> String {
    let ports = pg::managed_ports(root);
    if ports.is_empty() {
        return String::new();
    }
    let list = ports
        .iter()
        .map(u16::to_string)
        .collect::<Vec<_>>()
        .join(", ");
    format!(" Running Freddai previews: ports {list}. Stop one with freddai_stop_preview.")
}

fn not_verified(port: u16, root: &Path, report: &preview_verify::Report, managed: bool) -> String {
    let failures = report.failures.join("; ");
    let log = pg::log_path(root, port);
    let tail = if managed {
        format!(
            "\n\nLast {LOG_LINES} log lines:\n{}",
            pg::log_tail(&log, LOG_LINES)
        )
    } else {
        String::new()
    };
    if managed {
        format!("preview_not_verified: {failures}. The server is still running under Freddai (port {port}, log {}) so you can fix and call again; do NOT give the user this link.{tail}", log.display())
    } else {
        format!("preview_not_verified: {failures}. The server on port {port} was not started by Freddai, so there is no Freddai log; fix it and call again; do NOT give the user this link.")
    }
}

fn verified_line(r: &preview_verify::Report) -> String {
    let title = r
        .title
        .as_deref()
        .map(|t| format!(", \"{t}\""))
        .unwrap_or_default();
    format!(
        "Verified: HTTP {}{title}, {} assets OK.",
        r.status.unwrap_or(0),
        r.assets_checked
    )
}

struct Parsed<'a> {
    port: Option<u16>,
    path: &'a str,
    command: Option<&'a str>,
    cwd: Option<&'a Path>,
    expect: Option<&'a str>,
    name: &'a str,
    label: String,
}

fn parse(args: &Value) -> Result<Parsed<'_>, String> {
    let port = match args.get("port") {
        None | Some(Value::Null) => None,
        Some(v) => Some(pg::check_port(v.as_u64().ok_or("Supply port")?)?),
    };
    let path = args["path"].as_str().unwrap_or("/");
    pg::check_path(path)?;
    let command = match args.get("command") {
        None | Some(Value::Null) => None,
        Some(v) => {
            let c = v.as_str().ok_or("command must be a string")?;
            pg::check_command(c)?;
            Some(c)
        }
    };
    let cwd = match args.get("cwd") {
        None | Some(Value::Null) => None,
        Some(v) => {
            let c = Path::new(v.as_str().ok_or("cwd must be a string")?);
            pg::check_cwd(c)?;
            Some(c)
        }
    };
    if command.is_some() && cwd.is_none() {
        return Err("cwd is required with command".into());
    }
    let expect = match args.get("expect_text") {
        None | Some(Value::Null) => None,
        Some(v) => {
            let t = v.as_str().ok_or("expect_text must be a string")?;
            if t.chars().count() > 200 {
                return Err("expect_text must be at most 200 characters".into());
            }
            Some(t)
        }
    };
    let name = match args.get("name") {
        None | Some(Value::Null) => "default",
        Some(v) => {
            let n = v.as_str().ok_or("name must be a string")?.trim();
            if n.is_empty() || n.chars().count() > 40 || n.chars().any(char::is_control) {
                return Err("name must be 1-40 characters without control characters".into());
            }
            n
        }
    };
    let label = args["title"]
        .as_str()
        .filter(|t| !t.is_empty())
        .map(|t| format!("{t}: "))
        .unwrap_or_default();
    if port.is_none() && !command.is_some_and(|c| c.contains("{port}")) {
        return Err(
            "Supply port, or omit it only when command contains the {port} placeholder".into(),
        );
    }
    Ok(Parsed {
        port,
        path,
        command,
        cwd,
        expect,
        name,
        label,
    })
}

pub fn share(
    rt: &crate::runtime::Runtime,
    args: &Value,
    context: &Context,
) -> Result<Value, String> {
    let p = parse(args)?;
    let root = rt.root_dir();
    let start = if p.command.is_some() {
        may_start(rt, context)
    } else {
        Err("no command given")
    };

    // The port: explicit, or the stable one for this cwd and name.
    let port = match (p.port, p.cwd) {
        (Some(port), _) => port,
        (None, Some(cwd)) => {
            let canon: PathBuf = crate::platform::canonicalize(cwd).unwrap_or_else(|_| cwd.to_path_buf());
            pg::allocate_port(&root, &format!("{}#{}", canon.display(), p.name))?
        }
        (None, None) => return Err("cwd is required with command".into()),
    };
    let command: Option<String> = p.command.map(|c| c.replace("{port}", &port.to_string()));
    let url = format!("http://localhost:{port}{}", p.path);

    match (command.as_deref(), p.cwd) {
        (Some(command), Some(cwd)) => match start {
            Ok(()) => start_and_verify(rt, &root, &p, port, command, cwd, &url),
            Err(reason) => record_only(rt, &root, &p, port, command, cwd, &url, reason),
        },
        _ => share_existing(rt, &root, &p, port, &url),
    }
}

/// Restricted or approval-mode thread: nothing is spawned; the user starts the server with a click.
#[allow(clippy::too_many_arguments)]
fn record_only(
    rt: &crate::runtime::Runtime,
    root: &Path,
    p: &Parsed,
    port: u16,
    command: &str,
    cwd: &Path,
    url: &str,
    reason: &str,
) -> Result<Value, String> {
    pg::record_share(root, port, Some(command), Some(cwd))?;
    pg::event(
        root,
        "share_unstarted",
        json!({"port": port, "reason": reason, "command": command, "cwd": cwd.to_string_lossy()}),
    );
    let mut result = json!({"ok":true,"port":port,"url":url,"managed":false,"verified":false});
    let mut note = String::new();
    if !pg::is_listening(port) {
        let w = format!("nothing is listening on localhost:{port} yet; the user will be asked to start it (`{command}`) when they open the preview");
        note = format!("\nWarning: {w}.");
        result["warning"] = json!(w);
    }
    note.push_str(&format!("\nNot verified yet: Freddai did not start this server ({reason}), so the user starts it with a click on Start when they open the preview."));
    if let Some(line) =
        crate::project_server::capture_from_share(rt, command, cwd, port, Some(p.path))
    {
        note.push('\n');
        note.push_str(&line);
        result["dev_server"] = json!(line);
    }
    result["text"] = json!(format!(
        "{}{url}\nOpen it from the Freddai companion app with Preview.{note}",
        p.label
    ));
    Ok(result)
}

fn start_and_verify(
    rt: &crate::runtime::Runtime,
    root: &Path,
    p: &Parsed,
    port: u16,
    command: &str,
    cwd: &Path,
    url: &str,
) -> Result<Value, String> {
    if let pg::PortOwner::Foreign {
        pid,
        command: other,
    } = pg::port_owner(root, port)
    {
        pg::event(
            root,
            "conflict",
            json!({"port": port, "foreign_pid": pid, "foreign_command": other, "command": command, "cwd": cwd.to_string_lossy(), "via": "freddai_share_preview"}),
        );
        let who = match (pid, other.as_deref()) {
            (Some(pid), Some(c)) => format!("pid {pid} ({c})"),
            (Some(pid), None) => format!("pid {pid}"),
            (None, Some(c)) => format!("a process ({c})"),
            (None, None) => "a process Freddai could not identify".to_string(),
        };
        return Err(format!("preview_port_in_use: port {port} is used by {who}, which Freddai did not start. If that is a server you started in your shell, stop it yourself and call this tool again — Freddai starts the command detached so the preview survives your turn. Otherwise choose another port (or omit port and use {{port}} in the command)."));
    }
    match pg::start_command(root, port, command, cwd, START_WAIT) {
        pg::ServerState::Listening | pg::ServerState::Starting { .. } => {}
        pg::ServerState::NoCommand => {
            return Err("preview_start_failed: no command to run".into());
        }
        pg::ServerState::Failed { detail, log } => {
            let mut msg = if detail.starts_with("preview_limit") {
                format!("{detail}{}", running_ports_note(root))
            } else {
                format!("preview_start_failed: {detail}")
            };
            if let Some(log) = log.filter(|_| !detail.starts_with("preview_limit")) {
                msg.push_str(&format!(
                    "\n\nLast {LOG_LINES} log lines ({}):\n{}",
                    log.display(),
                    pg::log_tail(&log, LOG_LINES)
                ));
            }
            return Err(msg);
        }
    }
    let report = preview_verify::verify(port, p.path, p.expect, VERIFY_AFTER_START);
    if !report.ok {
        pg::event(
            root,
            "verify_failed",
            json!({"port": port, "failures": report.failures, "status": report.status, "managed": true}),
        );
        return Err(not_verified(port, root, &report, true));
    }
    pg::record_share(root, port, Some(command), Some(cwd))?;
    pg::event(
        root,
        "share_verified",
        json!({"port": port, "verified": true, "status": report.status, "title": report.title, "assets_checked": report.assets_checked, "managed": true}),
    );
    let mut result = json!({"ok":true,"port":port,"url":url,"managed":true,"verified":true,
        "status":report.status,"title":report.title,"assets_checked":report.assets_checked});
    let mut text = format!(
        "{}{url}\n{} Freddai runs this server detached and restarts it if it crashes; it survives the end of your turn. Stop it with freddai_stop_preview when it is no longer needed.",
        p.label,
        verified_line(&report)
    );
    if let Some(line) =
        crate::project_server::capture_from_share(rt, command, cwd, port, Some(p.path))
    {
        text.push('\n');
        text.push_str(&line);
        result["dev_server"] = json!(line);
    }
    result["text"] = json!(text);
    Ok(result)
}

/// No command: the port must already serve a good page. Same for every caller.
fn share_existing(
    rt: &crate::runtime::Runtime,
    root: &Path,
    p: &Parsed,
    port: u16,
    url: &str,
) -> Result<Value, String> {
    let _ = rt;
    if !pg::is_listening(port) {
        return Err(format!("preview_port_unreachable: nothing is listening on localhost:{port}. Pass command and cwd so Freddai can start it."));
    }
    let owner = pg::port_owner(root, port);
    let managed = matches!(owner, pg::PortOwner::Managed { .. });
    let report = preview_verify::verify(port, p.path, p.expect, VERIFY_EXISTING);
    if !report.ok {
        pg::event(
            root,
            "verify_failed",
            json!({"port": port, "failures": report.failures, "status": report.status, "managed": managed}),
        );
        return Err(not_verified(port, root, &report, managed));
    }
    // A managed server keeps the command that restarts it.
    let previous = if managed { pg::share(root, port) } else { None };
    match previous
        .as_ref()
        .and_then(|s| s.command.as_deref().zip(s.cwd.as_deref()))
    {
        Some((c, d)) => pg::record_share(root, port, Some(c), Some(d))?,
        None => pg::record_share(root, port, None, None)?,
    }
    pg::event(
        root,
        "share_verified",
        json!({"port": port, "verified": true, "status": report.status, "title": report.title, "assets_checked": report.assets_checked, "managed": managed}),
    );
    let mut result = json!({"ok":true,"port":port,"url":url,"managed":managed,"verified":true,
        "status":report.status,"title":report.title,"assets_checked":report.assets_checked});
    let mut text = format!(
        "{}{url}\nOpen it from the Freddai companion app with Preview.\n{}",
        p.label,
        verified_line(&report)
    );
    if !managed {
        result["warning"] = json!(NOT_STARTED_BY_US);
        text.push('\n');
        text.push_str(NOT_STARTED_BY_US);
    }
    result["text"] = json!(text);
    Ok(result)
}

pub fn stop(rt: &crate::runtime::Runtime, args: &Value) -> Result<Value, String> {
    let port = pg::check_port(args["port"].as_u64().ok_or("Supply port")?)?;
    let root = rt.root_dir();
    match pg::stop_as(&root, port, "agent")? {
        pg::StopOutcome::Stopped { pid } => Ok(json!({
            "ok":true,"port":port,"stopped":true,"pid":pid,
            "text":format!("Stopped the preview server on port {port} (pid {pid}).")
        })),
        pg::StopOutcome::NotRunning => Ok(json!({
            "ok":true,"port":port,"stopped":false,
            "text":format!("No Freddai preview server was running on port {port}.")
        })),
    }
}

pub fn list(rt: &crate::runtime::Runtime) -> Result<Value, String> {
    let root = rt.root_dir();
    let mut previews = Vec::new();
    for e in pg::read_servers(&root) {
        let Some(port) = pg::entry_port(&e) else {
            continue;
        };
        let state = state_name(&pg::status(&root, port));
        let pid = pg::entry_pid(&e).filter(|p| pg::alive(*p));
        previews.push(json!({
            "port": port,
            "url": format!("http://localhost:{port}/"),
            "state": state,
            "command": e["command"],
            "cwd": e["cwd"],
            "pid": pid,
            "restarts": e["restarts"].as_u64().unwrap_or(0),
            "last_exit": e["last_exit"],
            "last_used": e["last_used"],
            "log": pg::log_path(&root, port).to_string_lossy(),
        }));
    }
    previews.sort_by_key(|v| v["port"].as_u64());
    let text = if previews.is_empty() {
        "No preview servers are managed by Freddai.".to_string()
    } else {
        previews
            .iter()
            .map(|v| {
                format!(
                    "{} {} ({}, restarts {}) `{}`",
                    v["port"],
                    v["url"].as_str().unwrap_or(""),
                    v["state"].as_str().unwrap_or(""),
                    v["restarts"],
                    v["command"].as_str().unwrap_or("")
                )
            })
            .collect::<Vec<_>>()
            .join("\n")
    };
    Ok(json!({"ok":true,"previews":previews,"text":text}))
}
