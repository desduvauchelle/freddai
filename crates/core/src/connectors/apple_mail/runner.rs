//! Runs the embedded JavaScript for Automation scripts through `/usr/bin/osascript`. All input travels as ONE JSON string in
//! argv (never interpolated into the script source) and all output is ONE JSON document on stdout:
//! `{"ok":true,"data":...}` or `{"ok":false,"error":"..."}`.
use super::scripts;
use serde_json::{json, Value};
use std::{
    io::Read,
    process::{Command, Stdio},
    time::{Duration, Instant},
};

type R<T> = Result<T, String>;

pub const DEFAULT_TIMEOUT: Duration = Duration::from_secs(60);
pub const LONG_TIMEOUT: Duration = Duration::from_secs(180);

#[cfg(test)]
pub const PERMISSION_MESSAGE: &str = "Scout is not allowed to control Mail. Allow it in System Settings → Privacy & Security → Automation → Scout → Mail.";

/// The scripted macOS app an error or log line is about. Mail and Calendar share this runner and its error mapping.
#[derive(Clone, Copy, Debug)]
pub(crate) struct App {
    /// Error-message and log-event prefix, e.g. `apple_mail`.
    pub prefix: &'static str,
    /// The app's name as the user sees it, e.g. `Mail`.
    pub name: &'static str,
}
pub(crate) const MAIL: App = App {
    prefix: "apple_mail",
    name: "Mail",
};
pub(crate) const CALENDAR: App = App {
    prefix: "apple_calendar",
    name: "Calendar",
};

impl App {
    pub(crate) fn permission_message(&self) -> String {
        let n = self.name;
        format!("Scout is not allowed to control {n}. Allow it in System Settings → Privacy & Security → Automation → Scout → {n}.")
    }
}

/// One Mail operation. The real implementation shells out to osascript; tests script a fake.
pub trait ScriptRunner: Send + Sync {
    fn run(&self, op: &str, input: &Value) -> R<Value>;
}

fn log_failure(app: App, op: &str, error: &str) {
    eprintln!(
        "{}",
        json!({"event": format!("{}.script_failed", app.prefix), "op": op, "provider": app.prefix, "error": error})
    );
}

/// Maps osascript / Mail failure text to a message naming the operation. Never includes anything but the (short) error text.
#[cfg(test)]
pub fn map_failure(op: &str, raw: &str) -> String {
    map_failure_for(MAIL, op, raw)
}

pub(crate) fn map_failure_for(app: App, op: &str, raw: &str) -> String {
    let name = app.name;
    let t = raw.trim();
    let l = t.to_ascii_lowercase();
    let first: String = t.lines().next().unwrap_or("").chars().take(300).collect();
    let body = if l.contains("-1743")
        || l.contains("not authorized to send apple events")
        || l.contains("not allowed to send apple events")
    {
        app.permission_message()
    } else if l.contains("-1712") || l.contains("timed out") && l.contains("apple event") {
        format!("{name} did not answer in time (AppleEvent timed out, -1712): {first}")
    } else if l.contains("-600") || l.contains("isn't running") || l.contains("is not running") {
        format!("{name} is not running and could not be started (-600): {first}")
    } else if l.contains("-1728") {
        format!("{name} could not find an object it was asked for (-1728): {first}")
    } else if l.contains("-1708")
        || l.contains("-10000")
        || l.contains(&format!("{} got an error", name.to_ascii_lowercase()))
    {
        format!("{name} got an error: {first}")
    } else if t.is_empty() {
        "osascript failed without a message".to_owned()
    } else {
        first
    };
    format!("{}: {op}: {body}", app.prefix)
}

pub(crate) fn timeout_message_for(app: App, op: &str, timeout: Duration) -> String {
    format!(
        "{}: {op}: timed out after {}s waiting for {}; the osascript process was killed",
        app.prefix,
        timeout.as_secs(),
        app.name
    )
}

pub struct CmdOutput {
    pub success: bool,
    pub stdout: Vec<u8>,
    pub stderr: Vec<u8>,
}

pub enum CmdError {
    Spawn(String),
    Timeout,
}

fn drain<T: Read + Send + 'static>(mut pipe: T) -> std::thread::JoinHandle<Vec<u8>> {
    std::thread::spawn(move || {
        let mut buf = vec![];
        let _ = pipe.read_to_end(&mut buf);
        buf
    })
}

