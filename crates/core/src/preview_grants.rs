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
/// Shares recorded with a start command (a managed dev server) live 30 days; `touch` refreshes them.
pub const MANAGED_TTL_SECS: u64 = 30 * 24 * 3600;
/// Most live managed servers at once; starting another is refused (`preview_limit`), never evicting.
pub const MAX_MANAGED: usize = 8;
/// Companion HTTPS listener; never shareable.
pub const COMPANION_PORT: u16 = 49744;

fn file(root: &Path) -> PathBuf {
    root.join("companion").join("preview-grants.json")
}
pub(crate) fn now() -> u64 {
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
pub(crate) fn with_lock<T>(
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

pub(crate) fn write_atomic(path: &Path, body: &str) -> Result<(), String> {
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
        let ttl = if command.is_some() {
            MANAGED_TTL_SECS
        } else {
            TTL_SECS
        };
        entries.push(Share {
            port,
            expires: now + ttl,
            command: command.map(str::to_string),
            cwd: cwd.map(Path::to_path_buf),
        });
        write_shares(root, &entries).map_err(|e| format!("Cannot record preview share: {e}"))
    })?;
    event(
        root,
        "share",
        json!({"port": port, "command": command, "cwd": cwd.map(|c| c.to_string_lossy().to_string())}),
    );
    touch(root, port);
    Ok(())
}

fn write_shares(root: &Path, entries: &[Share]) -> Result<(), String> {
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
    write_atomic(&file(root), &body)
}

/// Extends a managed share (one with a command) to a fresh `MANAGED_TTL_SECS`; rewrites the file at
/// most about hourly.
fn touch_share(root: &Path, port: u16) {
    let result = with_lock(root, "preview-grants.lock", || {
        let now = now();
        let mut entries = read(root, now);
        let Some(s) = entries
            .iter_mut()
            .find(|s| s.port == port && s.command.is_some())
        else {
            return Ok(());
        };
        if s.expires > now + MANAGED_TTL_SECS - 3600 {
            return Ok(());
        }
        s.expires = now + MANAGED_TTL_SECS;
        write_shares(root, &entries)
    });
    if let Err(e) = result {
        eprintln!("ev=preview.touch_failed port={port} error={e:?}");
    }
}

