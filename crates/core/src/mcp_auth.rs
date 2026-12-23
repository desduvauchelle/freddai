//! Sign-in status and browser sign-in for HTTP/SSE MCP servers configured in an agent profile.
//!
//! Freddai does not implement OAuth. Status comes from the agent CLI itself (`codex mcp list --json`,
//! `claude mcp get <name>`) and sign-in runs the CLI's own `mcp login <name>` under the same account
//! profile the agent uses (via `runtime::command`), which opens the browser and runs its own callback
//! listener. Tokens are never read or written here.
//!
//! Observed output (codex-cli 0.177.4, Claude Code 2.1.329):
//! - codex: `auth_status` is `unsupported` (stdio / disabled), `not_logged_in`, `bearer_token`, or the
//!   logged-in value (`o_auth`).
//! - claude `mcp get`: `  Status: ! Needs authentication`, `  Status: ✘ Failed to connect` + `  Issue: ...`,
//!   `  Status: ✓ Connected`.
//! - `codex mcp login` prints the authorize URL on stdout and waits for the callback without a TTY.
//!   `claude mcp login` refuses to run without a TTY, so it is started under a pseudo-terminal.

use crate::runtime::Account;
use serde::Serialize;
use serde_json::Value;
use std::io::Read;
use std::path::Path;
use std::process::{Command, Stdio};
use std::time::{Duration, Instant};

const STATUS_TIMEOUT: Duration = Duration::from_secs(20);

#[derive(Clone, Debug, PartialEq, Serialize)]
pub struct McpStatus {
    /// `connected`, `needs_auth`, `not_applicable`, `error` or `unknown`.
    pub state: String,
    pub message: Option<String>,
}

impl McpStatus {
    fn new(state: &str, message: Option<String>) -> Self {
        Self {
            state: state.into(),
            message,
        }
    }
}

fn truncate(s: &str, max: usize) -> String {
    let s = s.trim();
    if s.chars().count() <= max {
        s.to_string()
    } else {
        format!("{}…", s.chars().take(max).collect::<String>())
    }
}

/// Status of server `name` from `codex mcp list --json` output.
pub fn parse_codex_list(json: &str, name: &str) -> McpStatus {
    let Ok(v) = serde_json::from_str::<Value>(json) else {
        return McpStatus::new(
            "unknown",
            Some(format!("Unreadable codex output: {}", truncate(json, 200))),
        );
    };
    let Some(entry) = v
        .as_array()
        .and_then(|a| a.iter().find(|e| e["name"] == name))
    else {
        return McpStatus::new(
            "error",
            Some(format!("Codex does not list a server named \"{name}\".")),
        );
    };
    match entry["auth_status"].as_str() {
        Some("not_logged_in") => McpStatus::new("needs_auth", None),
        Some("o_auth") | Some("oauth") | Some("logged_in") => McpStatus::new("connected", None),
        Some("unsupported") | Some("bearer_token") => McpStatus::new("not_applicable", None),
        Some(other) => McpStatus::new(
            "unknown",
            Some(format!("auth_status: {}", truncate(other, 80))),
        ),
        None => McpStatus::new("unknown", Some("auth_status missing".into())),
    }
}

/// Status from `claude mcp get <name>` output (`success` is the exit status).
pub fn parse_claude_get(text: &str, success: bool) -> McpStatus {
    let line_after = |label: &str| {
        text.lines()
            .find_map(|l| l.trim().strip_prefix(label).map(|r| r.trim().to_string()))
    };
    let Some(status) = line_after("Status:") else {
        let msg = truncate(text, 300);
        return if success {
            McpStatus::new("unknown", Some(msg))
        } else {
            McpStatus::new("error", Some(msg))
        };
    };
    let lower = status.to_lowercase();
    if lower.contains("needs authentication") {
        McpStatus::new("needs_auth", None)
    } else if lower.contains("failed") {
        let issue = line_after("Issue:").unwrap_or(status);
        McpStatus::new("error", Some(truncate(&issue, 300)))
    } else if lower.contains("connected") {
        McpStatus::new("connected", None)
    } else {
        McpStatus::new("unknown", Some(truncate(&status, 200)))
    }
}

struct Captured {
    success: bool,
    stdout: String,
    stderr: String,
    code: Option<i32>,
}