/// Runs a program with a hard timeout; the child is killed (and reaped) when the time is up.
pub fn run_command(
    program: &str,
    args: &[String],
    timeout: Duration,
) -> Result<CmdOutput, CmdError> {
    let mut child = Command::new(program)
        .args(args)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .map_err(|e| CmdError::Spawn(format!("cannot start {program}: {e}")))?;
    let out = drain(child.stdout.take().expect("piped"));
    let err = drain(child.stderr.take().expect("piped"));
    let start = Instant::now();
    let status = loop {
        match child.try_wait() {
            Ok(Some(s)) => break s,
            Ok(None) if start.elapsed() >= timeout => {
                let _ = child.kill();
                let _ = child.wait();
                let _ = (out.join(), err.join());
                return Err(CmdError::Timeout);
            }
            Ok(None) => std::thread::sleep(Duration::from_millis(20)),
            Err(e) => return Err(CmdError::Spawn(format!("cannot wait for {program}: {e}"))),
        }
    };
    Ok(CmdOutput {
        success: status.success(),
        stdout: out.join().unwrap_or_default(),
        stderr: err.join().unwrap_or_default(),
    })
}

/// Turns one finished script run into the `data` value or a mapped error.
#[cfg(test)]
pub fn interpret(op: &str, out: Result<CmdOutput, CmdError>, timeout: Duration) -> R<Value> {
    interpret_for(MAIL, op, out, timeout)
}

pub(crate) fn interpret_for(
    app: App,
    op: &str,
    out: Result<CmdOutput, CmdError>,
    timeout: Duration,
) -> R<Value> {
    let prefix = app.prefix;
    let out = match out {
        Ok(o) => o,
        Err(CmdError::Timeout) => return Err(timeout_message_for(app, op, timeout)),
        Err(CmdError::Spawn(e)) => return Err(format!("{prefix}: {op}: {e}")),
    };
    let stdout = String::from_utf8_lossy(&out.stdout);
    let stderr = String::from_utf8_lossy(&out.stderr);
    if !out.success {
        return Err(map_failure_for(
            app,
            op,
            if stderr.trim().is_empty() {
                &stdout
            } else {
                &stderr
            },
        ));
    }
    let doc: Value = serde_json::from_str(stdout.trim()).map_err(|e| {
        format!(
            "{prefix}: {op}: the script printed something that is not JSON ({e}); stderr: {}",
            stderr.chars().take(200).collect::<String>()
        )
    })?;
    match doc["ok"].as_bool() {
        Some(true) => Ok(doc["data"].clone()),
        Some(false) => Err(map_failure_for(
            app,
            op,
            doc["error"].as_str().unwrap_or("unknown error"),
        )),
        None => Err(format!(
            "{prefix}: {op}: the script's JSON has no \"ok\" field"
        )),
    }
}

/// Runs one embedded JavaScript for Automation script through `/usr/bin/osascript` with a hard timeout, logging the outcome.
/// Shared by Mail and Calendar: `source` is the full script, `input` goes in as the single JSON argv string.
pub(crate) fn run_jxa(
    app: App,
    op: &str,
    source: String,
    input: &Value,
    timeout: Duration,
) -> R<Value> {
    let args = vec![
        "-l".to_owned(),
        "JavaScript".to_owned(),
        "-e".to_owned(),
        source,
        "--".to_owned(),
        input.to_string(),
    ];
    let started = Instant::now();
    let r = interpret_for(
        app,
        op,
        run_command("/usr/bin/osascript", &args, timeout),
        timeout,
    );
    let ms = started.elapsed().as_millis() as u64;
    match &r {
        Ok(_) => eprintln!(
            "{}",
            json!({"event": format!("{}.script_ok", app.prefix), "op": op, "ms": ms})
        ),
        Err(e) => log_failure(app, op, e),
    }
    r
}

pub struct Osascript;

impl Osascript {
    pub fn timeout_for(op: &str) -> Duration {
        match op {
            "accounts" | "mailboxes" | "create_mailbox" => DEFAULT_TIMEOUT,
            _ => LONG_TIMEOUT,
        }
    }
}

