//! Preview shares recorded by the `freddai_share_preview` MCP tool.
//!
//! The MCP tool runs in the background host (`--host`), but the preview grant check runs in the
//! separate `--companion-server` process, so grants cross the process boundary as a small
//! owner-only file in the workspace: `companion/preview-grants.json`. The companion server
//! imports unexpired entries into its in-memory grants (`preview_host::grant_port`), which applies
//! the port rules again. Entries expire after 12 h.
use serde_json::{json, Value};
#[cfg(unix)]
use std::os::unix::fs::OpenOptionsExt;
use std::{
    fs,
    io::Write,
    path::{Path, PathBuf},
    time::{Duration, Instant},
};

pub const TTL_SECS: u64 = 12 * 3600;
/// Companion HTTPS listener; never shareable.
pub const COMPANION_PORT: u16 = 49744;

fn file(root: &Path) -> PathBuf {
    root.join("companion").join("preview-grants.json")
}
fn now() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0)
}

/// Cheap checks the host can make; the companion server re-checks (including Freddai listeners).
pub fn check_port(port: u64) -> Result<u16, String> {
    let port = u16::try_from(port).map_err(|_| format!("port {port} is out of range"))?;
    if port < 1024 {
        return Err(format!("port {port} is below 1024"));
    }
    if port == COMPANION_PORT {
        return Err(format!("port {port} is a Freddai port"));
    }
    Ok(port)
}
/// Start command rules shared by the share tool and project dev servers.
pub fn check_command(command: &str) -> Result<(), String> {
    if command.trim().is_empty() || command.len() > 4096 || command.contains('\0') {
        return Err("command must be non-empty, at most 4096 bytes, and contain no NUL".into());
    }
    Ok(())
}
pub fn check_cwd(cwd: &Path) -> Result<(), String> {
    if !cwd.is_absolute() || !cwd.is_dir() {
        return Err("cwd must be an absolute path to an existing directory".into());
    }
    Ok(())
}
pub fn check_path(path: &str) -> Result<(), String> {
    if !path.starts_with('/')
        || path.starts_with("//")
        || path.len() > 2048
        || path.bytes().any(|b| b <= 0x20 || b == 0x7f)
    {
        return Err(
            "path must start with a single / and contain no spaces or control characters".into(),
        );
    }
    Ok(())
}

#[derive(Clone, Debug, PartialEq)]
pub struct Share {
    pub port: u16,
    pub expires: u64,
    pub command: Option<String>,
    pub cwd: Option<PathBuf>,
}

fn read(root: &Path, now: u64) -> Vec<Share> {
    let Ok(text) = fs::read_to_string(file(root)) else {
        return vec![];
    };
    let Ok(Value::Array(items)) = serde_json::from_str::<Value>(&text) else {
        return vec![];
    };
    items
        .iter()
        .filter_map(|v| {
            Some(Share {
                port: u16::try_from(v["port"].as_u64()?).ok()?,
                expires: v["expires"].as_u64()?,
                command: v["command"].as_str().map(str::to_string),
                cwd: v["cwd"].as_str().map(PathBuf::from),
            })
        })
        .filter(|s| s.expires > now)
        .collect()
}

/// Takes the exclusive lock `name` in the companion dir, runs `f`, releases on drop.
fn with_lock<T>(
    root: &Path,
    name: &str,
    f: impl FnOnce() -> Result<T, String>,
) -> Result<T, String> {
    let dir = root.join("companion");
    fs::create_dir_all(&dir).map_err(|e| format!("Cannot update preview state: {e}"))?;
    let mut lock_options = fs::OpenOptions::new();
    lock_options.create(true).truncate(false).write(true);
    #[cfg(unix)]
    lock_options.mode(0o600);
    let lock = lock_options
        .open(dir.join(name))
        .map_err(|e| format!("Cannot update preview state: {e}"))?;
    fs2::FileExt::lock_exclusive(&lock).map_err(|e| format!("Cannot update preview state: {e}"))?;
    f()
}

fn write_atomic(path: &Path, body: &str) -> Result<(), String> {
    let tmp = path.with_extension(format!("tmp-{}", uuid::Uuid::new_v4()));
    let result = (|| {
        let mut options = fs::OpenOptions::new();
        options.create_new(true).write(true);
        #[cfg(unix)]
        options.mode(0o600);
        let mut f = options.open(&tmp)?;
        f.write_all(body.as_bytes())?;
        f.sync_all()?;
        fs::rename(&tmp, path)
    })();
    result.map_err(|e| {
        let _ = fs::remove_file(&tmp);
        format!("Cannot write {}: {e}", path.display())
    })
}