fn capture(mut cmd: Command, timeout: Duration) -> Result<Captured, String> {
    cmd.stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    #[cfg(windows)]
    let (mut child, _job) = crate::windows_process::spawn(&mut cmd).map_err(|e| e.to_string())?;
    #[cfg(not(windows))]
    let mut child = cmd.spawn().map_err(|e| e.to_string())?;
    let read = |s: Option<Box<dyn Read + Send>>| {
        std::thread::spawn(move || {
            let mut out = String::new();
            if let Some(mut s) = s {
                let mut bytes = Vec::new();
                let _ = s.read_to_end(&mut bytes);
                out = String::from_utf8_lossy(&bytes).into_owned();
            }
            out
        })
    };
    let out = read(child.stdout.take().map(|s| Box::new(s) as _));
    let err = read(child.stderr.take().map(|s| Box::new(s) as _));
    let deadline = Instant::now() + timeout;
    let status = loop {
        match child.try_wait().map_err(|e| e.to_string())? {
            Some(s) => break s,
            None if Instant::now() >= deadline => {
                #[cfg(unix)]
                unsafe {
                    libc::kill(-(child.id() as i32), libc::SIGKILL);
                }
                let _ = child.kill();
                let _ = child.wait();
                return Err(format!("timed out after {}s", timeout.as_secs()));
            }
            None => std::thread::sleep(Duration::from_millis(25)),
        }
    };
    Ok(Captured {
        success: status.success(),
        code: status.code(),
        stdout: out.join().unwrap_or_default(),
        stderr: err.join().unwrap_or_default(),
    })
}

fn valid_name(name: &str) -> Result<(), String> {
    if name.trim().is_empty() || name.starts_with('-') || name.contains(['\n', '\r', '\0']) {
        return Err(format!("Invalid MCP server name: {name:?}"));
    }
    Ok(())
}

fn cwd<'a>(root: &'a Path, project: Option<&'a Path>) -> &'a Path {
    project.unwrap_or(root)
}

/// Sign-in status of one server. Never fails silently: a failed check is returned as `error` with the
/// reason and logged as `agent_config.mcp_status_failed`.
pub fn status(account: &Account, root: &Path, name: &str, project: Option<&Path>) -> McpStatus {
    let result = (|| -> Result<McpStatus, (Option<i32>, String)> {
        valid_name(name).map_err(|e| (None, e))?;
        let mut cmd = crate::runtime::command(account, root).map_err(|e| (None, e))?;
        match account.provider.as_str() {
            "codex" => {
                cmd.args(["mcp", "list", "--json"]);
            }
            "claude" => {
                cmd.args(["mcp", "get", name]);
            }
            other => {
                return Err((None, format!("MCP sign-in is not available for {other}.")));
            }
        }
        cmd.current_dir(cwd(root, project));
        let out = capture(cmd, STATUS_TIMEOUT).map_err(|e| (None, e))?;
        if account.provider == "codex" {
            if !out.success {
                return Err((out.code, truncate(&format!("{} {}", out.stderr, out.stdout), 400)));
            }
            Ok(parse_codex_list(&out.stdout, name))
        } else {
            let text = if out.stdout.trim().is_empty() {
                format!("{}{}", out.stdout, out.stderr)
            } else {
                out.stdout.clone()
            };
            let parsed = parse_claude_get(&text, out.success);
            if parsed.state == "error" && !out.success {
                return Err((out.code, parsed.message.unwrap_or_default()));
            }
            Ok(parsed)
        }
    })();
    match result {
        Ok(s) => s,
        Err((code, message)) => {
            eprintln!(
                "event=agent_config.mcp_status_failed account={} server={} provider={} exit={} message={}",
                account.id,
                name,
                account.provider,
                code.map_or("none".to_string(), |c| c.to_string()),
                truncate(&message, 300).replace('\n', " ")
            );
            McpStatus::new("error", Some(message))
        }
    }
}

/// Key under which this server's sign-in runs in the `LoginManager`.
pub fn login_key(account_id: &str, name: &str) -> String {
    format!("mcp:{account_id}:{name}")
}

/// Run a command inside a pseudo-terminal (macOS `script`); Claude Code refuses `mcp login` without a TTY.
#[cfg(target_os = "macos")]
fn pty_wrap(cmd: Command) -> Command {
    let mut w = Command::new("/usr/bin/script");
    w.args(["-q", "/dev/null"])
        .arg(cmd.get_program())
        .args(cmd.get_args());
    for (k, v) in cmd.get_envs() {
        match v {
            Some(v) => w.env(k, v),
            None => w.env_remove(k),
        };
    }
    if let Some(d) = cmd.get_current_dir() {
        w.current_dir(d);
    }
    w
}

/// Turn the profile's CLI command into `<cli> mcp login <name>` (no `--no-browser`: the CLI opens the browser).
pub fn login_command_from(
    mut cmd: Command,
    provider: &str,
    name: &str,
    root: &Path,
    project: Option<&Path>,
) -> Result<Command, String> {
    valid_name(name)?;
    cmd.args(["mcp", "login", name]);
    cmd.current_dir(cwd(root, project));
    match provider {
        "codex" => Ok(cmd),
        #[cfg(target_os = "macos")]
        "claude" => Ok(pty_wrap(cmd)),
        #[cfg(not(target_os = "macos"))]
        "claude" => Err("Signing in to a Claude Code MCP server is only available on macOS.".into()),
        other => Err(format!("MCP sign-in is not available for {other}.")),
    }
}

pub fn login_command(
    account: &Account,
    root: &Path,
    name: &str,
    project: Option<&Path>,
) -> Result<Command, String> {
    login_command_from(
        crate::runtime::command(account, root)?,
        &account.provider,
        name,
        root,
        project,
    )
}