impl ScriptRunner for Osascript {
    fn run(&self, op: &str, input: &Value) -> R<Value> {
        let source = scripts::full_script(op)
            .ok_or_else(|| format!("apple_mail: unknown script operation {op:?}"))?;
        run_jxa(MAIL, op, source, input, Self::timeout_for(op))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn permission_error_is_mapped_to_the_clear_message() {
        for raw in [
            "execution error: Error: Error: Not authorized to send Apple events to Mail. (-1743)",
            "Mail.app: Not authorized to send Apple events to Mail. (-1743)",
        ] {
            let m = map_failure("accounts", raw);
            assert_eq!(
                m,
                format!("apple_mail: accounts: {PERMISSION_MESSAGE}"),
                "{raw}"
            );
        }
        assert!(PERMISSION_MESSAGE
            .contains("System Settings → Privacy & Security → Automation → Scout → Mail"));
    }

    #[test]
    fn mail_errors_name_the_operation() {
        let m = map_failure(
            "move",
            "execution error: Error: Error: Can't get object. (-1728)",
        );
        assert!(
            m.starts_with("apple_mail: move: ") && m.contains("-1728"),
            "{m}"
        );
        let m = map_failure("list", "Mail got an error: AppleEvent timed out. (-1712)");
        assert!(
            m.starts_with("apple_mail: list: ")
                && m.contains("-1712")
                && m.contains("did not answer"),
            "{m}"
        );
        let m = map_failure("sources", "");
        assert_eq!(m, "apple_mail: sources: osascript failed without a message");
        let m = map_failure("x", "Application isn't running. (-600)");
        assert!(m.contains("not running"), "{m}");
    }

    #[test]
    fn interpret_reads_the_ok_envelope() {
        let ok = |s: &str| CmdOutput {
            success: true,
            stdout: s.as_bytes().to_vec(),
            stderr: vec![],
        };
        let d = interpret(
            "accounts",
            Ok(ok("{\"ok\":true,\"data\":{\"a\":1}}\n")),
            DEFAULT_TIMEOUT,
        )
        .unwrap();
        assert_eq!(d["a"], 1);
        let e = interpret(
            "accounts",
            Ok(ok("{\"ok\":false,\"error\":\"Error: Not authorized to send Apple events to Mail. (-1743)\"}")),
            DEFAULT_TIMEOUT,
        )
        .unwrap_err();
        assert!(e.contains("not allowed to control Mail"), "{e}");
        assert!(interpret("x", Ok(ok("garbage")), DEFAULT_TIMEOUT)
            .unwrap_err()
            .contains("not JSON"));
        assert!(interpret("x", Ok(ok("{}")), DEFAULT_TIMEOUT)
            .unwrap_err()
            .contains("\"ok\""));
        let failed = CmdOutput {
            success: false,
            stdout: vec![],
            stderr: b"execution error: Not authorized to send Apple events to Mail. (-1743)"
                .to_vec(),
        };
        assert!(interpret("x", Ok(failed), DEFAULT_TIMEOUT)
            .unwrap_err()
            .contains("not allowed to control Mail"));
    }

    #[cfg(unix)]
    #[test]
    fn a_hung_child_is_killed_and_reported_as_a_timeout_naming_the_operation() {
        let t0 = Instant::now();
        let r = run_command("/bin/sleep", &["30".into()], Duration::from_millis(200));
        assert!(matches!(r, Err(CmdError::Timeout)));
        assert!(t0.elapsed() < Duration::from_secs(5));
        let e = interpret("list", Err(CmdError::Timeout), Duration::from_secs(180)).unwrap_err();
        assert_eq!(e, "apple_mail: list: timed out after 180s waiting for Mail; the osascript process was killed");
    }

    #[cfg(unix)]
    #[test]
    fn run_command_collects_output() {
        let o = run_command(
            "/bin/sh",
            &["-c".into(), "printf out; printf err >&2".into()],
            Duration::from_secs(5),
        )
        .ok()
        .unwrap();
        assert!(o.success);
        assert_eq!((o.stdout, o.stderr), (b"out".to_vec(), b"err".to_vec()));
        assert!(matches!(
            run_command("/nonexistent/binary", &[], Duration::from_secs(1)),
            Err(CmdError::Spawn(_))
        ));
    }

    #[test]
    fn long_operations_get_the_long_timeout() {
        assert_eq!(Osascript::timeout_for("list"), LONG_TIMEOUT);
        assert_eq!(Osascript::timeout_for("accounts"), DEFAULT_TIMEOUT);
    }
}