/// Records a share (replacing any earlier one for the port).
pub fn record(root: &Path, port: u16) -> Result<(), String> {
    record_share(root, port, None, None)
}

/// Records a share with an optional command (and cwd) that starts its server.
pub fn record_share(
    root: &Path,
    port: u16,
    command: Option<&str>,
    cwd: Option<&Path>,
) -> Result<(), String> {
    with_lock(root, "preview-grants.lock", || {
        let now = now();
        let mut entries: Vec<_> = read(root, now)
            .into_iter()
            .filter(|s| s.port != port)
            .collect();
        entries.push(Share {
            port,
            expires: now + TTL_SECS,
            command: command.map(str::to_string),
            cwd: cwd.map(Path::to_path_buf),
        });
        let body = json!(entries
            .iter()
            .map(|s| {
                let mut v = json!({"port": s.port, "expires": s.expires, "source": "mcp"});
                if let Some(c) = &s.command {
                    v["command"] = json!(c);
                }
                if let Some(c) = &s.cwd {
                    v["cwd"] = json!(c.to_string_lossy());
                }
                v
            })
            .collect::<Vec<_>>())
        .to_string();
        write_atomic(&file(root), &body).map_err(|e| format!("Cannot record preview share: {e}"))
    })
}

/// Unexpired shares with their start commands.
pub fn shares(root: &Path) -> Vec<Share> {
    read(root, now())
}
pub fn share(root: &Path, port: u16) -> Option<Share> {
    shares(root).into_iter().find(|s| s.port == port)
}

/// Ports with an unexpired share, for the companion server to import.
pub fn active(root: &Path) -> Vec<u16> {
    read(root, now()).into_iter().map(|s| s.port).collect()
}

// ---- detached dev-server manager ----
//
// Servers run in their own session/process group (setsid) and outlive the app on purpose: the user leaves
// them running. The registry `companion/preview-servers.json` records the servers Freddai started; only
// those are ever signalled. A registry pid is "live" while its process group exists (a group id is never
// reused while the group exists, so this cannot hit an unrelated process).

#[derive(Debug, Clone, PartialEq)]
pub enum ServerState {
    Listening,
    Starting {
        pid: u32,
        log: PathBuf,
    },
    NoCommand,
    Failed {
        detail: String,
        log: Option<PathBuf>,
    },
}

/// Side-effect-free view of a port, for the project-server status API.
#[derive(Debug, Clone, PartialEq)]
pub enum ServerStatus {
    /// Something listens on the port; `managed` when it is a live server from the registry.
    Running {
        managed: bool,
        pid: Option<u32>,
    },
    /// A live registry server that does not listen yet.
    Starting {
        pid: u32,
        log: PathBuf,
    },
    /// A registry server that exited without ever being seen listening; `detail` is the log tail.
    Failed {
        detail: String,
        log: PathBuf,
    },
    Stopped,
}

#[derive(Debug, Clone, PartialEq)]
pub enum StopOutcome {
    Stopped { pid: u32 },
    NotRunning,
}

pub fn is_listening(port: u16) -> bool {
    listening_within(port, Duration::from_millis(500))
}
/// Loopback probe with an explicit connect timeout.
pub fn listening_within(port: u16, timeout: Duration) -> bool {
    let addr = std::net::SocketAddr::from(([127, 0, 0, 1], port));
    std::net::TcpStream::connect_timeout(&addr, timeout).is_ok()
}

fn servers_file(root: &Path) -> PathBuf {
    root.join("companion").join("preview-servers.json")
}
pub fn log_path(root: &Path, port: u16) -> PathBuf {
    root.join("companion").join(format!("preview-{port}.log"))
}

fn read_servers(root: &Path) -> Vec<Value> {
    let Ok(text) = fs::read_to_string(servers_file(root)) else {
        return vec![];
    };
    match serde_json::from_str::<Value>(&text) {
        Ok(Value::Array(a)) => a,
        _ => vec![],
    }
}
fn write_servers(root: &Path, entries: &[Value]) -> Result<(), String> {
    write_atomic(
        &servers_file(root),
        &Value::Array(entries.to_vec()).to_string(),
    )
}
fn entry_port(v: &Value) -> Option<u16> {
    u16::try_from(v["port"].as_u64()?).ok()
}
fn entry_pid(v: &Value) -> Option<u32> {
    u32::try_from(v["pid"].as_u64()?).ok()
}

/// True while the process group we created for `pid` (setsid makes pgid == pid) has any member.
#[cfg(unix)]
fn alive(pid: u32) -> bool {
    pid > 1 && unsafe { libc::kill(-(pid as libc::pid_t), 0) } == 0
}
#[cfg(not(unix))]
fn alive(_pid: u32) -> bool {
    false
}