/// Used as the `LoginManager` verify step: succeeds only when the server now reports `connected`.
pub fn verify(
    account: &Account,
    root: &Path,
    name: &str,
    project: Option<&Path>,
) -> Result<bool, String> {
    let s = status(account, root, name, project);
    match s.state.as_str() {
        "connected" => Ok(true),
        "needs_auth" => Err("the server still needs sign-in after the browser step. Try again.".into()),
        _ => Err(format!(
            "status is {}{}",
            s.state,
            s.message.map(|m| format!(": {m}")).unwrap_or_default()
        )),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn codex_statuses_from_observed_shapes() {
        let j = |s: &str| format!(r#"[{{"name":"a","enabled":true,"auth_status":"{s}"}}]"#);
        assert_eq!(parse_codex_list(&j("not_logged_in"), "a").state, "needs_auth");
        assert_eq!(parse_codex_list(&j("o_auth"), "a").state, "connected");
        assert_eq!(parse_codex_list(&j("unsupported"), "a").state, "not_applicable");
        assert_eq!(parse_codex_list(&j("bearer_token"), "a").state, "not_applicable");
        let weird = parse_codex_list(&j("something_new"), "a");
        assert_eq!(weird.state, "unknown");
        assert!(weird.message.unwrap().contains("something_new"));
        assert_eq!(parse_codex_list(&j("o_auth"), "missing").state, "error");
        assert_eq!(parse_codex_list("not json", "a").state, "unknown");
    }

    #[test]
    fn claude_statuses_from_observed_shapes() {
        let needs = "livecase:\n  Scope: Local config (private to you in this project)\n  Status: ! Needs authentication\n  Type: http\n  URL: https://www.livecase.com/api/v2/mcp\n";
        assert_eq!(parse_claude_get(needs, true).state, "needs_auth");
        let ok = "x:\n  Status: ✓ Connected\n  Type: http\n";
        assert_eq!(parse_claude_get(ok, true).state, "connected");
        let failed = "fs:\n  Scope: Local\n  Status: ✘ Failed to connect\n  Issue: CONNECTION_CLOSED: Connection closed\n  Type: stdio\n";
        let f = parse_claude_get(failed, true);
        assert_eq!(f.state, "error");
        assert_eq!(f.message.as_deref(), Some("CONNECTION_CLOSED: Connection closed"));
        let pending = parse_claude_get("p:\n  Status: ⏸ Pending approval\n", true);
        assert_eq!(pending.state, "unknown");
        assert!(pending.message.unwrap().contains("Pending approval"));
        assert_eq!(parse_claude_get("No MCP server found with name: z", false).state, "error");
        assert_eq!(parse_claude_get("garbage", true).state, "unknown");
    }

    #[test]
    fn login_key_is_per_account_and_server() {
        assert_eq!(login_key("acc1", "livecase"), "mcp:acc1:livecase");
    }

    #[test]
    fn login_command_runs_cli_login_in_project_without_no_browser() {
        let mut base = Command::new("/bin/echo");
        base.env("CODEX_HOME", "/h").env_remove("OPENAI_API_KEY");
        let cmd = login_command_from(base, "codex", "livecase", Path::new("/root"), Some(Path::new("/proj"))).unwrap();
        let args: Vec<_> = cmd.get_args().map(|a| a.to_string_lossy().into_owned()).collect();
        assert_eq!(args, ["mcp", "login", "livecase"]);
        assert_eq!(cmd.get_current_dir(), Some(Path::new("/proj")));
        assert!(!args.iter().any(|a| a == "--no-browser"));
        assert!(cmd.get_envs().any(|(k, v)| k == "CODEX_HOME" && v.is_some()));
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn claude_login_runs_under_a_pseudo_terminal_with_the_same_env() {
        let mut base = Command::new("/bin/claude");
        base.env("CLAUDE_CONFIG_DIR", "/h").env_remove("ANTHROPIC_API_KEY");
        let cmd = login_command_from(base, "claude", "livecase", Path::new("/root"), None).unwrap();
        assert_eq!(cmd.get_program(), "/usr/bin/script");
        let args: Vec<_> = cmd.get_args().map(|a| a.to_string_lossy().into_owned()).collect();
        assert_eq!(args, ["-q", "/dev/null", "/bin/claude", "mcp", "login", "livecase"]);
        assert_eq!(cmd.get_current_dir(), Some(Path::new("/root")));
        assert!(cmd.get_envs().any(|(k, v)| k == "CLAUDE_CONFIG_DIR" && v.is_some()));
        assert!(cmd.get_envs().any(|(k, v)| k == "ANTHROPIC_API_KEY" && v.is_none()));
    }

    #[test]
    fn rejects_option_like_names() {
        assert!(login_command_from(Command::new("x"), "codex", "--help", Path::new("/"), None).is_err());
        assert!(login_command_from(Command::new("x"), "gemini", "a", Path::new("/"), None).is_err());
    }
}