/// Marks the server for `port` as just used: refreshes the registry `last_used` (idle shutdown clock)
/// and extends a managed share's expiry.
pub fn touch(root: &Path, port: u16) {
    touch_share(root, port);
    let result = with_lock(root, "preview-servers.lock", || {
        let mut entries = read_servers(root);
        let now = now();
        let Some(e) = entries.iter_mut().find(|v| entry_port(v) == Some(port)) else {
            return Ok(());
        };
        if now.saturating_sub(e["last_used"].as_u64().unwrap_or(0)) < 30 {
            return Ok(());
        }
        e["last_used"] = json!(now);
        write_servers(root, &entries)
    });
    if let Err(e) = result {
        eprintln!("ev=preview.touch_failed port={port} error={e:?}");
    }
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

pub(crate) fn read_servers(root: &Path) -> Vec<Value> {
    let Ok(text) = fs::read_to_string(servers_file(root)) else {
        return vec![];
    };
    match serde_json::from_str::<Value>(&text) {
        Ok(Value::Array(a)) => a,
        _ => vec![],
    }
}
pub(crate) fn write_servers(root: &Path, entries: &[Value]) -> Result<(), String> {
    write_atomic(
        &servers_file(root),
        &Value::Array(entries.to_vec()).to_string(),
    )
}
pub(crate) fn entry_port(v: &Value) -> Option<u16> {
    u16::try_from(v["port"].as_u64()?).ok()
}
pub(crate) fn entry_pid(v: &Value) -> Option<u32> {
    u32::try_from(v["pid"].as_u64()?).ok()
}

/// True while the process group we created for `pid` (setsid makes pgid == pid) has any member.
#[cfg(unix)]
pub(crate) fn alive(pid: u32) -> bool {
    pid > 1 && unsafe { libc::kill(-(pid as libc::pid_t), 0) } == 0
}
#[cfg(not(unix))]
pub(crate) fn alive(_pid: u32) -> bool {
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

// ---- lifecycle events ----

const EVENTS_MAX_BYTES: u64 = 1024 * 1024;

fn events_file(root: &Path) -> PathBuf {
    root.join("companion").join("preview-events.log")
}

/// Appends one JSON line (`ts`, `event`, then `fields`) to `companion/preview-events.log`; the file is
/// rotated to `preview-events.log.1` past 1 MB. Failures are logged, never raised.
pub fn event(root: &Path, name: &str, fields: Value) {
    let mut obj = serde_json::Map::new();
    obj.insert("ts".into(), json!(now()));
    obj.insert("event".into(), json!(name));
    if let Value::Object(m) = fields {
        for (k, v) in m {
            if !v.is_null() {
                obj.insert(k, v);
            }
        }
    }
    let line = format!("{}\n", Value::Object(obj));
    let path = events_file(root);
    let result = with_lock(root, "preview-events.lock", || {
        if fs::metadata(&path).is_ok_and(|m| m.len() > EVENTS_MAX_BYTES) {
            let _ = fs::rename(&path, path.with_extension("log.1"));
        }
        let mut options = fs::OpenOptions::new();
        options.create(true).append(true);
        #[cfg(unix)]
        options.mode(0o600);
        options
            .open(&path)
            .and_then(|mut f| f.write_all(line.as_bytes()))
            .map_err(|e| format!("cannot write {}: {e}", path.display()))
    });
    if let Err(e) = result {
        eprintln!("ev=preview.event_write_failed name={name} error={e:?}");
    }
}

// ---- supervisor registration ----

type SupervisorCommand = (PathBuf, Vec<String>);
static SUPERVISOR: std::sync::RwLock<Option<SupervisorCommand>> = std::sync::RwLock::new(None);

/// Registers the executable (and leading args) that `spawn` launches as the per-preview supervisor,
/// invoked as `<exe> <args...> <root> <port> <cwd> <command>`. Binaries that link this crate call it
/// at the top of `main`, after `preview_supervisor::maybe_run_from_argv()`.
pub fn set_supervisor(exe: PathBuf, args: Vec<String>) {
    *SUPERVISOR.write().unwrap_or_else(|e| e.into_inner()) = Some((exe, args));
}

/// `FREDDAI_PREVIEW_SUPERVISOR` (an exe taking `<root> <port> <cwd> <command>`) wins over `set_supervisor`.
fn supervisor_command() -> Option<SupervisorCommand> {
    if let Some(p) = std::env::var_os("FREDDAI_PREVIEW_SUPERVISOR").filter(|p| !p.is_empty()) {
        return Some((PathBuf::from(p), vec![]));
    }
    SUPERVISOR.read().unwrap_or_else(|e| e.into_inner()).clone()
}

// ---- port ownership ----

#[derive(Debug, Clone, PartialEq)]
pub enum PortOwner {
    /// Nothing listens on the port.
    Free,
    /// A listener inside the session of a live registry server (its supervisor/shell is the session leader).
    Managed { pid: u32 },
    /// Something Freddai did not start.
    Foreign {
        pid: Option<u32>,
        command: Option<String>,
    },
}

fn lsof_path() -> &'static str {
    if Path::new("/usr/sbin/lsof").exists() {
        "/usr/sbin/lsof"
    } else {
        "lsof"
    }
}

/// Listening (pid, command) pairs on `port`, or None when lsof cannot be run.
fn lsof_listeners(port: u16) -> Option<Vec<(u32, Option<String>)>> {
    let out = std::process::Command::new(lsof_path())
        .args(["-nP", &format!("-iTCP:{port}"), "-sTCP:LISTEN", "-Fpc"])
        .stdin(std::process::Stdio::null())
        .stderr(std::process::Stdio::null())
        .output()
        .ok()?;
    // lsof exits 1 when nothing matches; anything else with no output is a real failure.
    if !out.status.success() && out.status.code() != Some(1) {
        return None;
    }
    let text = String::from_utf8_lossy(&out.stdout);
    let mut found: Vec<(u32, Option<String>)> = vec![];
    for line in text.lines() {
        if let Some(p) = line.strip_prefix('p') {
            if let Ok(pid) = p.parse::<u32>() {
                found.push((pid, None));
            }
        } else if let Some(c) = line.strip_prefix('c') {
            if let Some(last) = found.last_mut() {
                last.1 = Some(c.to_string());
            }
        }
    }
    Some(found)
}

#[cfg(unix)]
fn session_of(pid: u32) -> Option<u32> {
    let sid = unsafe { libc::getsid(pid as libc::pid_t) };
    (sid > 0).then_some(sid as u32)
}
#[cfg(not(unix))]
fn session_of(_: u32) -> Option<u32> {
    None
}

/// Who owns the listener on `port`: nobody, a server Freddai started (its supervisor/shell is the
/// session leader of the listening process), or something else.
pub fn port_owner(root: &Path, port: u16) -> PortOwner {
    let registry_pid = read_servers(root)
        .into_iter()
        .find(|v| entry_port(v) == Some(port))
        .as_ref()
        .and_then(entry_pid)
        .filter(|p| alive(*p));
    let fallback = || {
        if !is_listening(port) {
            PortOwner::Free
        } else if let Some(pid) = registry_pid {
            PortOwner::Managed { pid }
        } else {
            PortOwner::Foreign {
                pid: None,
                command: None,
            }
        }
    };
    match lsof_listeners(port) {
        Some(listeners) if !listeners.is_empty() => {
            if let Some(rp) = registry_pid {
                if listeners.iter().any(|(p, _)| session_of(*p) == Some(rp)) {
                    return PortOwner::Managed { pid: rp };
                }
            }
            let (pid, command) = listeners[0].clone();
            PortOwner::Foreign {
                pid: Some(pid),
                command,
            }
        }
        Some(_) => fallback(),
        None => {
            static WARNED: std::sync::atomic::AtomicBool =
                std::sync::atomic::AtomicBool::new(false);
            if !WARNED.swap(true, std::sync::atomic::Ordering::Relaxed) {
                eprintln!("ev=preview.owner_unknown reason=lsof_unavailable port={port}");
            }
            fallback()
        }
    }
}

fn conflict_detail(port: u16, pid: Option<u32>, command: Option<&str>) -> String {
    let who = match (pid, command) {
        (Some(p), Some(c)) => format!("pid {p} ({c})"),
        (Some(p), None) => format!("pid {p}"),
        (None, Some(c)) => format!("an unknown pid ({c})"),
        (None, None) => "an unknown process".to_string(),
    };
    format!("preview_port_in_use: port {port} is used by {who}, which Freddai did not start. Choose another port or stop that process yourself.")
}

// ---- stable per-project port allocation ----

fn fnv1a(key: &str) -> u64 {
    let mut h: u64 = 0xcbf29ce484222325;
    for b in key.as_bytes() {
        h ^= *b as u64;
        h = h.wrapping_mul(0x100000001b3);
    }
    h
}

/// A stable port in 4300..=4899 for `key` (a project), remembered in `companion/preview-ports.json`.
/// A known key keeps its port while the port is free or ours; otherwise the first free port walking
/// forward from a hash of the key is chosen. Never 4388, never a port assigned to another key.
pub fn allocate_port(root: &Path, key: &str) -> Result<u16, String> {
    with_lock(root, "preview-ports.lock", || {
        let path = root.join("companion").join("preview-ports.json");
        let mut map: serde_json::Map<String, Value> = fs::read_to_string(&path)
            .ok()
            .and_then(|t| serde_json::from_str::<Value>(&t).ok())
            .and_then(|v| match v {
                Value::Object(m) => Some(m),
                _ => None,
            })
            .unwrap_or_default();
        let taken_by_other = |map: &serde_json::Map<String, Value>, p: u16| {
            map.iter()
                .any(|(k, v)| k != key && v.as_u64() == Some(p as u64))
        };
        let acceptable = |p: u16| {
            p != 4388
                && check_port(p as u64).is_ok()
                && matches!(
                    port_owner(root, p),
                    PortOwner::Free | PortOwner::Managed { .. }
                )
        };
        if let Some(p) = map
            .get(key)
            .and_then(Value::as_u64)
            .and_then(|p| u16::try_from(p).ok())
        {
            if !taken_by_other(&map, p) && acceptable(p) {
                return Ok(p);
            }
        }
        let start = (fnv1a(key) % 600) as u16;
        for i in 0..600u16 {
            let p = 4300 + (start + i) % 600;
            if p == 4388 || check_port(p as u64).is_err() || taken_by_other(&map, p) {
                continue;
            }
            if !matches!(port_owner(root, p), PortOwner::Free) {
                continue;
            }
            map.insert(key.to_string(), json!(p));
            write_atomic(&path, &Value::Object(map).to_string())?;
            return Ok(p);
        }
        Err("preview_no_free_port: no free port in 4300-4899".into())
    })
}

// ---- registry helpers ----

/// Records that the registry server for `port` was seen listening (so a later exit is not a start failure).
fn mark_listened(root: &Path, port: u16, pid: u32) {
    let mut newly = false;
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
        newly = true;
        write_servers(root, &entries)
    });
    if let Err(e) = result {
        eprintln!("preview_server_registry_write_failed port={port} pid={pid} error={e:?}");
    }
    if newly {
        event(root, "listening", json!({"port": port, "pid": pid}));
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

/// "exit status 3" / "killed by signal 9" from a registry `last_exit` object.
pub(crate) fn describe_exit(last_exit: &Value) -> String {
    if let Some(sig) = last_exit["signal"].as_i64() {
        format!("killed by signal {sig}")
    } else if let Some(code) = last_exit["status"].as_i64() {
        format!("exit status {code}")
    } else {
        "exited".to_string()
    }
}

/// Failure text for an entry: the supervisor's failure note (when it gave up) or last exit, then the log tail.
fn failure_detail(e: &Value, log: &Path) -> String {
    let head = if let Some(d) = e["failed"]["detail"].as_str() {
        Some(d.to_string())
    } else if !e["last_exit"].is_null() {
        Some(format!(
            "the server exited before listening ({})",
            describe_exit(&e["last_exit"])
        ))
    } else {
        None
    };
    match head {
        Some(h) => format!("{h}\n{}", log_tail(log, 20)),
        None => log_tail(log, 20),
    }
}

/// Extra registry facts for status displays (additive): supervised, restarts, last_exit, last_used, failed.
pub fn server_info(root: &Path, port: u16) -> Option<Value> {
    let e = read_servers(root)
        .into_iter()
        .find(|v| entry_port(v) == Some(port))?;
    let mut info = json!({
        "supervised": e["supervised"] == true,
        "restarts": e["restarts"].as_u64().unwrap_or(0),
    });
    for k in ["last_exit", "last_used", "failed"] {
        if !e[k].is_null() {
            info[k] = e[k].clone();
        }
    }
    Some(info)
}

/// The login shell invocation for a preview command: a GUI app inherits a bare PATH, so `npm`/`node` from
/// nvm, volta or fnm only resolve after the shell's startup files ran. `-l` covers .zprofile/.bash_profile;
/// nvm is usually initialised in ~/.zshrc, which a non-interactive login zsh skips, so source it
/// explicitly. No `-i`: an interactive shell with null stdin and no tty would stop on job-control/tty setup.
pub(crate) fn shell_invocation(command: &str) -> (String, String) {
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
    (shell, script)
}

/// Drops agent-session env noise and sets the preview env.
pub(crate) fn apply_child_env(cmd: &mut std::process::Command, port: u16) {
    for (k, _) in std::env::vars_os() {
        let name = k.to_string_lossy();
        if name.starts_with("CLAUDE_CODE_")
            || name.starts_with("CODEX_")
            || name.starts_with("CLAUDECODE")
        {
            cmd.env_remove(&k);
        }
    }
    cmd.env("PORT", port.to_string())
        .env("FREDDAI_PREVIEW", "1");
}

#[cfg(unix)]
fn spawn(
    root: &Path,
    port: u16,
    command: &str,
    cwd: &Path,
) -> Result<(u32, PathBuf, bool), String> {
    use std::os::unix::process::CommandExt;
    let log = log_path(root, port);
    // Append mode: the supervisor and its children all write here; the supervisor truncates it when too big.
    let mut options = fs::OpenOptions::new();
    options.create(true).append(true);
    options.mode(0o600);
    let out = options
        .open(&log)
        .map_err(|e| format!("cannot open log {}: {e}", log.display()))?;
    out.set_len(0)
        .map_err(|e| format!("cannot reset log {}: {e}", log.display()))?;
    let err = out
        .try_clone()
        .map_err(|e| format!("cannot open log {}: {e}", log.display()))?;
    let supervisor = supervisor_command();
    let supervised = supervisor.is_some();
    let mut cmd = match supervisor {
        Some((exe, args)) => {
            let mut c = std::process::Command::new(exe);
            c.args(args)
                .arg(root)
                .arg(port.to_string())
                .arg(cwd)
                .arg(command);
            c
        }
        None => {
            eprintln!(
                "ev=preview.unsupervised port={port} reason=no_supervisor_registered cwd={}",
                cwd.display()
            );
            let (shell, script) = shell_invocation(command);
            let mut c = std::process::Command::new(shell);
            c.arg("-lc").arg(script);
            apply_child_env(&mut c, port);
            c
        }
    };
    cmd.current_dir(cwd)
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
    Ok((pid, log, supervised))
}
#[cfg(not(unix))]
fn spawn(_: &Path, _: u16, _: &str, _: &Path) -> Result<(u32, PathBuf, bool), String> {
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

fn max_managed() -> usize {
    std::env::var("FREDDAI_PREVIEW_MAX")
        .ok()
        .and_then(|v| v.parse::<usize>().ok())
        .filter(|n| *n > 0)
        .unwrap_or(MAX_MANAGED)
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

/// The `last_exit` of the registry entry (port, pid) when it never listened.
fn crashed_before_listening(root: &Path, port: u16, pid: u32) -> Option<Value> {
    read_servers(root)
        .into_iter()
        .find(|v| entry_port(v) == Some(port) && entry_pid(v) == Some(pid))
        .filter(|e| e["listened"] != true && !e["last_exit"].is_null())
        .map(|e| e["last_exit"].clone())
}

fn ensure(
    root: &Path,
    port: u16,
    launch: Option<(String, PathBuf)>,
    wait: Duration,
) -> ServerState {
    let started_at = Instant::now();
    touch_share(root, port);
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
            match (&existing, live_pid) {
                (Some(e), Some(pid)) => {
                    let changed = wanted.as_ref().is_ok_and(|(c, d)| {
                        e["command"].as_str() != Some(c.as_str())
                            || e["cwd"].as_str().map(PathBuf::from).as_ref() != Some(d)
                    });
                    if !changed {
                        let mut became_listened = false;
                        if let Some(entry) =
                            entries.iter_mut().find(|v| entry_port(v) == Some(port))
                        {
                            if entry["listened"] != true {
                                entry["listened"] = json!(true);
                                became_listened = true;
                            }
                            entry["last_used"] = json!(now());
                        }
                        write_servers(root, &entries)?;
                        if became_listened {
                            event(root, "listening", json!({"port": port, "pid": pid}));
                        }
                        return Ok(Plan::Listening);
                    }
                    event(
                        root,
                        "stop",
                        json!({"port": port, "pid": pid, "who": "replace"}),
                    );
                    if let Err(detail) = replace_server(port, pid) {
                        return Ok(Plan::Done(failed(port, detail, Some(log))));
                    }
                    entries.retain(|v| entry_port(v) != Some(port));
                    write_servers(root, &entries)?;
                }
                _ => {
                    // Nothing live from the registry owns this listener.
                    if existing.is_some() {
                        entries.retain(|v| entry_port(v) != Some(port));
                        write_servers(root, &entries)?;
                    }
                    // Grant-only flow (no command to run): the agent's own server is the share.
                    let Ok((c, d)) = &wanted else {
                        return Ok(Plan::Listening);
                    };
                    match port_owner(root, port) {
                        PortOwner::Free => {} // the listener went away meanwhile: start ours
                        PortOwner::Managed { .. } => return Ok(Plan::Listening),
                        PortOwner::Foreign {
                            pid,
                            command: foreign,
                        } => {
                            let detail = conflict_detail(port, pid, foreign.as_deref());
                            event(
                                root,
                                "conflict",
                                json!({"port": port, "foreign_pid": pid, "foreign_command": foreign, "command": c, "cwd": d.to_string_lossy()}),
                            );
                            return Ok(Plan::Done(failed(port, detail, None)));
                        }
                    }
                }
            }
        } else if let Some(e) = &existing {
            if let Some(pid) = live_pid {
                let supervised_listened = e["supervised"] == true && e["listened"] == true;
                if entry_age(e) <= 120 || supervised_listened {
                    // Still starting, or a supervisor is restarting a server that did listen before.
                    return Ok(Plan::Wait(pid, log));
                }
                eprintln!(
                    "preview_server_stale port={port} pid={pid} age_s={}",
                    entry_age(e)
                );
                event(
                    root,
                    "stop",
                    json!({"port": port, "pid": pid, "who": "stale"}),
                );
                // Alive but never listened for too long: stop its whole group before respawning.
                if let Err(detail) = terminate(port, pid) {
                    return Ok(Plan::Done(failed(port, detail, Some(log))));
                }
            }
            // Dead pid (or just terminated): drop the entry, clearing any failed mark.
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
        // Bound: prune dead entries that ended cleanly, then count the live ones on other ports.
        let before = entries.len();
        entries.retain(|v| {
            entry_port(v) == Some(port)
                || entry_pid(v).is_some_and(alive)
                || v["listened"] != true
                || v["failed"].is_object()
        });
        if entries.len() != before {
            write_servers(root, &entries)?;
        }
        let live_ports: Vec<u16> = entries
            .iter()
            .filter(|v| entry_port(v) != Some(port) && entry_pid(v).is_some_and(alive))
            .filter_map(entry_port)
            .collect();
        let max = max_managed();
        if live_ports.len() >= max {
            let ports = live_ports
                .iter()
                .map(u16::to_string)
                .collect::<Vec<_>>()
                .join(", ");
            event(
                root,
                "limit",
                json!({"port": port, "max": max, "ports": live_ports, "command": command, "cwd": cwd.to_string_lossy()}),
            );
            return Ok(Plan::Done(failed(
                port,
                format!("preview_limit: {max} previews are already running (ports {ports}). Stop one first."),
                None,
            )));
        }
        match spawn(root, port, &command, &cwd) {
            Ok((pid, log, supervised)) => {
                eprintln!(
                    "preview_server_spawned port={port} pid={pid} supervised={supervised} cwd={} command={command}",
                    cwd.display()
                );
                entries.push(json!({"port": port, "pid": pid, "command": command, "cwd": cwd.to_string_lossy(), "started": now(), "last_used": now(), "restarts": 0, "supervised": supervised}));
                write_servers(root, &entries)?;
                event(
                    root,
                    "start",
                    json!({"port": port, "pid": pid, "command": command, "cwd": cwd.to_string_lossy(), "supervised": supervised}),
                );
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
            // The registry entry stays (never seen listening, or marked failed) so `status` reports it.
            let detail = read_servers(root)
                .into_iter()
                .find(|v| entry_port(v) == Some(port) && entry_pid(v) == Some(pid))
                .map(|e| failure_detail(&e, &log))
                .unwrap_or_else(|| log_tail(&log, 20));
            return failed(
                port,
                format!("exited before listening; see {}\n{detail}", log.display()),
                Some(log),
            );
        }
        if let Some(exit) = crashed_before_listening(root, port, pid) {
            // The supervisor keeps retrying, but the server already died once before ever listening.
            return failed(
                port,
                format!(
                    "exited before listening ({}); see {}\n{}",
                    describe_exit(&exit),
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
        // A server that died before it ever listened is a failure even while its supervisor retries.
        if let Some(e) = entry
            .as_ref()
            .filter(|e| e["listened"] != true && !e["last_exit"].is_null())
        {
            return ServerStatus::Failed {
                detail: failure_detail(e, &log),
                log,
            };
        }
        return ServerStatus::Starting { pid, log };
    }
    match entry {
        Some(e) if e["listened"] != true || e["failed"].is_object() => ServerStatus::Failed {
            detail: failure_detail(&e, &log),
            log,
        },
        _ => ServerStatus::Stopped,
    }
}

/// Ports of registry servers whose process group is still alive, ascending.
pub fn managed_ports(root: &Path) -> Vec<u16> {
    let mut ports: Vec<u16> = read_servers(root)
        .iter()
        .filter(|v| entry_pid(v).is_some_and(alive))
        .filter_map(entry_port)
        .collect();
    ports.sort_unstable();
    ports
}

/// Stops the server Freddai started on `port`. Refuses (`project_server_not_managed:`) to touch a listener
/// that is not a live registry server; a port with nothing running is a no-op.
pub fn stop(root: &Path, port: u16) -> Result<StopOutcome, String> {
    stop_as(root, port, "explicit")
}
/// [`stop`], recording `who` (for example "agent") in the `stop` event.
pub fn stop_as(root: &Path, port: u16, who: &str) -> Result<StopOutcome, String> {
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
    event(
        root,
        "stop",
        json!({"port": port, "pid": pid, "who": who}),
    );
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
    fn stale_alive_entry_group_is_terminated_before_respawn() {
        use std::os::unix::process::CommandExt;
        let (root, cwd, port) = setup();
        // A group leader (like a server we spawned) that never listens.
        let mut sleeper = unsafe {
            std::process::Command::new("sleep")
                .arg("300")
                .pre_exec(|| {
                    libc::setsid();
                    Ok(())
                })
                .spawn()
                .unwrap()
        };
        let old = sleeper.id();
        write_entry(&root, port, old, now() - 300);
        assert!(alive(old));
        record_share(&root, port, Some(&http_cmd(port, "")), Some(&cwd)).unwrap();
        expect_listening(&root, port);
        let pid = entry_pid(&read_servers(&root)[0]).unwrap();
        assert_ne!(pid, old);
        // Deliberate change: the stale never-listened group is now terminated, not left running.
        let status = sleeper.wait().unwrap();
        assert!(!alive(old), "stale group must be terminated: {status:?}");
        kill_group(pid);
        let _ = sleeper.kill();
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