fn remove_entry(root: &Path, port: u16) -> Result<(), String> {
    with_lock(root, "preview-servers.lock", || {
        let kept: Vec<Value> = read_servers(root)
            .into_iter()
            .filter(|v| entry_port(v) != Some(port))
            .collect();
        write_servers(root, &kept)
    })
}

/// Records that the registry server for `port` was seen listening (so a later exit is not a start failure).
fn mark_listened(root: &Path, port: u16, pid: u32) {
    let result = with_lock(root, "preview-servers.lock", || {
        let mut entries = read_servers(root);
        let Some(e) = entries
            .iter_mut()
            .find(|v| entry_port(v) == Some(port) && entry_pid(v) == Some(pid))
        else {
            return Ok(());
        };
        if e["listened"] == true {
            return Ok(());
        }
        e["listened"] = json!(true);
        write_servers(root, &entries)
    });
    if let Err(e) = result {
        eprintln!("preview_server_registry_write_failed port={port} pid={pid} error={e:?}");
    }
}

fn failed(port: u16, detail: String, log: Option<PathBuf>) -> ServerState {
    eprintln!("preview_server_failed port={port} detail={detail}");
    ServerState::Failed { detail, log }
}

/// The last `lines` lines of a server log (lossy UTF-8), or a note naming why it could not be read.
pub fn log_tail(log: &Path, lines: usize) -> String {
    match fs::read(log) {
        Ok(bytes) => {
            let text = String::from_utf8_lossy(&bytes);
            let all: Vec<&str> = text.lines().collect();
            let tail = all[all.len().saturating_sub(lines)..].join("\n");
            if tail.trim().is_empty() {
                format!("the server exited without output (log {})", log.display())
            } else {
                tail
            }
        }
        Err(e) => format!("cannot read log {}: {e}", log.display()),
    }
}

#[cfg(unix)]
fn spawn(root: &Path, port: u16, command: &str, cwd: &Path) -> Result<(u32, PathBuf), String> {
    use std::os::unix::process::CommandExt;
    let log = log_path(root, port);
    let mut options = fs::OpenOptions::new();
    options.create(true).write(true).truncate(true);
    options.mode(0o600);
    let out = options
        .open(&log)
        .map_err(|e| format!("cannot open log {}: {e}", log.display()))?;
    let err = out
        .try_clone()
        .map_err(|e| format!("cannot open log {}: {e}", log.display()))?;
    // Run through the user's login shell: a GUI app inherits a bare PATH, so `npm`/`node` from nvm, volta
    // or fnm only resolve after the shell's startup files ran. `-l` covers .zprofile/.bash_profile; nvm is
    // usually initialised in ~/.zshrc, which a non-interactive login zsh skips, so source it explicitly.
    // No `-i`: an interactive shell with null stdin and no tty would stop on job-control/tty setup.
    let shell = std::env::var("SHELL")
        .ok()
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| "/bin/zsh".into());
    let mut script = command.to_string();
    if shell.ends_with("/zsh") {
        if let Some(zshrc) = std::env::var_os("HOME")
            .map(|h| PathBuf::from(h).join(".zshrc"))
            .filter(|p| p.is_file())
        {
            script = format!("source {} >/dev/null 2>&1; {command}", zshrc.display());
        }
    }
    let mut cmd = std::process::Command::new(&shell);
    cmd.arg("-lc")
        .arg(script)
        .current_dir(cwd)
        .stdin(std::process::Stdio::null())
        .stdout(out)
        .stderr(err);
    // setsid alone makes a new session and group (we are not a group leader after fork); calling
    // process_group(0) first made setsid fail with EPERM.
    unsafe {
        cmd.pre_exec(|| {
            libc::setsid();
            Ok(())
        });
    }
    let mut child = cmd.spawn().map_err(|e| format!("spawn failed: {e}"))?;
    let pid = child.id();
    // Reap the child if it exits while we are alive, so it never lingers as a zombie.
    std::thread::spawn(move || {
        let _ = child.wait();
    });
    Ok((pid, log))
}
#[cfg(not(unix))]
fn spawn(_: &Path, _: u16, _: &str, _: &Path) -> Result<(u32, PathBuf), String> {
    Err("preview servers are only supported on unix".into())
}

enum Plan {
    Listening,
    Wait(u32, PathBuf),
    Done(ServerState),
}

fn entry_age(e: &Value) -> u64 {
    now().saturating_sub(e["started"].as_u64().unwrap_or(0))
}

