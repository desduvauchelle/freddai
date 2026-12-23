//! Best-effort liveness probes for a child process (macOS + Linux), used by the runtime's mid-turn freeze detector.
//!
//! A busy Claude Code turn always shows at least one of: stdout frames, a child process (a running Bash tool),
//! CPU time increasing, or an ESTABLISHED TCP connection (an API stream). A process with none of those is frozen.
use std::io::Read;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::time::{Duration, Instant};

#[derive(Clone, Debug, PartialEq)]
pub(crate) struct Probe {
    pub cpu_ticks: Option<u64>,
    pub children: usize,
    pub established: usize,
}

/// Runs a command with a hard timeout so a hung tool cannot hang the host loop. `None` on spawn failure, timeout or non-zero exit.
fn run_capped(mut cmd: std::process::Command, cap: Duration) -> Option<String> {
    let mut child = cmd
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .ok()?;
    let mut stdout = child.stdout.take()?;
    let reader = std::thread::spawn(move || {
        let mut s = String::new();
        let _ = stdout.read_to_string(&mut s);
        s
    });
    let start = Instant::now();
    let ok = loop {
        match child.try_wait() {
            Ok(Some(status)) => break status.success(),
            Ok(None) if start.elapsed() < cap => std::thread::sleep(Duration::from_millis(20)),
            _ => {
                let _ = child.kill();
                let _ = child.wait();
                break false;
            }
        }
    };
    let out = reader.join().ok()?;
    ok.then_some(out)
}

/// `MM:SS.ss`, `HH:MM:SS` or `D-HH:MM:SS` to hundredths of a second.
pub(crate) fn parse_cputime(s: &str) -> Option<u64> {
    let s = s.trim();
    if s.is_empty() {
        return None;
    }
    let (days, rest) = match s.split_once('-') {
        Some((d, r)) => (d.parse::<u64>().ok()?, r),
        None => (0, s),
    };
    let parts: Vec<&str> = rest.split(':').collect();
    let (h, m, sec) = match parts.as_slice() {
        [m, s] => (0, m.parse::<u64>().ok()?, *s),
        [h, m, s] => (h.parse::<u64>().ok()?, m.parse::<u64>().ok()?, *s),
        _ => return None,
    };
    let sec: f64 = sec.parse().ok()?;
    if !sec.is_finite() || sec < 0.0 {
        return None;
    }
    Some(((days * 24 + h) * 3600 + m * 60) * 100 + (sec * 100.0).round() as u64)
}

/// Counts direct children of `pid` in `ps -axo ppid=,args=` output, ignoring the host's own permanent helpers
/// (the Freddai MCP server and the computer-use helper); what remains are real tool processes such as a running Bash.
pub(crate) fn count_tool_children(ps_output: &str, pid: u32) -> usize {
    ps_output
        .lines()
        .filter_map(|l| {
            let l = l.trim_start();
            let (ppid, args) = l.split_once(char::is_whitespace)?;
            (ppid.parse::<u32>().ok()? == pid).then_some(args)
        })
        .filter(|args| !args.contains("freddai-native") && !args.contains("Freddai Computer"))
        .count()
}

pub(crate) fn probe(pid: u32) -> Probe {
    let cap = Duration::from_secs(5);
    let pid_s = pid.to_string();
    let mut ps = crate::platform::quiet_command("ps");
    ps.args(["-o", "cputime=", "-p", &pid_s]);
    let cpu_ticks = run_capped(ps, cap).and_then(|o| parse_cputime(&o));
    let mut pt = crate::platform::quiet_command("ps");
    pt.args(["-axo", "ppid=,args="]);
    let children = run_capped(pt, cap).map_or(0, |o| count_tool_children(&o, pid));
    let mut lsof = crate::platform::quiet_command("lsof");
    lsof.args(["-nP", "-a", "-p", &pid_s, "-iTCP", "-sTCP:ESTABLISHED"]);
    let established = run_capped(lsof, cap).map_or(0, |o| {
        o.lines()
            .filter(|l| !l.trim().is_empty())
            .count()
            .saturating_sub(1)
    });
    Probe {
        cpu_ticks,
        children,
        established,
    }
}

