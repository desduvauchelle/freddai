//! Bounded, credential-redacted diagnostics for the existing CLI auth preflight.
use std::{
    io::Read,
    path::PathBuf,
    process::Child,
    sync::{Arc, Mutex},
    time::{Duration, Instant},
};

#[derive(Default)]
struct Output {
    bytes: Vec<u8>,
    total: usize,
    done: bool,
    error: Option<String>,
}
type Capture = Arc<Mutex<Output>>;

fn drain(
    mut reader: impl Read + Send + 'static,
    context: Option<(PathBuf, u32, &'static str)>,
) -> Capture {
    let capture = Capture::default();
    let target = capture.clone();
    std::thread::spawn(move || {
        let mut buf = [0; 2048];
        loop {
            let result = reader.read(&mut buf);
            let mut out = target.lock().unwrap();
            match result {
                Ok(0) => {
                    out.done = true;
                    break;
                }
                Ok(n) => {
                    out.total += n;
                    let keep = n.min(16384usize.saturating_sub(out.bytes.len()));
                    out.bytes.extend_from_slice(&buf[..keep]);
                }
                Err(e) if e.kind() == std::io::ErrorKind::Interrupted => continue,
                Err(e) => {
                    out.error = Some(e.to_string());
                    out.done = true;
                    break;
                }
            }
        }
        // A very fast CLI can exit before its reader is scheduled. Persist the
        // final stream independently, without blocking the preflight deadline.
        if let Some((root, pid, stream)) = context {
            crate::runtime::preferences_log(
                &root,
                &format!(
                    "ev=auth.preflight.output {}",
                    serde_json::json!({
                        "child_pid": pid, "stream": stream, "output": output(&target),
                    })
                ),
            );
        }
    });
    capture
}

fn output(capture: &Capture) -> serde_json::Value {
    let out = capture.lock().unwrap();
    serde_json::json!({
        "text": crate::redact::redact_patterns(&String::from_utf8_lossy(&out.bytes)),
        "bytes": out.total, "truncated": out.total > out.bytes.len(),
        "eof": out.done, "read_error": out.error,
    })
}

pub(crate) struct Probe {
    root: PathBuf,
    provider: String,
    pid: u32,
    started: Instant,
    stdout: Capture,
    stderr: Capture,
    sampled: bool,
}
impl Probe {
    pub(crate) fn start(
        child: &mut Child,
        root: PathBuf,
        provider: &str,
        command: &std::process::Command,
    ) -> Self {
        let probe = Self {
            root: root.clone(),
            provider: provider.into(),
            pid: child.id(),
            started: Instant::now(),
            stdout: drain(
                child.stdout.take().expect("auth stdout pipe"),
                Some((root.clone(), child.id(), "stdout")),
            ),
            stderr: drain(
                child.stderr.take().expect("auth stderr pipe"),
                Some((root, child.id(), "stderr")),
            ),
            sampled: false,
        };
        probe.log(
            "start",
            serde_json::json!({
                "executable": command.get_program().to_string_lossy(),
                "cwd": command.get_current_dir().map(PathBuf::from).or_else(|| std::env::current_dir().ok()),
                "config_home": command.get_envs().find(|(key, _)| *key == "CODEX_HOME" || *key == "CLAUDE_CONFIG_DIR").and_then(|(_, value)| value).map(|value| value.to_string_lossy()),
            }),
        );
        probe
    }
    fn log(&self, phase: &str, details: serde_json::Value) {
        crate::runtime::preferences_log(
            &self.root,
            &format!(
                "ev=auth.preflight {}",
                serde_json::json!({
                    "phase": phase, "provider": self.provider, "child_pid": self.pid,
                    "elapsed_ms": self.started.elapsed().as_millis(), "details": details,
                })
            ),
        );
    }
    pub(crate) fn poll(&mut self) {
        if self.sampled || self.started.elapsed() < Duration::from_secs(3) {
            return;
        }
        self.sampled = true;
        self.log(
            "slow",
            serde_json::json!({"stdout": output(&self.stdout), "stderr": output(&self.stderr)}),
        );
        #[cfg(target_os = "macos")]
        {
            let (pid, root) = (self.pid, self.root.clone());
            // Sample concurrently: never extend the preflight timeout or hold up cancellation.
            std::thread::spawn(move || {
                let path = crate::process_health::capture_auth_sample(
                    pid,
                    &root.join("logs/auth-preflight"),
                );
                crate::runtime::preferences_log(
                    &root,
                    &format!(
                        "ev=auth.preflight.sample child_pid={pid} path={path:?} captured={}",
                        path.is_some()
                    ),
                );
            });
        }
    }
    pub(crate) fn finish(&self, status: &str, exit: Option<std::process::ExitStatus>) {
        // Do not join readers: a descendant can inherit a pipe after the CLI exits.
        self.log(
            status,
            serde_json::json!({"exit": exit.map(|status| status.to_string()), "stdout": output(&self.stdout), "stderr": output(&self.stderr)}),
        );
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[cfg(target_os = "macos")]
    #[test]
    fn slow_probe_captures_a_real_fixture_stack_without_waiting_in_poll() {
        let root = std::env::temp_dir().join(format!("auth-probe-{}", uuid::Uuid::new_v4()));
        let mut command = std::process::Command::new("/bin/sleep");
        command
            .arg("30")
            .stdout(std::process::Stdio::piped())
            .stderr(std::process::Stdio::piped());
        let mut child = command.spawn().unwrap();
        let mut probe = Probe::start(&mut child, root.clone(), "fixture", &command);
        probe.started = Instant::now() - Duration::from_secs(4);
        let started = Instant::now();
        probe.poll();
        let poll_elapsed = started.elapsed();
        let mut captured = false;
        while started.elapsed() < Duration::from_secs(8) {
            let log =
                std::fs::read_to_string(root.join("logs/preferences.log")).unwrap_or_default();
            if log.contains("captured=true") {
                captured = true;
                break;
            }
            std::thread::sleep(Duration::from_millis(20));
        }
        child.kill().unwrap();
        child.wait().unwrap();
        assert!(poll_elapsed < Duration::from_millis(500));
        assert!(captured, "sample was not captured in {}", root.display());
        // Leave this synthetic sample available as verification evidence.
    }
    #[test]
    fn captures_redacts_and_drains_beyond_the_storage_cap() {
        let text = format!(
            "token=private-value Bearer private-bearer {}",
            "x".repeat(100_000)
        );
        let capture = drain(std::io::Cursor::new(text.into_bytes()), None);
        let deadline = Instant::now() + Duration::from_secs(2);
        while !capture.lock().unwrap().done {
            assert!(Instant::now() < deadline);
            std::thread::sleep(Duration::from_millis(1));
        }
        let result = output(&capture);
        assert_eq!(result["truncated"], true);
        assert!(result["bytes"].as_u64().unwrap() > 100_000);
        assert!(!result["text"].as_str().unwrap().contains("private-"));
        assert!(capture.lock().unwrap().bytes.len() <= 16384);
    }
}