/// SIGTERMs our own server's process group and waits up to 3 s for the group to exit and the port to
/// close; SIGKILLs the group if it is still there. Returns how it ended.
#[cfg(unix)]
fn terminate(port: u16, pid: u32) -> Result<&'static str, String> {
    unsafe {
        libc::kill(-(pid as libc::pid_t), libc::SIGTERM);
    }
    let gone = || !alive(pid) && !is_listening(port);
    let deadline = Instant::now() + Duration::from_secs(3);
    while Instant::now() < deadline {
        if gone() {
            return Ok("sigterm");
        }
        std::thread::sleep(Duration::from_millis(100));
    }
    eprintln!("preview_server_sigkill port={port} pid={pid}");
    unsafe {
        libc::kill(-(pid as libc::pid_t), libc::SIGKILL);
    }
    let deadline = Instant::now() + Duration::from_secs(2);
    while Instant::now() < deadline {
        if gone() {
            return Ok("sigkill");
        }
        std::thread::sleep(Duration::from_millis(100));
    }
    Err(format!(
        "server (pid {pid}) still running on {port} after SIGTERM and SIGKILL"
    ))
}
#[cfg(not(unix))]
fn terminate(_: u16, _: u32) -> Result<&'static str, String> {
    Err("preview servers are only supported on unix".into())
}

/// Stops our own previous server (a session/group leader we created) and waits up to 3 s for its port.
#[cfg(unix)]
fn replace_server(port: u16, pid: u32) -> Result<(), String> {
    eprintln!("preview_server_replacing port={port} pid={pid}");
    unsafe {
        libc::kill(-(pid as libc::pid_t), libc::SIGTERM);
    }
    let deadline = Instant::now() + Duration::from_secs(3);
    while is_listening(port) {
        if Instant::now() >= deadline {
            return Err(format!(
                "old server (pid {pid}) still listening on {port} 3 s after SIGTERM"
            ));
        }
        std::thread::sleep(Duration::from_millis(100));
    }
    Ok(())
}
#[cfg(not(unix))]
fn replace_server(_: u16, _: u32) -> Result<(), String> {
    Err("preview servers are only supported on unix".into())
}

/// Makes sure the shared server for `port` is running, starting it detached when needed.
/// Callers must only call this after an explicit user confirmation.
pub fn ensure_running(root: &Path, port: u16, wait: Duration) -> ServerState {
    ensure(root, port, None, wait)
}

/// Like `ensure_running`, but with an explicit command and cwd (a project's dev server) instead of the
/// port's recorded share. Callers must only call this after an explicit user action.
pub fn start_command(
    root: &Path,
    port: u16,
    command: &str,
    cwd: &Path,
    wait: Duration,
) -> ServerState {
    ensure(
        root,
        port,
        Some((command.to_string(), cwd.to_path_buf())),
        wait,
    )
}