pub(crate) fn looks_frozen(prev: &Probe, now: &Probe) -> bool {
    match (prev.cpu_ticks, now.cpu_ticks) {
        (Some(a), Some(b)) => now.children == 0 && now.established == 0 && a == b,
        _ => false,
    }
}

/// macOS `sample` of the frozen process (needs no root). `None` elsewhere or when the capture fails.
pub(crate) fn capture_sample(pid: u32, dir: &Path) -> Option<PathBuf> {
    capture_sample_named(pid, dir, "claude-freeze", false)
}

pub(crate) fn capture_auth_sample(pid: u32, dir: &Path) -> Option<PathBuf> {
    capture_sample_named(pid, dir, "auth-preflight", true)
}

fn capture_sample_named(pid: u32, dir: &Path, label: &str, may_die: bool) -> Option<PathBuf> {
    #[cfg(target_os = "macos")]
    {
        std::fs::create_dir_all(dir).ok()?;
        let ts = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map_or(0, |d| d.as_secs());
        let path = dir.join(format!("{label}-{pid}-{ts}.txt"));
        let mut cmd = crate::platform::quiet_command("sample");
        if may_die {
            // The auth deadline can terminate the target during symbolication.
            cmd.arg(pid.to_string())
                .arg("2")
                .arg("-mayDie")
                .arg("-file")
                .arg(&path);
        } else {
            cmd.args([&pid.to_string(), "2", "-file"]).arg(&path);
        }
        let _ = run_capped(cmd, Duration::from_secs(30));
        path.exists().then_some(path)
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = (pid, dir, label, may_die);
        None
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    fn p(cpu: Option<u64>, children: usize, established: usize) -> Probe {
        Probe {
            cpu_ticks: cpu,
            children,
            established,
        }
    }
    #[test]
    fn parses_cputime_formats() {
        assert_eq!(parse_cputime("0:01.50\n"), Some(150));
        assert_eq!(parse_cputime("  12:34.56"), Some(75456));
        assert_eq!(parse_cputime("1:02:03"), Some(372300));
        assert_eq!(parse_cputime("1-00:00:01"), Some(8640100));
        assert_eq!(parse_cputime(""), None);
        assert_eq!(parse_cputime("abc"), None);
    }
    #[test]
    fn frozen_only_when_nothing_moves() {
        assert!(looks_frozen(&p(Some(5), 0, 0), &p(Some(5), 0, 0)));
        assert!(!looks_frozen(&p(Some(5), 0, 0), &p(Some(6), 0, 0)));
        assert!(!looks_frozen(&p(Some(5), 0, 0), &p(Some(5), 1, 0)));
        assert!(!looks_frozen(&p(Some(5), 0, 0), &p(Some(5), 0, 1)));
        assert!(!looks_frozen(&p(None, 0, 0), &p(None, 0, 0)));
        assert!(!looks_frozen(&p(Some(5), 0, 0), &p(None, 0, 0)));
    }
    #[test]
    fn tool_children_exclude_host_helpers() {
        let out = "  100 /x/host-binaries/freddai-abc.app/Contents/MacOS/freddai-native --mcp foo\n  100 /x/Freddai Computer.app/Contents/MacOS/helper\n  100 /bin/zsh -c source /tmp/snap && eval 'sleep 5'\n  200 /bin/zsh -c other\n";
        assert_eq!(count_tool_children(out, 100), 1);
        assert_eq!(count_tool_children(out, 300), 0);
    }
    #[test]
    fn probes_own_process() {
        let pr = probe(std::process::id());
        assert!(pr.cpu_ticks.is_some());
    }
}
