//! A pipe lease prevents agent processes surviving an unexpected host death.
use std::{
    io::Read,
    process::{Child, Command, Stdio},
    time::Duration,
};
pub fn watch(mut lease: impl Read, group: i32) {
    if group <= 1 {
        return;
    }
    let mut data = [0u8; 64];
    while let Ok(n) = lease.read(&mut data) {
        if n == 0 {
            break;
        }
    }
    #[cfg(unix)]
    unsafe {
        libc::kill(-group, libc::SIGTERM);
    }
    std::thread::sleep(Duration::from_millis(100));
    #[cfg(unix)]
    unsafe {
        libc::kill(-group, libc::SIGKILL);
    }
}
pub struct Guard(Child);
impl Guard {
    pub fn start(group: u32) -> Result<Option<Self>, String> {
        // Only the native host binary implements the helper entry point. Unit fixtures run directly.
        if !std::env::args().any(|a| a == "--host") {
            return Ok(None);
        }
        let mut cmd = Command::new(std::env::current_exe().map_err(|e| e.to_string())?);
        cmd.args(["--watch-process", &group.to_string()])
            .stdin(Stdio::piped())
            .stdout(Stdio::null())
            .stderr(Stdio::null());
        #[cfg(unix)]
        {
            use std::os::unix::process::CommandExt;
            cmd.process_group(0);
        }
        cmd.spawn()
            .map(|c| Some(Self(c)))
            .map_err(|e| e.to_string())
    }
}
impl Drop for Guard {
    fn drop(&mut self) {
        drop(self.0.stdin.take());
        let _ = self.0.wait();
    }
}

/// TCP listeners owned by processes in process group `pgid`, as `(pid, port, command)`.
/// Bounded (lsof gets a hard 1.5 s) and never panics; any probe failure yields an empty list.
#[cfg(unix)]
pub fn listeners_in_group(pgid: u32) -> Vec<(u32, u16, String)> {
    probe_listeners(pgid).unwrap_or_default()
}
#[cfg(not(unix))]
pub fn listeners_in_group(_pgid: u32) -> Vec<(u32, u16, String)> {
    Vec::new()
}

/// Logs `ev=turn.group_kill` (only when the group owns a TCP listener) right before the turn-end group kill,
/// so a dead dev-server preview link can be tied to it. A probe failure logs once and never blocks teardown.
#[cfg(unix)]
pub fn log_group_kill(thread: &str, pgid: u32) {
    use std::sync::atomic::{AtomicBool, Ordering};
    static PROBE_FAILED_LOGGED: AtomicBool = AtomicBool::new(false);
    match probe_listeners(pgid) {
        Ok(l) if l.is_empty() => {}
        Ok(l) => {
            let items: Vec<_> = l
                .iter()
                .map(|(pid, port, command)| serde_json::json!({"pid": pid, "port": port, "command": command}))
                .collect();
            crate::timing::log(
                "host",
                format_args!(
                    "ev=turn.group_kill thread={thread} pgid={pgid} listeners={}",
                    serde_json::Value::Array(items)
                ),
            );
        }
        Err(reason) => {
            if !PROBE_FAILED_LOGGED.swap(true, Ordering::Relaxed) {
                crate::timing::log(
                    "host",
                    format_args!("ev=turn.group_kill_probe_failed thread={thread} pgid={pgid} reason={reason:?}"),
                );
            }
        }
    }
}
#[cfg(not(unix))]
pub fn log_group_kill(_thread: &str, _pgid: u32) {}

#[cfg(unix)]
fn probe_listeners(pgid: u32) -> Result<Vec<(u32, u16, String)>, String> {
    let out = run_lsof()?;
    Ok(parse_lsof(&out)
        .into_iter()
        .filter(|(pid, _, _)| unsafe { libc::getpgid(*pid as i32) } == pgid as i32)
        .collect())
}

#[cfg(unix)]
fn run_lsof() -> Result<String, String> {
    let mut last = String::new();
    for bin in ["/usr/sbin/lsof", "lsof"] {
        let spawned = Command::new(bin)
            .args(["-nP", "-iTCP", "-sTCP:LISTEN", "-Fpcn"])
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .spawn();
        let mut child = match spawned {
            Ok(c) => c,
            Err(e) => {
                last = format!("{bin}: {e}");
                continue;
            }
        };
        let mut stdout = child.stdout.take().ok_or("lsof stdout unavailable")?;
        let reader = std::thread::spawn(move || {
            let mut s = String::new();
            let _ = stdout.read_to_string(&mut s);
            s
        });
        let deadline = std::time::Instant::now() + Duration::from_millis(1500);
        loop {
            match child.try_wait() {
                Ok(Some(_)) => break,
                Ok(None) if std::time::Instant::now() >= deadline => {
                    let _ = child.kill();
                    let _ = child.wait();
                    let _ = reader.join();
                    return Err("lsof timed out after 1500 ms".into());
                }
                Ok(None) => std::thread::sleep(Duration::from_millis(10)),
                Err(e) => return Err(format!("lsof wait failed: {e}")),
            }
        }
        // lsof exits 1 when nothing matches; that is an empty result, not a failure.
        return reader
            .join()
            .map_err(|_| "lsof reader panicked".to_string());
    }
    Err(format!("cannot run lsof ({last})"))
}

/// Parses `lsof -Fpcn` output: `p<pid>`, `c<command>`, then one `n<host:port>` per listening socket.
#[cfg(unix)]
fn parse_lsof(out: &str) -> Vec<(u32, u16, String)> {
    let (mut pid, mut cmd) = (None::<u32>, String::new());
    let mut seen = Vec::new();
    for line in out.lines() {
        let (tag, rest) = line.split_at(line.chars().next().map_or(0, char::len_utf8));
        match tag {
            "p" => {
                pid = rest.parse().ok();
                cmd.clear();
            }
            "c" => cmd = rest.to_string(),
            "n" => {
                if let (Some(pid), Some(port)) = (
                    pid,
                    rest.rsplit(':').next().and_then(|p| p.parse::<u16>().ok()),
                ) {
                    let item = (pid, port, cmd.clone());
                    if !seen.contains(&item) {
                        seen.push(item);
                    }
                }
            }
            _ => {}
        }
    }
    seen
}

#[cfg(all(test, unix))]
mod tests {
    use super::*;
    #[test]
    fn parses_lsof_field_output() {
        let out = "p12\ncpython3\nf4\nn127.0.0.1:8000\nf5\nn[::1]:8000\np99\ncnode\nf3\nn*:5173\n";
        assert_eq!(
            parse_lsof(out),
            vec![(12, 8000, "python3".into()), (99, 5173, "node".into())]
        );
    }
}