fn ensure(
    root: &Path,
    port: u16,
    launch: Option<(String, PathBuf)>,
    wait: Duration,
) -> ServerState {
    let started_at = Instant::now();
    let plan = with_lock(root, "preview-servers.lock", || {
        let mut entries = read_servers(root);
        let existing = entries
            .iter()
            .find(|v| entry_port(v) == Some(port))
            .cloned();
        let log = log_path(root, port);
        // What should run: the explicit launch, else the share's command. Err(None) = nothing to run.
        let wanted: Result<(String, PathBuf), Option<String>> = match launch.clone() {
            Some(l) => Ok(l),
            None => match share(root, port) {
                Some(Share {
                    command: Some(c),
                    cwd: Some(d),
                    ..
                }) => Ok((c, d)),
                Some(Share {
                    command: Some(_),
                    cwd: None,
                    ..
                }) => Err(Some("share has a command but no cwd".into())),
                _ => Err(None),
            },
        };
        let live_pid = existing.as_ref().and_then(entry_pid).filter(|p| alive(*p));
        if is_listening(port) {
            let Some(e) = &existing else {
                return Ok(Plan::Listening);
            };
            let Some(pid) = live_pid else {
                entries.retain(|v| entry_port(v) != Some(port));
                write_servers(root, &entries)?;
                return Ok(Plan::Listening);
            };
            let changed = wanted.as_ref().is_ok_and(|(c, d)| {
                e["command"].as_str() != Some(c.as_str())
                    || e["cwd"].as_str().map(PathBuf::from).as_ref() != Some(d)
            });
            if !changed {
                if e["listened"] != true {
                    if let Some(entry) = entries.iter_mut().find(|v| entry_port(v) == Some(port)) {
                        entry["listened"] = json!(true);
                    }
                    write_servers(root, &entries)?;
                }
                return Ok(Plan::Listening);
            }
            if let Err(detail) = replace_server(port, pid) {
                return Ok(Plan::Done(failed(port, detail, Some(log))));
            }
            entries.retain(|v| entry_port(v) != Some(port));
            write_servers(root, &entries)?;
        } else if let Some(e) = &existing {
            match live_pid {
                Some(pid) if entry_age(e) <= 120 => return Ok(Plan::Wait(pid, log)),
                Some(pid) => eprintln!(
                    "preview_server_stale port={port} pid={pid} age_s={}",
                    entry_age(e)
                ),
                None => {}
            }
            // Dead pid, or alive but never listening for too long (never kill it: the pid may be reused).
            entries.retain(|v| entry_port(v) != Some(port));
            write_servers(root, &entries)?;
        }
        let (command, cwd) = match wanted {
            Ok(w) => w,
            Err(None) => return Ok(Plan::Done(ServerState::NoCommand)),
            Err(Some(detail)) => return Ok(Plan::Done(failed(port, detail, None))),
        };
        if !cwd.is_dir() {
            return Ok(Plan::Done(failed(
                port,
                format!("cwd {} does not exist", cwd.display()),
                None,
            )));
        }
        match spawn(root, port, &command, &cwd) {
            Ok((pid, log)) => {
                eprintln!(
                    "preview_server_spawned port={port} pid={pid} cwd={} command={command}",
                    cwd.display()
                );
                entries.push(json!({"port": port, "pid": pid, "command": command, "cwd": cwd.to_string_lossy(), "started": now()}));
                write_servers(root, &entries)?;
                Ok(Plan::Wait(pid, log))
            }
            Err(e) => Ok(Plan::Done(failed(port, e, None))),
        }
    });
    let (pid, log) = match plan {
        Err(e) => return failed(port, e, None),
        Ok(Plan::Listening) => return ServerState::Listening,
        Ok(Plan::Done(s)) => return s,
        Ok(Plan::Wait(pid, log)) => (pid, log),
    };
    let deadline = Instant::now() + wait;
    loop {
        if is_listening(port) {
            eprintln!(
                "preview_server_listening port={port} ms={}",
                started_at.elapsed().as_millis()
            );
            mark_listened(root, port, pid);
            return ServerState::Listening;
        }
        if !alive(pid) {
            // The registry entry stays (never seen listening) so `status` reports the failure.
            return failed(
                port,
                format!(
                    "exited before listening; see {}\n{}",
                    log.display(),
                    log_tail(&log, 20)
                ),
                Some(log),
            );
        }
        if Instant::now() >= deadline {
            return ServerState::Starting { pid, log };
        }
        std::thread::sleep(Duration::from_millis(200));
    }
}

/// What is on `port`, without side effects (no spawn, no registry write). `probe` bounds the TCP check.
pub fn status(root: &Path, port: u16) -> ServerStatus {
    status_within(root, port, Duration::from_millis(300))
}
pub fn status_within(root: &Path, port: u16, probe: Duration) -> ServerStatus {
    let entry = read_servers(root)
        .into_iter()
        .find(|v| entry_port(v) == Some(port));
    let live = entry.as_ref().and_then(entry_pid).filter(|p| alive(*p));
    if listening_within(port, probe) {
        return ServerStatus::Running {
            managed: live.is_some(),
            pid: live,
        };
    }
    let log = log_path(root, port);
    if let Some(pid) = live {
        return ServerStatus::Starting { pid, log };
    }
    match entry {
        Some(e) if e["listened"] != true => ServerStatus::Failed {
            detail: log_tail(&log, 20),
            log,
        },
        _ => ServerStatus::Stopped,
    }
}

/// Stops the server Freddai started on `port`. Refuses (`project_server_not_managed:`) to touch a listener
/// that is not a live registry server; a port with nothing running is a no-op.
pub fn stop(root: &Path, port: u16) -> Result<StopOutcome, String> {
    let entry = read_servers(root)
        .into_iter()
        .find(|v| entry_port(v) == Some(port));
    let live = entry.as_ref().and_then(entry_pid).filter(|p| alive(*p));
    let Some(pid) = live else {
        if is_listening(port) {
            eprintln!("preview_server_stop_refused port={port} reason=not_managed");
            return Err(format!("project_server_not_managed: something Freddai did not start is listening on port {port}; stop it where it was started"));
        }
        if entry.is_some() {
            remove_entry(root, port).map_err(|e| format!("project_server_stop_failed: {e}"))?;
        }
        eprintln!("preview_server_stop port={port} result=not_running");
        return Ok(StopOutcome::NotRunning);
    };
    eprintln!("preview_server_stopping port={port} pid={pid}");
    let how = terminate(port, pid).map_err(|e| {
        eprintln!("preview_server_stop_failed port={port} pid={pid} detail={e:?}");
        format!("project_server_stop_failed: {e}")
    })?;
    remove_entry(root, port).map_err(|e| format!("project_server_stop_failed: {e}"))?;
    eprintln!("preview_server_stop port={port} pid={pid} result=stopped via={how}");
    Ok(StopOutcome::Stopped { pid })
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn records_replaces_and_expires() {
        let root = std::env::temp_dir().join(format!("freddai-pg-{}", uuid::Uuid::new_v4()));
        assert!(active(&root).is_empty());
        record(&root, 3000).unwrap();
        record(&root, 5173).unwrap();
        record(&root, 3000).unwrap();
        let mut ports = active(&root);
        ports.sort();
        assert_eq!(ports, vec![3000, 5173]);
        fs::write(file(&root), r#"[{"port":3000,"expires":1}]"#).unwrap();
        assert!(active(&root).is_empty());
        assert!(
            check_port(80).is_err()
                && check_port(COMPANION_PORT as u64).is_err()
                && check_port(70000).is_err()
        );
        assert_eq!(check_port(3000), Ok(3000));
        let _ = fs::remove_dir_all(root);
    }

    fn free_port() -> u16 {
        std::net::TcpListener::bind("127.0.0.1:0")
            .unwrap()
            .local_addr()
            .unwrap()
            .port()
    }

    #[test]
    fn record_share_keeps_command_and_old_files_parse() {
        let root = std::env::temp_dir().join(format!("freddai-pg-{}", uuid::Uuid::new_v4()));
        record_share(&root, 3000, Some("npm run dev"), Some(Path::new("/tmp"))).unwrap();
        record(&root, 4000).unwrap();
        let s = share(&root, 3000).unwrap();
        assert_eq!(
            (s.command.as_deref(), s.cwd.as_deref()),
            (Some("npm run dev"), Some(Path::new("/tmp")))
        );
        assert_eq!(share(&root, 4000).unwrap().command, None);
        record(&root, 3000).unwrap();
        assert_eq!(share(&root, 3000).unwrap().command, None);
        let _ = fs::remove_dir_all(root);
    }

    #[cfg(unix)]
    #[test]
    fn ensure_running_spawns_once_reports_failures() {
        let root = std::env::temp_dir().join(format!("freddai-ps-{}", uuid::Uuid::new_v4()));
        let cwd = std::env::temp_dir().join(format!("freddai-pscwd-{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(&cwd).unwrap();
        let port = free_port();
        record(&root, port).unwrap();
        assert_eq!(
            ensure_running(&root, port, Duration::from_millis(200)),
            ServerState::NoCommand
        );
        record_share(&root, port, Some(&http_cmd(port, "")), Some(&cwd)).unwrap();
        assert_eq!(
            ensure_running(&root, port, Duration::from_secs(20)),
            ServerState::Listening
        );
        let servers = read_servers(&root);
        assert_eq!(servers.len(), 1);
        let pid = entry_pid(&servers[0]).unwrap();
        assert_eq!(
            ensure_running(&root, port, Duration::from_secs(5)),
            ServerState::Listening
        );
        assert_eq!(read_servers(&root).len(), 1);
        unsafe {
            libc::kill(pid as libc::pid_t, libc::SIGKILL);
        }

        let bad = free_port();
        record_share(&root, bad, Some("exit 3"), Some(&cwd)).unwrap();
        match ensure_running(&root, bad, Duration::from_secs(10)) {
            ServerState::Failed { detail, log } => {
                assert!(detail.contains("preview-"), "{detail}");
                assert!(log.is_some());
            }
            other => panic!("{other:?}"),
        }
        record_share(&root, bad, Some("exit 3"), None).unwrap();
        assert!(matches!(
            ensure_running(&root, bad, Duration::from_secs(1)),
            ServerState::Failed { .. }
        ));
        let _ = fs::remove_dir_all(root);
        let _ = fs::remove_dir_all(cwd);
    }

    #[cfg(unix)]
    fn kill_group(pid: u32) {
        unsafe {
            libc::kill(-(pid as libc::pid_t), libc::SIGKILL);
            libc::kill(pid as libc::pid_t, libc::SIGKILL);
        }
    }
    #[cfg(unix)]
    fn setup() -> (PathBuf, PathBuf, u16) {
        let root = std::env::temp_dir().join(format!("freddai-ps-{}", uuid::Uuid::new_v4()));
        let cwd = std::env::temp_dir().join(format!("freddai-pscwd-{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(&cwd).unwrap();
        (root, cwd, free_port())
    }
    #[cfg(unix)]
    // Raw-socket listener instead of `python3 -m http.server`: HTTPServer.server_bind calls
    // socket.getfqdn() between bind() and listen(), and that reverse-DNS lookup of 127.0.0.1
    // hangs for 20s+ on the macOS CI runner (socket bound but never listening). `extra` is
    // just trailing argv that the script ignores; it only makes the command string differ.
    fn http_cmd(port: u16, extra: &str) -> String {
        format!("exec python3 -c 'import socket;s=socket.socket();s.setsockopt(socket.SOL_SOCKET,socket.SO_REUSEADDR,1);s.bind((\"127.0.0.1\",{port}));s.listen(8)\nwhile True: c,_=s.accept(); c.close()' {extra}")
    }
    #[cfg(unix)]
    fn expect_listening(root: &Path, port: u16) {
        let state = ensure_running(root, port, Duration::from_secs(20));
        if state == ServerState::Listening {
            return;
        }
        let sh = |script: &str| -> String {
            std::process::Command::new("sh")
                .args(["-c", script])
                .output()
                .map(|o| {
                    format!(
                        "{}{}",
                        String::from_utf8_lossy(&o.stdout),
                        String::from_utf8_lossy(&o.stderr)
                    )
                })
                .unwrap_or_else(|e| format!("<failed: {e}>"))
        };
        let log = match &state {
            ServerState::Starting { log, .. } => log.clone(),
            ServerState::Failed { log: Some(log), .. } => log.clone(),
            _ => log_path(root, port),
        };
        let log_text = fs::read_to_string(&log).unwrap_or_else(|e| format!("<read error: {e}>"));
        let mut d = format!("expected Listening, got {state:?}\n");
        d += &format!("--- log {} ---\n{log_text}\n", log.display());
        d += &format!("--- SHELL = {:?} ---\n", std::env::var("SHELL"));
        d += &format!(
            "--- python3 ---\n{}\n",
            sh("which python3; python3 --version 2>&1")
        );
        if let ServerState::Starting { pid, .. } = &state {
            d += &format!(
                "--- ps ---\n{}\n",
                sh(&format!(
                    "ps -o pid,ppid,pgid,stat,etime,command -p {pid} 2>&1"
                ))
            );
            d += &format!(
                "--- pgrep http.server ---\n{}\n",
                sh("pgrep -fl 'http.server' 2>&1")
            );
        }
        d += &format!(
            "--- lsof port {port} ---\n{}\n",
            sh(&format!("lsof -nP -iTCP:{port} 2>&1"))
        );
        d += &format!("--- servers file ---\n{:?}\n", read_servers(root));
        panic!("{d}");
    }

    fn write_entry(root: &Path, port: u16, pid: u32, started: u64) {
        fs::create_dir_all(root.join("companion")).unwrap();
        write_servers(
            root,
            &[json!({"port": port, "pid": pid, "command": "x", "cwd": "/tmp", "started": started})],
        )
        .unwrap();
    }

    #[cfg(unix)]
    #[test]
    fn dead_entry_respawns_immediately() {
        let (root, cwd, port) = setup();
        let mut dead = std::process::Command::new("true").spawn().unwrap();
        let dead_pid = dead.id();
        dead.wait().unwrap();
        write_entry(&root, port, dead_pid, now());
        record_share(&root, port, Some(&http_cmd(port, "")), Some(&cwd)).unwrap();
        expect_listening(&root, port);
        let servers = read_servers(&root);
        let pid = entry_pid(&servers[0]).unwrap();
        assert_ne!(pid, dead_pid);
        kill_group(pid);
        let _ = fs::remove_dir_all(root);
        let _ = fs::remove_dir_all(cwd);
    }

    #[cfg(unix)]
    #[test]
    fn stale_alive_entry_respawns_without_killing_old_pid() {
        let (root, cwd, port) = setup();
        let mut sleeper = std::process::Command::new("sleep")
            .arg("300")
            .spawn()
            .unwrap();
        write_entry(&root, port, sleeper.id(), now() - 300);
        record_share(&root, port, Some(&http_cmd(port, "")), Some(&cwd)).unwrap();
        expect_listening(&root, port);
        let pid = entry_pid(&read_servers(&root)[0]).unwrap();
        assert_ne!(pid, sleeper.id());
        assert!(
            unsafe { libc::kill(sleeper.id() as libc::pid_t, 0) } == 0,
            "stale pid must not be killed"
        );
        kill_group(pid);
        let _ = sleeper.kill();
        let _ = sleeper.wait();
        let _ = fs::remove_dir_all(root);
        let _ = fs::remove_dir_all(cwd);
    }

    #[cfg(unix)]
    #[test]
    fn stop_kills_a_managed_server_and_frees_the_port() {
        let (root, cwd, port) = setup();
        assert_eq!(status(&root, port), ServerStatus::Stopped);
        assert_eq!(
            stop(&root, port),
            Ok(StopOutcome::NotRunning),
            "nothing running is a no-op"
        );
        assert_eq!(
            start_command(
                &root,
                port,
                &http_cmd(port, ""),
                &cwd,
                Duration::from_secs(20)
            ),
            ServerState::Listening
        );
        let pid = entry_pid(&read_servers(&root)[0]).unwrap();
        assert_eq!(
            status(&root, port),
            ServerStatus::Running {
                managed: true,
                pid: Some(pid)
            }
        );
        let stopped = stop(&root, port);
        if stopped.is_err() {
            kill_group(pid);
        }
        assert_eq!(stopped, Ok(StopOutcome::Stopped { pid }));
        assert!(!is_listening(port) && !alive(pid));
        assert!(read_servers(&root).is_empty());
        assert_eq!(status(&root, port), ServerStatus::Stopped);
        let _ = fs::remove_dir_all(root);
        let _ = fs::remove_dir_all(cwd);
    }

    #[cfg(unix)]
    #[test]
    fn stop_refuses_an_unmanaged_listener() {
        let (root, _cwd, _) = setup();
        let l = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let port = l.local_addr().unwrap().port();
        assert_eq!(
            status(&root, port),
            ServerStatus::Running {
                managed: false,
                pid: None
            }
        );
        let e = stop(&root, port).unwrap_err();
        assert!(e.starts_with("project_server_not_managed:"), "{e}");
        assert!(is_listening(port), "never killed");
        let _ = fs::remove_dir_all(root);
    }

    #[cfg(unix)]
    #[test]
    fn status_reports_starting_and_failed() {
        let (root, cwd, port) = setup();
        // Never listens: the group stays alive, so it is "starting".
        assert!(matches!(
            start_command(
                &root,
                port,
                "exec sleep 30",
                &cwd,
                Duration::from_millis(300)
            ),
            ServerState::Starting { .. }
        ));
        let pid = entry_pid(&read_servers(&root)[0]).unwrap();
        assert!(matches!(status(&root, port), ServerStatus::Starting { pid: p, .. } if p == pid));
        assert_eq!(stop(&root, port), Ok(StopOutcome::Stopped { pid }));
        kill_group(pid);
        let bad = free_port();
        match start_command(
            &root,
            bad,
            "echo boom-on-start; exit 3",
            &cwd,
            Duration::from_secs(10),
        ) {
            ServerState::Failed { detail, .. } => {
                assert!(detail.contains("boom-on-start"), "{detail}")
            }
            other => panic!("{other:?}"),
        }
        match status(&root, bad) {
            ServerStatus::Failed { detail, log } => {
                assert!(detail.contains("boom-on-start"), "{detail}");
                assert_eq!(log, log_path(&root, bad));
            }
            other => panic!("{other:?}"),
        }
        assert_eq!(stop(&root, bad), Ok(StopOutcome::NotRunning));
        assert_eq!(
            status(&root, bad),
            ServerStatus::Stopped,
            "stop clears a failed entry"
        );
        let _ = fs::remove_dir_all(root);
        let _ = fs::remove_dir_all(cwd);
    }

    #[cfg(unix)]
    #[test]
    fn changed_command_replaces_the_running_server() {
        let (root, cwd, port) = setup();
        record_share(&root, port, Some(&http_cmd(port, "")), Some(&cwd)).unwrap();
        expect_listening(&root, port);
        let old = entry_pid(&read_servers(&root)[0]).unwrap();
        record_share(
            &root,
            port,
            Some(&http_cmd(port, &format!("--directory {}", cwd.display()))),
            Some(&cwd),
        )
        .unwrap();
        expect_listening(&root, port);
        let new = entry_pid(&read_servers(&root)[0]).unwrap();
        assert_ne!(old, new);
        for _ in 0..30 {
            if !alive(old) {
                break;
            }
            std::thread::sleep(Duration::from_millis(100));
        }
        assert!(!alive(old), "old server must be gone");
        assert!(is_listening(port));
        kill_group(new);
        let _ = fs::remove_dir_all(root);
        let _ = fs::remove_dir_all(cwd);
    }
}
