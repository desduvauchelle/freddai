use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{
    fs,
    path::{Path, PathBuf},
    process::{Command, Stdio},
    time::Duration,
};
use tauri::{Manager, State};
#[derive(Clone)]
pub(crate) struct Host {
    pub(crate) root: PathBuf,
    binary: PathBuf,
    upgrade_attempt: std::sync::Arc<std::sync::Mutex<Option<std::time::Instant>>>,
    /// Key of the last logged upgrade event, so a persistent refusal is logged once, not per poll.
    upgrade_note: std::sync::Arc<std::sync::Mutex<Option<String>>>,
    /// Set when a start attempt ended in a `storage.*` error; blocks automatic restarts until `retry_host_start`.
    start_latch: std::sync::Arc<std::sync::Mutex<crate::storage_upgrade::StartLatch>>,
    /// Replacement of a host that predates the current macOS login session (see `login_session`).
    session_restart: std::sync::Arc<std::sync::Mutex<SessionRestartState>>,
}
/// Bookkeeping for the automatic "new login session" host replacement: at most one attempt per login session.
#[derive(Default)]
struct SessionRestartState {
    /// Login-session start (epoch ms) already acted on, whether the replacement worked or not.
    handled_login_ms: Option<u64>,
    /// `host_session.unknown` is logged once per missing value.
    unknown_logged: Vec<&'static str>,
    /// What the UI must show (and, on success, resume) until it acknowledges it.
    notice: Option<Value>,
}
/// Minimum gap between automatic idle-upgrade attempts while the host is out of date.
const UPGRADE_RETRY_INTERVAL: Duration = Duration::from_secs(10);
/// How often the native watcher asks an old-build host for its idle handshake (`Host::idle_upgrade_tick`).
const IDLE_UPGRADE_WATCH: Duration = Duration::from_secs(3);
/// Pure decision for the automatic retry: skip while the snapshot shows running work, and
/// throttle real attempts. The host's `prepare_upgrade` refusal remains the actual safety check.
fn upgrade_attempt_due(since_last_attempt: Option<Duration>, running_in_view: usize) -> bool {
    running_in_view == 0 && since_last_attempt.map_or(true, |d| d >= UPGRADE_RETRY_INTERVAL)
}
fn running_sessions(reply: &Value) -> usize {
    reply["sessions"].as_array().map_or(0, |s| {
        s.iter()
            .filter(|x| {
                matches!(
                    x["status"].as_str(),
                    Some("running" | "starting" | "waiting")
                )
            })
            .count()
    })
}
impl Host {
    pub(crate) fn new(root: PathBuf, binary: PathBuf) -> Self {
        Self {
            root,
            binary,
            upgrade_attempt: Default::default(),
            upgrade_note: Default::default(),
            start_latch: Default::default(),
            session_restart: Default::default(),
        }
    }
    /// After a reachable host is accepted or its idle upgrade is deferred: replace it when it started before the current
    /// macOS login session (a WindowServer crash re-logs in without ending detached processes, and their
    /// CLI children then lose Keychain access). Same path as "Restart now"; never loops: one attempt per login session.
    #[cfg(target_os = "macos")]
    fn replace_if_session_stale(&self) {
        use crate::login_session::{console_login_started, epoch_ms, predates_login_session, process_started};
        let unknown = |missing: &'static str| {
            let mut st = self.session_restart.lock().unwrap();
            if !st.unknown_logged.contains(&missing) {
                st.unknown_logged.push(missing);
                eprintln!("{}", json!({"event": "host_session.unknown", "missing": missing}));
            }
        };
        let Some(login) = console_login_started() else {
            return unknown("login_start");
        };
        let login_ms = epoch_ms(login);
        if self.session_restart.lock().unwrap().handled_login_ms == Some(login_ms) {
            return;
        }
        let pids = host_pids(&self.root);
        if pids.is_empty() {
            return unknown("host_pid");
        }
        let times: Vec<(u32, Option<std::time::SystemTime>)> = pids.iter().map(|p| (*p, process_started(*p))).collect();
        if times.iter().all(|(_, t)| t.is_none()) {
            return unknown("host_start");
        }
        let Some((pid, started)) = times
            .iter()
            .find_map(|(p, t)| t.filter(|t| predates_login_session(*t, login)).map(|t| (*p, t)))
        else {
            return;
        };
        self.session_restart.lock().unwrap().handled_login_ms = Some(login_ms);
        eprintln!(
            "{}",
            json!({"event": "host_session.stale", "host_pid": pid, "host_started_ms": epoch_ms(started), "login_started_ms": login_ms})
        );
        let notice = match force_upgrade_host(self) {
            Ok(v) => json!({"reason": "login_session", "interrupted": v["interrupted"], "resume": v["resume"], "forced": v["forced"]}),
            Err(e) => {
                eprintln!("{}", json!({"event": "host_session.replace_failed", "host_pid": pid, "error": e}));
                json!({"reason": "login_session", "error": e})
            }
        };
        self.session_restart.lock().unwrap().notice = Some(notice);
    }
    #[cfg(not(target_os = "macos"))]
    fn replace_if_session_stale(&self) {}
    fn retry_idle_upgrade(&self, running: usize) -> Result<bool, String> {
        // One serialized attempt every ten seconds, including when overlapping refreshes arrive.
        // A busy host refuses the handshake; it must remain alive until its agents finish.
        let mut last = self.upgrade_attempt.lock().unwrap();
        if !upgrade_attempt_due(last.map(|t| t.elapsed()), running) {
            if running > 0 {
                self.log_upgrade("host_upgrade.deferred", "running sessions", Some(running));
            }
            return Ok(false);
        }
        *last = Some(std::time::Instant::now());
        ensure_host_inner(self, Some(running))?;
        Ok(true)
    }
    /// The idle handover, tried from a native timer (`watch_idle_upgrade`): it does not depend on a window polling
    /// (a locked Mac, a backgrounded webview) or on any thread staying alive. Asks the old-build host for its idle
    /// handshake, which the host itself refuses unless nothing is running; never stops work.
    fn idle_upgrade_tick(&self) {
        let stale = freddai_core::host::call(&self.root, "hello", json!({})).is_ok_and(|reply| {
            !(reply["version"] == freddai_core::host::VERSION && host_build_matches(reply["build"].as_str(), &self.binary))
        });
        if !stale {
            return;
        }
        {
            let mut last = self.upgrade_attempt.lock().unwrap();
            *last = Some(std::time::Instant::now());
            // (Errors are logged by `ensure_host_inner`; the next tick tries again.)
            let _ = ensure_host_inner(self, None);
        }
        // Still the old build (it is busy): it parks the owner's own Master Chief message for a usage reserve. Send
        // each such entry with the host's own "Send now", once (`chief_hold_release`).
        static RELEASED: std::sync::Mutex<Vec<String>> = std::sync::Mutex::new(Vec::new());
        match freddai_core::chief_hold_release::held(&self.root) {
            Ok(held) => {
                for (thread, message) in held {
                    let mut released = RELEASED.lock().unwrap();
                    if released.contains(&message) {
                        continue;
                    }
                    released.push(message.clone());
                    drop(released);
                    let result = freddai_core::host::call(&self.root, "queue_action", json!({"session": thread, "action": "interrupt", "message": message}));
                    eprintln!("{}", json!({"event": "host_upgrade.chief_hold_released", "thread": thread, "message": message, "error": result.err()}));
                }
            }
            Err(error) => self.log_upgrade("host_upgrade.chief_hold_check_failed", &error, None),
        }
    }
    /// One structured stderr line (-> native.log) per state change.
    fn log_upgrade(&self, event: &str, reason: &str, running: Option<usize>) {
        let key = format!("{event}|{reason}");
        let mut note = self.upgrade_note.lock().unwrap();
        if note.as_deref() == Some(key.as_str()) {
            return;
        }
        *note = Some(key);
        eprintln!(
            "{}",
            json!({"event": event, "reason": reason, "running": running})
        );
    }
    /// Latches a storage failure so no poll or retry re-runs the failing import/migration.
    fn latch_storage_failure(&self, failure: crate::storage_upgrade::StartFailure) {
        eprintln!(
            "{}",
            json!({"event": "host_start.storage_error_latched", "code": failure.code, "message": failure.message})
        );
        self.start_latch.lock().unwrap().record(failure);
    }
    /// Refuses an automatic start while latched, logging the first suppression and every 200th after.
    fn guard_start(&self) -> Result<(), String> {
        self.start_latch.lock().unwrap().guard().map_err(|(failure, n)| {
            if n == 1 || n % 200 == 0 {
                eprintln!("{}", json!({"event": "host_start.suppressed_after_storage_error", "code": failure.code, "suppressed": n}));
            }
            failure.paused_text()
        })
    }
    /// Reaps a host that outlived the startup wait; if it later exits with a storage error, latch it.
    fn reap_start_child(&self, mut child: std::process::Child) {
        let host = self.clone();
        std::thread::spawn(move || {
            if let Ok(status) = child.wait() {
                if status.code() == Some(3) {
                    host.latch_storage_failure(crate::storage_upgrade::take_host_storage_error(
                        &host.root,
                    ));
                }
            }
        });
    }
    fn upgrade_resolved(&self) {
        if self.upgrade_note.lock().unwrap().take().is_some() {
            eprintln!("{}", json!({"event": "host_upgrade.applied"}));
        }
    }
}
#[cfg(target_os = "macos")]
const LSREGISTER: &str = "/System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister";
/// Unregisters a cached bundle copy from LaunchServices so `open -b`/Dock never resolve to it.
#[cfg(target_os = "macos")]
fn lsregister_unregister(bundle: &std::path::Path) {
    match Command::new(LSREGISTER).arg("-u").arg(bundle).output() {
        Ok(o) if o.status.success() => {}
        Ok(o) => eprintln!(
            "{}",
            json!({"event":"host_cache.lsregister_failed","path":bundle.to_string_lossy(),"status":o.status.code(),"stderr":String::from_utf8_lossy(&o.stderr)})
        ),
        Err(e) => eprintln!(
            "{}",
            json!({"event":"host_cache.lsregister_failed","path":bundle.to_string_lossy(),"error":e.to_string()})
        ),
    }
}
#[cfg(not(target_os = "macos"))]
fn lsregister_unregister(_: &std::path::Path) {}
/// Age alone is no bound: agents made 19 copies in one day. Past the newest 4, an hour is enough.
#[cfg(target_os = "macos")]
fn host_copy_expired(age: Duration, rank: usize) -> bool {
    age >= Duration::from_secs(3 * 24 * 3600) || (rank >= 4 && age >= Duration::from_secs(3600))
}
/// Removes expired cached host bundles that no process or the LaunchAgent still uses.
#[cfg(target_os = "macos")]
fn prune_host_cache(root: &std::path::Path) {
    let dir = root.join("host-binaries");
    let Ok(entries) = fs::read_dir(&dir) else {
        return;
    };
    let ps = Command::new("/bin/ps")
        .args(["-axo", "command="])
        .output()
        .map(|o| String::from_utf8_lossy(&o.stdout).into_owned());
    let Ok(ps) = ps else {
        eprintln!(
            "{}",
            json!({"event":"host_cache.prune_skipped","reason":"ps failed"})
        );
        return;
    };
    let agent = std::env::var_os("HOME")
        .and_then(|h| {
            fs::read_to_string(PathBuf::from(h).join("Library/LaunchAgents/com.freddai.host.plist"))
                .ok()
        })
        .unwrap_or_default();
    let mut pruned = 0usize;
    let age_of = |entry: &fs::DirEntry| {
        entry
            .metadata()
            .ok()
            .and_then(|m| m.created().or_else(|_| m.modified()).ok())
            .and_then(|t| t.elapsed().ok())
    };
    let mut entries: Vec<_> = entries
        .flatten()
        .filter(|e| {
            e.path().extension().is_some_and(|x| x == "app")
                && !e.file_name().to_string_lossy().starts_with('.')
        })
        .collect();
    entries.sort_by_key(|e| age_of(e).unwrap_or_default());
    for (rank, entry) in entries.iter().enumerate() {
        let path = entry.path();
        if age_of(entry).is_none_or(|age| !host_copy_expired(age, rank)) {
            continue;
        }
        let needle = path.to_string_lossy();
        let canon = fs::canonicalize(&path)
            .map(|p| p.to_string_lossy().into_owned())
            .unwrap_or_default();
        if ps.contains(needle.as_ref())
            || (!canon.is_empty() && ps.contains(&canon))
            || agent.contains(needle.as_ref())
        {
            continue;
        }
        lsregister_unregister(&path);
        match fs::remove_dir_all(&path) {
            Ok(()) => pruned += 1,
            Err(e) => eprintln!(
                "{}",
                json!({"event":"host_cache.prune_failed","path":needle,"error":e.to_string()})
            ),
        }
    }
    eprintln!("{}", json!({"event":"host_cache.pruned","count":pruned}));
}
pub(crate) fn host_binary(root: &std::path::Path) -> Result<PathBuf, String> {
    let exe = std::env::current_exe().map_err(|e| e.to_string())?;
    cache_host_binary(&exe, root)
}
fn cache_host_binary(exe: &std::path::Path, root: &std::path::Path) -> Result<PathBuf, String> {
    let data = fs::read(exe).map_err(|e| e.to_string())?;
    let dir = root.join("host-binaries");
    fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    let name = format!("freddai-{:x}", Sha256::digest(&data));
    // A bundle-signed Mach-O requires its signed Info.plist and resources.
    // Keep the whole bundle so the detached host remains valid after app updates.
    #[cfg(target_os = "macos")]
    if let Some(bundle) = exe
        .parent()
        .and_then(|p| p.parent())
        .and_then(|p| p.parent())
        .filter(|p| p.extension().is_some_and(|ext| ext == "app"))
    {
        let target = dir.join(format!("{name}.app"));
        if !target.exists() {
            let stage = dir.join(format!(".{name}-{}.app", std::process::id()));
            let result = (|| {
                let copy = Command::new("/usr/bin/ditto")
                    .arg(bundle)
                    .arg(&stage)
                    .output()
                    .map_err(|e| e.to_string())?;
                if !copy.status.success() {
                    return Err(format!(
                        "Cannot cache signed host bundle: {}",
                        String::from_utf8_lossy(&copy.stderr)
                    ));
                }
                verify_bundle(&stage)?;
                fs::rename(&stage, &target).map_err(|e| e.to_string())
            })();
            if result.is_err() {
                let _ = fs::remove_dir_all(&stage);
            }
            result?;
            // The copy shares the app's bundle id; keep LaunchServices from resolving it.
            lsregister_unregister(&target);
        }
        verify_bundle(&target)?;
        return fs::canonicalize(
            target
                .join("Contents/MacOS")
                .join(exe.file_name().ok_or("Missing executable name")?),
        )
        .map_err(|e| e.to_string());
    }
    // Unbundled development executables do not depend on a bundle Info.plist.
    let target = dir.join(if cfg!(windows) {
        format!("{name}.exe")
    } else {
        name
    });
    if !target.exists() {
        fs::copy(exe, &target).map_err(|e| e.to_string())?;
    }
    fs::canonicalize(target).map_err(|e| e.to_string())
}
#[cfg(target_os = "macos")]
fn verify_bundle(bundle: &std::path::Path) -> Result<(), String> {
    let check = Command::new("/usr/bin/codesign")
        .args(["--verify", "--deep", "--strict"])
        .arg(bundle)
        .output()
        .map_err(|e| e.to_string())?;
    if !check.status.success() {
        return Err(format!(
            "Cached host signature is invalid: {}",
            String::from_utf8_lossy(&check.stderr)
        ));
    }
    Ok(())
}
// Windows GetModuleFileName (current_exe) and canonicalize can spell the same
// executable differently (notably the \\?\ prefix). Compare resolved paths there.
fn host_build_matches(build: Option<&str>, binary: &std::path::Path) -> bool {
    if build == binary.to_str() {
        return true;
    }
    #[cfg(windows)]
    if let Some(build) = build {
        if let (Ok(actual), Ok(expected)) = (fs::canonicalize(build), fs::canonicalize(binary)) {
            return actual == expected;
        }
    }
    false
}
#[cfg(all(test, windows))]
mod windows_host_identity_tests {
    use super::*;
    #[test]
    fn extended_and_regular_executable_paths_identify_the_same_host() {
        let exe = std::env::current_exe().unwrap();
        let canonical = fs::canonicalize(&exe).unwrap();
        let extended = canonical.to_str().unwrap();
        let regular = extended
            .strip_prefix(r"\\?\")
            .expect("Windows canonical path prefix");
        assert!(host_build_matches(Some(regular), &canonical));
        assert!(host_build_matches(
            Some(extended),
            std::path::Path::new(regular)
        ));
        assert!(!host_build_matches(None, &canonical));
        assert!(!host_build_matches(
            Some("missing-other-build.exe"),
            &canonical
        ));
    }
}
fn ensure_host(host: &Host) -> Result<(), String> {
    let mut last = host.upgrade_attempt.lock().unwrap();
    *last = Some(std::time::Instant::now());
    ensure_host_inner(host, None)
}
fn ensure_host_inner(host: &Host, running: Option<usize>) -> Result<(), String> {
    let result = ensure_host_core(host, running);
    if let Err(e) = &result {
        host.log_upgrade("host_upgrade.failed", e, running);
    }
    result
}
/// How long to wait for a previous host (shutting down or still starting) to release `host.lock`.
const WORKSPACE_RELEASE_DEADLINE: Duration = Duration::from_secs(15);
#[derive(Debug, PartialEq)]
enum WorkspaceWait {
    /// The workspace lock is free: safe to spawn a host.
    FreeToSpawn,
    /// A host with the expected build is already serving: do not spawn.
    HostRunning,
}
/// Block until `<root>/host.lock` is free, or a correct host is already answering.
/// Spawning while an old host still holds the lock makes the new host exit 1 ("already owns").
fn wait_for_workspace_release(host: &Host, deadline: Duration) -> Result<WorkspaceWait, String> {
    use fs2::FileExt;
    let start = std::time::Instant::now();
    let mut logged = false;
    let mut watch = crate::storage_upgrade::Watch::new();
    loop {
        if freddai_core::host::call(&host.root, "hello", json!({}))
            .is_ok_and(|reply| host_build_matches(reply["build"].as_str(), &host.binary))
        {
            host.upgrade_resolved();
            watch.finish(None);
            return Ok(WorkspaceWait::HostRunning);
        }
        let probe = fs::OpenOptions::new()
            .create(true)
            .read(true)
            .write(true)
            .truncate(false)
            .open(host.root.join("host.lock"))
            .map_err(|e| format!("Cannot open the workspace lock: {e}"))?;
        if probe.try_lock_exclusive().is_ok() {
            let _ = FileExt::unlock(&probe);
            watch.finish(None);
            return Ok(WorkspaceWait::FreeToSpawn);
        }
        drop(probe);
        if !logged {
            logged = true;
            host.log_upgrade(
                "host_upgrade.waiting_for_lock",
                "workspace lock held by another host",
                None,
            );
        }
        // A host that is importing or migrating storage heartbeats; wait while it does.
        let upgrading = crate::storage_upgrade::storage_upgrade_status(&host.root)
            .filter(|s| crate::storage_upgrade::pid_alive(s.pid));
        if let Some(status) = upgrading {
            watch.live(status);
        } else if start.elapsed() >= deadline {
            watch.finish(Some("workspace still locked"));
            return Err(format!(
                "A background host still holds the workspace after {} s while it is shutting down or starting. Quit Freddai (⌘Q) and reopen it from Applications.",
                deadline.as_secs().max(1)
            ));
        }
        std::thread::sleep(Duration::from_millis(100));
    }
}
fn ensure_host_core(host: &Host, running: Option<usize>) -> Result<(), String> {
    let binary = host.binary.clone();
    if let Ok(reply) = freddai_core::host::call(&host.root, "hello", json!({})) {
        if reply["version"] == freddai_core::host::VERSION
            && host_build_matches(reply["build"].as_str(), &binary)
        {
            host.replace_if_session_stale();
            host.upgrade_resolved();
            return Ok(());
        }
        if let Err(e) = freddai_core::host::call(&host.root, "upgrade_idle", json!({})) {
            host.log_upgrade("host_upgrade.deferred", &e, running);
            // A busy old-build host may wait for its agents, but not one left over from a previous
            // login session: its agents cannot reach the Keychain, so waiting would never end well.
            host.replace_if_session_stale();
            return Ok(());
        }
        std::thread::sleep(Duration::from_millis(300));
    }
    host.guard_start()?;
    if let WorkspaceWait::HostRunning =
        wait_for_workspace_release(host, WORKSPACE_RELEASE_DEADLINE)?
    {
        return Ok(());
    }
    let mut cmd = freddai_core::platform::quiet_command(binary);
    cmd.arg("--host")
        .arg(&host.root)
        .current_dir(&host.root)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::inherit());
    #[cfg(unix)]
    {
        use std::os::unix::process::CommandExt;
        unsafe {
            cmd.pre_exec(|| {
                if libc::setsid() < 0 {
                    return Err(std::io::Error::last_os_error());
                }
                Ok(())
            });
        }
    }
    #[cfg(windows)]
    {
        let log_path = host.root.join("host.log");
        let log = fs::OpenOptions::new()
            .create(true)
            .append(true)
            .open(log_path)
            .map_err(|e| e.to_string())?;
        cmd.stderr(Stdio::from(log));
    }
    let mut child = cmd.spawn().map_err(|e| e.to_string())?;
    let mut watch = crate::storage_upgrade::Watch::new();
    let child_pid = child.id();
    let mut ticks = 0;
    while ticks < 50 {
        if let Some(status) = child.try_wait().map_err(|e| e.to_string())? {
            // Another host may have won the race for the workspace lock and be serving already.
            if freddai_core::host::call(&host.root, "hello", json!({}))
                .is_ok_and(|reply| host_build_matches(reply["build"].as_str(), &host.binary))
            {
                host.upgrade_resolved();
                watch.finish(None);
                return Ok(());
            }
            watch.finish(Some("host exited"));
            if status.code() == Some(3) {
                host.latch_storage_failure(crate::storage_upgrade::take_host_storage_error(
                    &host.root,
                ));
            }
            let lock_hint = match status.code() {
                Some(1) => " The workspace lock was held by another host process.",
                Some(3) => " Freddai could not open or import its workspace database (storage error). Your threads were not loaded and workspace.json was left untouched.",
                _ => "",
            };
            return Err(format!(
                "Background host exited during startup ({status}).{lock_hint} {}",
                if cfg!(windows) {
                    format!("See {} for details.", host.root.join("host.log").display())
                } else {
                    "See ~/Library/Logs/Freddai/native.log for details.".into()
                }
            ));
        }
        if freddai_core::host::call(&host.root, "hello", json!({}))
            .is_ok_and(|reply| host_build_matches(reply["build"].as_str(), &host.binary))
        {
            std::thread::spawn(move || {
                let _ = child.wait();
            });
            host.upgrade_resolved();
            watch.finish(None);
            return Ok(());
        }
        // While this host reports storage-upgrade progress, the startup budget does not tick.
        if let Some(status) =
            crate::storage_upgrade::read_raw(&host.root).filter(|s| s.pid == child_pid)
        {
            if status.is_live(crate::storage_upgrade::now_ms()) {
                watch.live(status);
                std::thread::sleep(Duration::from_millis(100));
                continue;
            }
            let last = watch.last().unwrap_or(&status).describe();
            eprintln!(
                "{}",
                json!({"event": "storage_upgrade.stalled", "last": last, "pid": child_pid})
            );
            let message = format!("The background host stopped reporting progress while upgrading storage (last: {last}). See ~/Library/Logs/Freddai/native.log.");
            watch.finish(Some(&message));
            host.latch_storage_failure(crate::storage_upgrade::StartFailure {
                code: "storage.upgrade_stalled".into(),
                message: message.clone(),
            });
            host.reap_start_child(child);
            return Err(message);
        }
        if watch.active() {
            // Upgrade finished (file removed): the host is about to open its socket. Give it a fresh budget.
            watch.finish(None);
            ticks = 0;
        }
        ticks += 1;
        std::thread::sleep(Duration::from_millis(100));
    }
    host.reap_start_child(child);
    Err("Background host did not start. An older active host may need stopping before this upgrade.".into())
}
/// Threads interrupted by "Restart now", persisted so the list survives the host swap.
const RESTART_RESUME_FILE: &str = "restart-resume.json";
/// A resume list older than this belongs to a restart nobody is waiting on any more.
const RESTART_RESUME_MAX_AGE_MS: u64 = 10 * 60 * 1000;
fn running_session_ids(reply: &Value) -> Vec<String> {
    reply["sessions"].as_array().map_or_else(Vec::new, |s| {
        s.iter()
            .filter(|x| {
                matches!(
                    x["status"].as_str(),
                    Some("running" | "starting" | "waiting")
                )
            })
            .filter_map(|x| x["id"].as_str().map(String::from))
            .collect()
    })
}
fn write_restart_resume(root: &Path, ids: &[String]) -> Result<(), String> {
    let mut all = read_restart_resume(root);
    for id in ids {
        if !all.contains(id) {
            all.push(id.clone());
        }
    }
    let body = json!({"at": crate::storage_upgrade::now_ms(), "threads": all}).to_string();
    fs::write(root.join(RESTART_RESUME_FILE), body)
        .map_err(|e| format!("Cannot record the threads to resume: {e}"))
}
/// Thread ids waiting to be resumed; a stale or unreadable file counts as empty.
pub(crate) fn read_restart_resume(root: &Path) -> Vec<String> {
    let Ok(text) = fs::read_to_string(root.join(RESTART_RESUME_FILE)) else {
        return vec![];
    };
    let Ok(v) = serde_json::from_str::<Value>(&text) else {
        return vec![];
    };
    let at = v["at"].as_u64().unwrap_or(0);
    if crate::storage_upgrade::now_ms().saturating_sub(at) > RESTART_RESUME_MAX_AGE_MS {
        return vec![];
    }
    v["threads"].as_array().map_or_else(Vec::new, |a| {
        a.iter()
            .filter_map(|x| x.as_str().map(String::from))
            .collect()
    })
}
#[cfg(unix)]
fn descendant_pids(root_pid: u32) -> Vec<u32> {
    let Ok(out) = Command::new("/bin/ps")
        .args(["-A", "-o", "pid=,ppid="])
        .output()
    else {
        return vec![];
    };
    let rows: Vec<(u32, u32)> = String::from_utf8_lossy(&out.stdout)
        .lines()
        .filter_map(|l| {
            let mut it = l.split_whitespace();
            Some((it.next()?.parse().ok()?, it.next()?.parse().ok()?))
        })
        .collect();
    let mut found = vec![root_pid];
    let mut i = 0;
    while i < found.len() {
        let parent = found[i];
        for (pid, ppid) in &rows {
            if *ppid == parent && !found.contains(pid) {
                found.push(*pid);
            }
        }
        i += 1;
    }
    found.remove(0);
    found
}
/// Pids (other than ours) that have the workspace lock file open: the running host.
#[cfg(unix)]
fn host_pids(root: &Path) -> Vec<u32> {
    let Ok(out) = Command::new("/usr/sbin/lsof")
        .arg("-t")
        .arg(root.join("host.lock"))
        .output()
    else {
        return vec![];
    };
    String::from_utf8_lossy(&out.stdout)
        .lines()
        .filter_map(|l| l.trim().parse::<u32>().ok())
        .filter(|p| *p != std::process::id())
        .collect()
}
/// Terminate the old host (SIGTERM, then SIGKILL after 5 s) and the agent CLIs it spawned. Returns the
/// pids killed, or an error when no host process could be found.
#[cfg(unix)]
fn terminate_old_host(root: &Path) -> Result<Vec<u32>, String> {
    let hosts = host_pids(root);
    if hosts.is_empty() {
        return Err("no host process holds the workspace lock".into());
    }
    // CLI children are in their own process groups, so find them by ancestry before the host dies.
    // Anything that started its own session (preview servers) is meant to outlive the host.
    let children: Vec<u32> = hosts
        .iter()
        .flat_map(|h| descendant_pids(*h))
        .filter(|p| unsafe { libc::getsid(*p as i32) } != *p as i32)
        .collect();
    for h in &hosts {
        unsafe {
            libc::kill(*h as i32, libc::SIGTERM);
        }
    }
    let deadline = std::time::Instant::now() + Duration::from_secs(5);
    while hosts.iter().any(|h| crate::storage_upgrade::pid_alive(*h))
        && std::time::Instant::now() < deadline
    {
        std::thread::sleep(Duration::from_millis(100));
    }
    for h in &hosts {
        if crate::storage_upgrade::pid_alive(*h) {
            unsafe {
                libc::kill(*h as i32, libc::SIGKILL);
            }
        }
    }
    for c in &children {
        unsafe {
            libc::killpg(*c as i32, libc::SIGKILL);
            libc::kill(*c as i32, libc::SIGKILL);
        }
    }
    let mut all = hosts;
    all.extend(children);
    // Let the OS release the lock and socket.
    std::thread::sleep(Duration::from_millis(300));
    Ok(all)
}
#[cfg(not(unix))]
fn terminate_old_host(_root: &Path) -> Result<Vec<u32>, String> {
    Err("forced termination is not supported on this platform".into())
}
/// Apply a pending host update now, interrupting running threads. The host stops and persists its
/// sessions, exits, and the installed binary is started in its place. If the host cannot stop
/// cleanly it is terminated, loudly. Returns `{interrupted, resume, forced}`: the thread ids to
/// resume once the new host is up (also persisted in `restart-resume.json` until the UI confirms).
pub(crate) fn force_upgrade_host(host: &Host) -> Result<Value, String> {
    let result = (|| {
        // Record who is running before anything stops, so the new host's boot recovery cannot lose them.
        let running = freddai_core::host::call(
            &host.root,
            "snapshot_since",
            json!({"revision": 0, "hostId": null, "openThreads": []}),
        )
        .map(|r| running_session_ids(&r))
        .unwrap_or_default();
        write_restart_resume(&host.root, &running)?;
        let mut forced = false;
        let interrupted = match freddai_core::host::call(&host.root, "upgrade_force", json!({})) {
            Ok(reply) => {
                let n = reply["interrupted"].as_u64().unwrap_or(0) as usize;
                // Wait for the old host to release its socket before starting the installed one.
                for _ in 0..50 {
                    if freddai_core::host::call(&host.root, "hello", json!({})).is_err() {
                        break;
                    }
                    std::thread::sleep(Duration::from_millis(100));
                }
                n
            }
            Err(reason) => {
                forced = true;
                match terminate_old_host(&host.root) {
                    Ok(killed) => eprintln!(
                        "{}",
                        json!({"event": "host.restart_forced", "reason": reason, "remaining": running, "killed_pids": killed})
                    ),
                    Err(why) => {
                        eprintln!(
                            "{}",
                            json!({"event": "host.restart_forced", "reason": reason, "remaining": running, "terminate_failed": why})
                        );
                        let _ = fs::remove_file(host.root.join(RESTART_RESUME_FILE));
                        return Err(format!("{reason}. The old host could not be terminated ({why}). Quit Freddai (⌘Q) and reopen it from Applications."));
                    }
                }
                running.len()
            }
        };
        ensure_host_inner(host, None)?;
        Ok(
            json!({"interrupted": interrupted, "resume": read_restart_resume(&host.root), "forced": forced}),
        )
    })();
    match &result {
        Ok(v) => eprintln!(
            "{}",
            json!({"event": "host_upgrade.forced", "interrupted": v["interrupted"], "forced": v["forced"]})
        ),
        Err(e) => eprintln!(
            "{}",
            json!({"event": "host_upgrade.force_failed", "reason": e})
        ),
    }
    result
}
/// The UI finished auto-resuming: log the outcome and drop the persisted list.
#[tauri::command]
fn restart_resume_done(h: State<'_, Host>, resumed: usize, failed: Vec<String>) {
    eprintln!(
        "{}",
        json!({"event": "host.restart_resumed", "count": resumed, "failed": failed})
    );
    let _ = fs::remove_file(h.root.join(RESTART_RESUME_FILE));
}
/// Error text while the host is upgrading storage; the UI treats it as a state, not a failure.
const STORAGE_UPGRADING: &str = "Upgrading storage…";
#[tauri::command]
fn storage_upgrade_status(h: State<'_, Host>) -> Option<crate::storage_upgrade::Status> {
    crate::storage_upgrade::storage_upgrade_status(&h.root)
}
#[tauri::command]
fn storage_start_failure(h: State<'_, Host>) -> Option<crate::storage_upgrade::StartFailure> {
    h.start_latch.lock().unwrap().current()
}
/// Explicit "Try again" after a storage error: clears the latch and starts the host once.
#[tauri::command]
async fn retry_host_start(h: State<'_, Host>) -> Result<(), String> {
    let host = h.inner().clone();
    tauri::async_runtime::spawn_blocking(move || retry_host_start_blocking(&host))
        .await
        .map_err(|e| e.to_string())?
}
fn retry_host_start_blocking(host: &Host) -> Result<(), String> {
    let cleared = host.start_latch.lock().unwrap().clear();
    eprintln!(
        "{}",
        json!({"event": "host_start.retry_requested", "previous_code": cleared.as_ref().map(|f| f.code.as_str())})
    );
    // A prior attempt's detached host may still be starting; a fresh error file must not be mistaken for it.
    let _ = fs::remove_file(host.root.join(crate::storage_upgrade::START_ERROR_FILE));
    ensure_host(host)?;
    // Startup skipped these when the first attempt failed.
    if startup_status() {
        configure_start_at_login(host, true)?;
    }
    #[cfg(target_os = "macos")]
    crate::companion_server::ensure(host.root.clone(), host.binary.clone())?;
    eprintln!("{}", json!({"event": "host_start.retry_succeeded"}));
    Ok(())
}
/// The pending "macOS started a new login session" notice, if the host was replaced (or the replacement failed).
#[tauri::command]
fn host_session_restart_notice(h: State<'_, Host>) -> Option<Value> {
    h.session_restart.lock().unwrap().notice.clone()
}
/// The UI showed the notice (and finished resuming): drop it.
#[tauri::command]
fn host_session_restart_ack(h: State<'_, Host>) {
    h.session_restart.lock().unwrap().notice = None;
}
#[tauri::command]
async fn restart_host_now(h: State<'_, Host>) -> Result<Value, String> {
    let host = h.inner().clone();
    tauri::async_runtime::spawn_blocking(move || force_upgrade_host(&host))
        .await
        .map_err(|e| e.to_string())?
}
/// One socket round trip per call. A hello is only needed to (re)start an unreachable host, so it
/// runs on the error path, never per poll.
pub(crate) fn call_with_recovery(host: &Host, method: &str, p: Value) -> Result<Value, String> {
    match freddai_core::host::call(&host.root, method, p.clone()) {
        result if method == "snapshot_since" && match &result {
            Err(e) => e.contains("Unknown host command"),
            Ok(reply) => !host_build_matches(reply["build"].as_str(), &host.binary),
        } => {
            // Polling must retry after a startup upgrade was deferred by active work.
            // Otherwise the full-database compatibility fallback can remain active forever.
            let running = result.as_ref().map_or(0, running_sessions);
            if host.retry_idle_upgrade(running)? {
                freddai_core::host::call(&host.root, method, p)
            } else {
                result
            }
        }
        Err(e) if e.contains("host is unavailable") && crate::storage_upgrade::storage_upgrade_status(&host.root).is_some() => {
            // The host is importing/migrating storage; ensure_host is already waiting on it. Do not queue behind it.
            Err(STORAGE_UPGRADING.into())
        }
        Err(e) if e.contains("host is unavailable") => {
            ensure_host(host)?;
            freddai_core::host::call(&host.root, method, p)
        }
        Err(e) if method == "thread_action" && e == "Unknown thread action"
            && matches!(p["action"].as_str(), Some("purge" | "archive" | "delete" | "restore" | "unarchive" | "move" | "pin" | "unpin" | "clear_status" | "dismiss_failure")) => {
            // A preserved host can outlive the UI that introduced this action.
            // Upgrade only through the host's idle handshake; never stop active work.
            ensure_host(host)?;
            match freddai_core::host::call(&host.root, method, p) {
                Err(e) if e == "Unknown thread action" => Err(
                    "The background host needs an update before this thread can be changed. Let active work finish, save your draft, then quit and reopen Freddai and try again.".into()
                ),
                other => other,
            }
        }
        Err(e) if (matches!(method, "steer_message" | "stop_background_task") && e.contains("Unknown host command"))
            || (method == "queue_action" && matches!(p["action"].as_str(), Some("steer" | "interrupt" | "edit" | "move")) && e == "Unknown queue action") => {
            Err("The background host needs an update for steering, stopping sub-agents and queue editing. Let active work finish, save your draft, then quit and reopen Freddai.".into())
        }
        other => other,
    }
}
#[tauri::command]
fn vscode_available() -> bool {
    crate::project_editor::available()
}
#[tauri::command]
async fn open_project_vscode(h: State<'_, Host>, project: String) -> Result<(), String> {
    let snapshot = metadata_snapshot(h.inner().clone()).await?;
    let db =
        serde_json::from_value(snapshot).map_err(|e| format!("Could not read projects: {e}"))?;
    tauri::async_runtime::spawn_blocking(move || crate::project_editor::open(&db, &project))
        .await
        .map_err(|e| e.to_string())?
}
/// Projects, accounts, queues, schedules and session metadata without any transcript. The unscoped
/// `snapshot` serialises every message of every thread and exceeds the host reply cap on large workspaces.
pub(crate) async fn metadata_snapshot(host: Host) -> Result<Value, String> {
    tauri::async_runtime::spawn_blocking(move || {
        match call_with_recovery(&host, "companion_snapshot", json!({"thread": null})) {
            // Hosts older than 1.0.2: the scoped desktop projection (bodies dropped, reply read incrementally).
            Err(e) if e.contains("Unknown host command") => call_with_recovery(
                &host,
                "snapshot_since",
                json!({"revision": 0, "hostId": null, "openThreads": []}),
            ),
            other => other,
        }
    })
    .await
    .map_err(|e| e.to_string())?
}
/// Set when the account order changes so the next `snapshot_since` is answered with a full snapshot
/// (an "unchanged" reply would never carry the re-sorted accounts).
pub(crate) static ACCOUNT_ORDER_DIRTY: std::sync::atomic::AtomicBool =
    std::sync::atomic::AtomicBool::new(false);
/// Rewrites the host's bare `Unknown host command: <m>` (a stale host that predates the command) into guidance the user can act on.
fn explain_rpc_error(method: &str, err: &str) -> String {
    if method != "snapshot_since" && err.contains("Unknown host command") {
        return format!("Freddai's background host is still running the previous version, so \"{method}\" is not available yet. Click \"Restart now\" in the update banner (or quit and reopen Freddai) and try again. (host said: {err})");
    }
    err.to_string()
}
fn truncate_chars(s: &str, max: usize) -> String {
    if s.chars().count() <= max {
        s.to_string()
    } else {
        format!("{}…", s.chars().take(max).collect::<String>())
    }
}
/// Thread actions go through the stale-host recovery path so an action the running host predates
/// (e.g. `dismiss_failure`) fails with an explanation instead of a bare "Unknown thread action".
fn host_call_for_rpc(host: &Host, method: &str, p: Value) -> Result<Value, String> {
    if method == "thread_action" {
        call_with_recovery(host, method, p)
    } else if method == "launch" {
        // Every desktop and satellite launch passes here: a private launch must never reach a host that ignores it.
        crate::companion_operations::launch_checked(&host.root, p)
    } else {
        freddai_core::host::call(&host.root, method, p)
    }
}
pub(crate) async fn rpc(host: Host, method: &'static str, p: Value) -> Result<Value, String> {
    let called = std::time::Instant::now();
    tauri::async_runtime::spawn_blocking(move || {
        let queue_ms = freddai_core::timing::ms(called);
        // An old-build host still classifies and reserve-holds the owner's Master Chief messages: ask it the way that does neither.
        if let Some(result) = freddai_core::chief_hold_release::send_if_old_host(&host.root, method, &p) {
            return result;
        }
        if method == "commander_proposal_respond" {
            let result = host_call_for_rpc(&host, method, p);
            freddai_core::chief_hold_release::notify_failed_approval_if_old_host(&host.root, method, &result);
            return result;
        }
        if method == "snapshot" || method == "snapshot_since" {
            let call_start = std::time::Instant::now();
            let force_full = method == "snapshot_since" && ACCOUNT_ORDER_DIRTY.swap(false, std::sync::atomic::Ordering::SeqCst);
            // Revision 0 forces a complete (but still openThreads-scoped) reply; the unscoped `snapshot` would exceed the reply cap.
            let params = if force_full { let mut q = p.clone(); q["revision"] = json!(0); q["hostId"] = Value::Null; q } else { p.clone() };
            let mut result = match call_with_recovery(&host, method, params) {
                // A host started by an older build has no incremental snapshot; use the full one.
                // Revision 0 and host id "legacy" make the client replace its whole state each poll.
                Err(e) if method == "snapshot_since" && e.contains("Unknown host command") => {
                    let mut full = call_with_recovery(&host, "snapshot", p.clone())?;
                    full["revision"] = json!(0);
                    full["hostId"] = json!("legacy");
                    full["full"] = json!(true);
                    full["host_update_pending"] = json!(true);
                    full
                }
                Ok(mut full) if force_full => {
                    // Account order changed: replace the client's whole state once so it sees the re-sorted accounts.
                    full["revision"] = json!(0);
                    full["hostId"] = json!("reorder");
                    full["full"] = json!(true);
                    let hello = freddai_core::host::call(&host.root, "hello", json!({}))?;
                    full["host_update_pending"] = json!(!host_build_matches(hello["build"].as_str(), &host.binary));
                    full
                }
                other => other?,
            };
            // A broken order file must be loud, not silently ignored.
            match crate::thread_list_settings::load_account_order(&host.root) {
                Ok(Some(order)) => {
                    if let Some(accounts) = result.get_mut("accounts").and_then(|a| a.as_array_mut()) {
                        crate::thread_list_settings::order_accounts_json(accounts, &order);
                    }
                }
                Ok(None) => {}
                Err(e) => eprintln!("[account_order] unreadable account-order.json: {e}"),
            }
            let call_ms = freddai_core::timing::ms(call_start);
            let mut hello_ms = 0.0;
            if method == "snapshot" {
                let h2 = std::time::Instant::now();
                let hello = freddai_core::host::call(&host.root, "hello", json!({}))?;
                hello_ms = freddai_core::timing::ms(h2);
                result["host_update_pending"] = json!(!host_build_matches(hello["build"].as_str(), &host.binary));
            } else if result.get("host_update_pending").is_none() {
                result["host_update_pending"] = json!(!host_build_matches(result["build"].as_str(), &host.binary));
            }
            static LAST: std::sync::Mutex<Option<std::time::Instant>> = std::sync::Mutex::new(None);
            let gap = {
                let mut last = LAST.lock().unwrap();
                let gap = last.map(|t| called.duration_since(t).as_secs_f64() * 1000.0);
                *last = Some(called);
                gap
            };
            freddai_core::timing::log(
                "app",
                format_args!(
                    "ev=tauri_snapshot method={method} total_ms={:.2} spawn_queue_ms={queue_ms:.2} snapshot_call_ms={call_ms:.2} hello_ms={hello_ms:.2} unchanged={} gap_since_prev_call_ms={}",
                    freddai_core::timing::ms(called),
                    result["unchanged"].as_bool().unwrap_or(false),
                    gap.map(|g| format!("{g:.1}")).unwrap_or_else(|| "none".into())
                ),
            );
            // Real host capabilities (its hello), never compile-time: the host may predate this app until restarted.
            let capabilities = crate::companion_operations::host_capabilities(&host.root);
            if !capabilities.is_null() { result["host_capabilities"] = capabilities; }
            if result["desktopProjection"] != true {
                if let Some(open) = p.get("openThreads").filter(|v| v.is_array()) {
                    let ids: Vec<String> = serde_json::from_value(open.clone()).map_err(|e| e.to_string())?;
                    freddai_core::desktop_snapshot::project_legacy(&mut result, &ids);
                }
            }
            return Ok(result);
        }
        let result = host_call_for_rpc(&host, method, p)
            .map_err(|e| explain_rpc_error(method, &e));
        let total_ms = freddai_core::timing::ms(called);
        match &result {
            // Failures always log; successes only when slow or a thread action.
            Err(e) => freddai_core::timing::log("app", format_args!("ev=tauri_rpc method={method} total_ms={total_ms:.2} spawn_queue_ms={queue_ms:.2} ok=false error={:?}", truncate_chars(e, 200))),
            Ok(_) if method == "thread_action" || total_ms >= 250.0 => freddai_core::timing::log("app", format_args!("ev=tauri_rpc method={method} total_ms={total_ms:.2} spawn_queue_ms={queue_ms:.2} ok=true")),
            Ok(_) => {}
        }
        result
    })
    .await
    .map_err(|e| e.to_string())?
}
/// Desktop side-panel preview (docs/preview-tunnel.md): makes sure the dev server behind a localhost URL is
/// running, restarting a shared one if its agent's process group died. Returns `{status, url}` with status
/// `listening`; `preview_server_confirm`/`preview_server_starting` are errors the UI handles (confirm shows a Start button, starting retries every 2 s); errors are `"<code>: <detail>"` strings.
#[tauri::command]
async fn preview_open(
    h: State<'_, Host>,
    thread_id: String,
    url: String,
    start: Option<bool>,
) -> Result<Value, String> {
    let root = h.root.clone();
    let projects = project_dev_servers_or_none(h.inner().clone()).await;
    let result = tauri::async_runtime::spawn_blocking(move || {
        preview_open_blocking(
            &root,
            &url,
            start.unwrap_or(false),
            std::time::Duration::from_secs(5),
            &projects,
        )
    })
    .await
    .map_err(|e| e.to_string())?;
    match &result {
        Ok(v) => eprintln!(
            "preview_desktop_open thread={thread_id} port={} status={}",
            v["port"],
            v["status"].as_str().unwrap_or("?")
        ),
        Err(e) => eprintln!("preview_desktop_open thread={thread_id} status=error error={e:?}"),
    }
    result
}
fn preview_open_blocking(
    root: &std::path::Path,
    url: &str,
    start: bool,
    wait: std::time::Duration,
    projects: &[freddai_core::project_server::Entry],
) -> Result<Value, String> {
    let (port, path) = crate::preview_host::parse_localhost_url(url)
        .map_err(|e| format!("{e}: expected http://localhost:<port>"))?;
    crate::preview_host::import_shared(root);
    freddai_core::preview_grants::check_port(port as u64)
        .map_err(|reason| format!("preview_not_granted: {reason}"))?;
    let normalized = format!("http://localhost:{port}{path}");
    let ready = json!({"status": "listening", "url": normalized, "port": port});
    if freddai_core::preview_grants::is_listening(port) {
        return Ok(ready);
    }
    // A project's dev-server port is always granted (the 12 h share expiry must not break its links) and
    // starts with the project's command. Otherwise only a shared port can carry a command.
    let project = freddai_core::project_server::for_port(projects, port);
    if project.is_none() && !crate::preview_host::is_granted(port) {
        return Err(format!(
            "preview_port_unreachable: nothing listening on {port}"
        ));
    }
    // `preview_server_confirm` and `preview_server_starting` come back as Err strings; the UI handles both.
    crate::preview_host::server_status(root, port, start, wait, project)?;
    Ok(ready)
}

/// Projects with a dev server, from the host. Errors are `project_server_unavailable: ...`.
pub(crate) async fn project_dev_servers(
    host: Host,
) -> Result<Vec<freddai_core::project_server::Entry>, String> {
    let reply = rpc(host, "project_dev_servers", json!({}))
        .await
        .map_err(|e| {
            eprintln!(
                "{}",
                json!({"event": "project_server.list_failed", "reason": e})
            );
            format!("project_server_unavailable: {e}")
        })?;
    freddai_core::project_server::parse(reply)
}
/// For preview links only: a host that cannot list project servers is logged and treated as none, so
/// share-based previews keep working.
async fn project_dev_servers_or_none(host: Host) -> Vec<freddai_core::project_server::Entry> {
    project_dev_servers(host).await.unwrap_or_else(|e| {
        eprintln!(
            "{}",
            json!({"event": "project_server.preview_without_projects", "reason": e})
        );
        vec![]
    })
}
async fn project_server_blocking(
    host: Host,
    f: impl FnOnce(&std::path::Path, &[freddai_core::project_server::Entry]) -> Result<Value, String>
        + Send
        + 'static,
) -> Result<Value, String> {
    let root = host.root.clone();
    let entries = project_dev_servers(host).await?;
    tauri::async_runtime::spawn_blocking(move || f(&root, &entries))
        .await
        .map_err(|e| format!("project_server_failed: {e}"))?
}
/// Project dev servers (project menu + sidebar). Every command returns the status JSON of
/// `freddai_core::project_server`; errors are `"<code>: <detail>"`.
#[tauri::command]
async fn project_server_status(h: State<'_, Host>, project: String) -> Result<Value, String> {
    project_server_blocking(h.inner().clone(), move |root, e| {
        Ok(freddai_core::project_server::status(root, e, &project))
    })
    .await
}
#[tauri::command]
async fn project_server_start(h: State<'_, Host>, project: String) -> Result<Value, String> {
    project_server_blocking(h.inner().clone(), move |root, e| {
        freddai_core::project_server::start(root, e, &project, std::time::Duration::from_secs(5))
    })
    .await
}
#[tauri::command]
async fn project_server_stop(h: State<'_, Host>, project: String) -> Result<Value, String> {
    project_server_blocking(h.inner().clone(), move |root, e| {
        freddai_core::project_server::stop(root, e, &project)
    })
    .await
}
#[tauri::command]
async fn project_servers_status(h: State<'_, Host>) -> Result<Value, String> {
    project_server_blocking(h.inner().clone(), |root, e| {
        Ok(freddai_core::project_server::all_status(root, e))
    })
    .await
}
#[tauri::command]
pub(crate) async fn preview_port_listening(port: u16) -> Result<Value, String> {
    tauri::async_runtime::spawn_blocking(move || {
        freddai_core::project_server::port_listening(port as u64)
    })
    .await
    .map_err(|e| e.to_string())?
}
#[tauri::command]
async fn agent_config(h: State<'_, Host>, request: Value) -> Result<Value, String> {
    let request: freddai_core::agent_config::Request =
        serde_json::from_value(request).map_err(|e| format!("agent config request: {e}"))?;
    let root = h.root.clone();
    tauri::async_runtime::spawn_blocking(move || freddai_core::agent_config::handle(&root, request))
        .await
        .map_err(|e| e.to_string())?
}
/// Skills request with the Claude/Codex homes of Freddai's real accounts (from the host's account
/// list, never guessed from folders) merged into whatever the caller passed.
pub(crate) fn skills_with_accounts(
    host: &Host,
    mut request: freddai_core::skills::Request,
) -> Result<Value, String> {
    let snapshot = call_with_recovery(
        host,
        "snapshot_since",
        json!({"revision": 0, "hostId": null, "openThreads": [], "loadedThreads": []}),
    )
    .map_err(|e| format!("skills: cannot read the account list from the host: {e}"))?;
    let (claude, codex) = freddai_core::skills::account_homes(&host.root, &snapshot["accounts"]);
    for h in claude {
        if !request.claude_homes.contains(&h) {
            request.claude_homes.push(h);
        }
    }
    for h in codex {
        if !request.codex_homes.contains(&h) {
            request.codex_homes.push(h);
        }
    }
    freddai_core::skills::handle(&host.root, request)
}
#[tauri::command]
async fn skills(h: State<'_, Host>, request: Value) -> Result<Value, String> {
    let request: freddai_core::skills::Request =
        serde_json::from_value(request).map_err(|e| format!("skills request: {e}"))?;
    let host = h.inner().clone();
    tauri::async_runtime::spawn_blocking(move || skills_with_accounts(&host, request))
        .await
        .map_err(|e| e.to_string())?
}
#[tauri::command]
async fn git_history(path: String) -> Result<crate::git_history::GitHistory, String> {
    tauri::async_runtime::spawn_blocking(move || crate::git_history::read(&path))
        .await
        .map_err(|e| e.to_string())?
}
async fn git_blocking<T: Send + 'static>(
    f: impl FnOnce() -> Result<T, String> + Send + 'static,
) -> Result<T, String> {
    tauri::async_runtime::spawn_blocking(f)
        .await
        .map_err(|e| e.to_string())?
}
#[tauri::command]
async fn git_status(path: String) -> Result<crate::git_actions::GitStatusSummary, String> {
    git_blocking(move || crate::git_actions::status(&path)).await
}
#[tauri::command]
async fn git_diff_file(path: String, file: String, group: String) -> Result<String, String> {
    git_blocking(move || crate::git_actions::diff_file(&path, &file, &group)).await
}
#[tauri::command]
async fn git_stage(path: String, files: Option<Vec<String>>) -> Result<(), String> {
    git_blocking(move || match files {
        Some(f) => crate::git_actions::stage(&path, &f),
        None => crate::git_actions::stage_all(&path),
    })
    .await
}
#[tauri::command]
async fn git_unstage(path: String, files: Option<Vec<String>>) -> Result<(), String> {
    git_blocking(move || match files {
        Some(f) => crate::git_actions::unstage(&path, &f),
        None => crate::git_actions::unstage_all(&path),
    })
    .await
}
#[tauri::command]
async fn git_discard(
    path: String,
    file: String,
    group: String,
    code: String,
) -> Result<(), String> {
    git_blocking(move || crate::git_actions::discard(&path, &file, &group, &code)).await
}
#[tauri::command]
async fn git_commit(path: String, message: String, all: Option<bool>) -> Result<String, String> {
    git_blocking(move || crate::git_actions::commit(&path, &message, all.unwrap_or(false))).await
}
#[tauri::command]
async fn git_push(path: String) -> Result<String, String> {
    git_blocking(move || crate::git_actions::push(&path)).await
}
#[tauri::command]
async fn git_pull(path: String) -> Result<String, String> {
    git_blocking(move || crate::git_actions::pull(&path)).await
}
#[tauri::command]
async fn git_branches(path: String) -> Result<crate::git_actions::BranchList, String> {
    git_blocking(move || crate::git_actions::branches(&path)).await
}
#[tauri::command]
async fn git_switch_branch(path: String, name: String, create: Option<bool>) -> Result<(), String> {
    git_blocking(move || crate::git_actions::switch_branch(&path, &name, create.unwrap_or(false)))
        .await
}
#[tauri::command]
async fn git_pr_status(path: String) -> Result<crate::git_actions::PrStatus, String> {
    git_blocking(move || Ok(crate::git_actions::pr_status(&path))).await
}
#[tauri::command]
async fn git_create_pr(path: String, title: String, body: String) -> Result<String, String> {
    git_blocking(move || crate::git_actions::create_pr(&path, &title, &body)).await
}
#[tauri::command]
async fn git_ship_preview(path: String) -> Result<crate::git_actions::ShipPreview, String> {
    git_blocking(move || crate::git_actions::ship_preview(&path)).await
}
/// Starts an AI commit-message suggestion (project's default agent, side request); poll the state.
#[tauri::command]
async fn git_commit_message_start(
    h: State<'_, Host>,
    project: String,
    stat: String,
    diff: String,
) -> Result<Value, String> {
    rpc(
        h.inner().clone(),
        "commit_message_start",
        json!({"project":project,"stat":stat,"diff":diff}),
    )
    .await
}
#[tauri::command]
async fn git_commit_message_state(h: State<'_, Host>, project: String) -> Result<Value, String> {
    rpc(
        h.inner().clone(),
        "commit_message_state",
        json!({"project":project}),
    )
    .await
}
#[tauri::command]
pub(crate) async fn open_app_window(app: tauri::AppHandle, id: String) -> Result<(), String> {
    let base = app
        .config()
        .app
        .windows
        .first()
        .cloned()
        .ok_or("Missing window configuration")?;
    crate::app_windows::open(app, base, id).await
}

/// Temporary: lets the webview write drag diagnostics to stderr (-> ~/Library/Logs/Freddai/native.log).
#[tauri::command]
pub(crate) fn drag_debug_log(line: String) {
    eprintln!("[drag-debug] {line}");
}

/// Stable id of this install's data root, for the frontend's view-cache scope. Created once (random, 128-bit hex) in
/// `<root>/view-cache-identity` and read back afterwards, so it survives relaunch and moves with the data. A different
/// data root (another `FREDDAI_ROOT`, a fresh install) gets a different id, so cached views never cross roots.
pub(crate) fn local_view_cache_identity(root: &std::path::Path) -> Result<String, String> {
    let path = root.join("view-cache-identity");
    if let Ok(text) = fs::read_to_string(&path) {
        let id = text.trim();
        if id.len() == 32 && id.bytes().all(|b| b.is_ascii_hexdigit()) {
            return Ok(id.to_string());
        }
    }
    let mut bytes = [0u8; 16];
    rand::RngCore::fill_bytes(&mut rand::rngs::OsRng, &mut bytes);
    let id = hex::encode(bytes);
    fs::create_dir_all(root).map_err(|e| format!("view cache identity: {e}"))?;
    fs::write(&path, format!("{id}\n")).map_err(|e| format!("view cache identity: {e}"))?;
    Ok(id)
}

#[tauri::command]
pub(crate) fn view_cache_identity(h: State<'_, Host>) -> Result<Value, String> {
    Ok(json!({"kind": "local", "id": local_view_cache_identity(&h.root)?}))
}

/// Voice-call diagnostics from the webview (`voiceLog`): the frontend's console is not persisted on desktop, so each line is written to stderr (-> native.log).
#[tauri::command]
pub(crate) fn voice_log(line: String) {
    eprintln!(
        "ev=voice_ui {}",
        line.chars().take(2000).collect::<String>()
    );
}

fn create_dashboard(app: &tauri::AppHandle, root: PathBuf) -> tauri::Result<tauri::WebviewWindow> {
    let window_config = app
        .config()
        .app
        .windows
        .iter()
        .find(|config| config.label == "main")
        .cloned()
        .ok_or_else(|| std::io::Error::other("tauri.conf.json defines no window"))?;
    let builder = tauri::WebviewWindowBuilder::from_config(app, &window_config)?;
    #[cfg(target_os = "macos")]
    let builder = builder.with_webview_configuration(crate::writing_tools::configuration());
    let window = builder.build()?;
    #[cfg(target_os = "macos")]
    crate::writing_tools::install(&window)?;
    crate::ui_zoom::apply(&window);
    crate::window_state::install(window.clone(), root);
    Ok(window)
}

#[cfg(target_os = "macos")]
fn show_dashboard(app: &tauri::AppHandle) -> tauri::Result<()> {
    // Menu callbacks run on the main thread, serializing lookup and creation.
    let (window, existed) = match app.get_webview_window("main") {
        Some(window) => (window, true),
        None => (create_dashboard(app, app.state::<Host>().root.clone())?, false),
    };
    app.show()?;
    window.unminimize()?;
    window.show()?;
    window.set_focus()?;
    // A freshly created window boots on the dashboard home; only an existing one may be on another (or a dead) screen.
    if existed {
        crate::dashboard_home::request_home(app);
    }
    Ok(())
}

#[cfg(target_os = "macos")]
fn install_dashboard_menu(app: &tauri::App) -> tauri::Result<()> {
    use tauri::menu::{MenuItem, WINDOW_SUBMENU_ID};
    use tauri_plugin_dialog::DialogExt;

    let item = app
        .menu()
        .and_then(|menu| menu.get(WINDOW_SUBMENU_ID))
        .ok_or_else(|| std::io::Error::other("Window menu missing"))?;
    let menu = item
        .as_submenu()
        .ok_or_else(|| std::io::Error::other("Window menu is not a submenu"))?;
    menu.prepend(&MenuItem::with_id(
        app,
        "show_dashboard",
        "Show Dashboard",
        true,
        None::<&str>,
    )?)?;
    app.on_menu_event(|app, event| {
        if event.id().as_ref() == "show_dashboard" {
            if let Err(error) = show_dashboard(app) {
                eprintln!("ev=dashboard.show_failed error={error:?}");
                app.dialog()
                    .message(format!("Could not show dashboard: {error}"))
                    .show(|_| {});
            }
        }
    });
    Ok(())
}

#[tauri::command]
pub(crate) fn focus_main_window(app: tauri::AppHandle) -> Result<(), String> {
    let window = app
        .get_webview_window("main")
        .ok_or("Main window is not available")?;
    window.unminimize().map_err(|e| e.to_string())?;
    window.show().map_err(|e| e.to_string())?;
    window.set_focus().map_err(|e| e.to_string())
}

/// One standalone window per board: it shows only that board, kept live by the same host polling.
#[tauri::command]
async fn open_board_window(
    app: tauri::AppHandle,
    h: State<'_, Host>,
    board: String,
) -> Result<(), String> {
    let host = h.inner().clone();
    let list = tauri::async_runtime::spawn_blocking(move || crate::board_restore::list(&host))
        .await
        .map_err(|e| e.to_string())??;
    let title = crate::board_windows::title_in(&list, &board)?;
    let base = app
        .config()
        .app
        .windows
        .first()
        .cloned()
        .ok_or("Missing window configuration")?;
    crate::board_restore::open_tracked(app, base, board, &title, None).await
}

/// Each thread gets one workspace webview backed by the same host, never a new agent.
#[tauri::command]
async fn open_thread_window(
    app: tauri::AppHandle,
    h: State<'_, Host>,
    session: String,
) -> Result<(), String> {
    // Only the title is needed. The full `snapshot` carries every transcript and exceeds the host
    // message cap on large databases, so use the projected summary snapshot the main window polls.
    let host = h.inner().clone();
    let summaries =
        tauri::async_runtime::spawn_blocking(move || crate::thread_restore::summaries(&host))
            .await
            .map_err(|e| e.to_string())??;
    // Private threads live in the main window only: a popped-out window would be tracked and restored at launch.
    if summaries["sessions"]
        .as_array()
        .and_then(|sessions| sessions.iter().find(|t| t["id"].as_str() == Some(session.as_str())))
        .is_some_and(|t| t["private"].as_bool() == Some(true))
    {
        return Err("A private thread cannot be opened in its own window.".into());
    }
    let title = crate::thread_windows::title_in(&summaries, &session)?;
    let base = app
        .config()
        .app
        .windows
        .first()
        .cloned()
        .ok_or("Missing window configuration")?;
    crate::thread_restore::open_tracked(app, base, session, &title, None).await
}

#[tauri::command]
async fn snapshot(h: State<'_, Host>) -> Result<Value, String> {
    // Webview callers (account removal) need session metadata only, never every transcript.
    metadata_snapshot(h.inner().clone()).await
}
#[tauri::command]
async fn snapshot_since(
    h: State<'_, Host>,
    revision: u64,
    host_id: Option<String>,
    open_threads: Option<Vec<String>>,
    loaded_threads: Option<Vec<String>>,
) -> Result<Value, String> {
    // Older hosts ignore openThreads; request whole changed sessions so compatibility projection is lossless.
    // loadedThreads: open threads whose full transcript the webview already holds; the host sends every other open thread whole.
    rpc(h.inner().clone(), "snapshot_since", json!({"revision": revision, "hostId": host_id, "messageDeltas": open_threads.is_none(), "openThreads":open_threads, "loadedThreads": loaded_threads})).await
}
#[tauri::command]
async fn tool_text(
    h: State<'_, Host>,
    thread: String,
    message: String,
    offset: u64,
    hash: Option<String>,
) -> Result<Value, String> {
    let host = h.inner().clone();
    tauri::async_runtime::spawn_blocking(move || {
        match call_with_recovery(
            &host,
            "tool_text",
            json!({"thread":thread,"message":message,"offset":offset,"hash":hash}),
        ) {
            Err(e) if e.contains("Unknown host command") => {
                let db = call_with_recovery(&host, "snapshot", json!({}))?;
                let text = db["sessions"]
                    .as_array()
                    .and_then(|sessions| sessions.iter().find(|s| s["id"] == thread))
                    .and_then(|s| s["messages"].as_array())
                    .and_then(|messages| {
                        messages
                            .iter()
                            .find(|m| m["id"] == message && m["role"] == "tool")
                    })
                    .and_then(|m| m["text"].as_str())
                    .ok_or("Tool output unavailable")?;
                freddai_core::desktop_snapshot::text_chunk(text, offset as usize, hash.as_deref())
            }
            other => other,
        }
    })
    .await
    .map_err(|e| e.to_string())?
}
#[tauri::command]
async fn thread_history(
    h: State<'_, Host>,
    thread: String,
    before: Option<String>,
) -> Result<Value, String> {
    rpc(
        h.inner().clone(),
        "thread_history",
        json!({"thread":thread,"before":before}),
    )
    .await
}
#[tauri::command]
async fn thread_message(h: State<'_, Host>, thread: String, id: String) -> Result<Value, String> {
    rpc(
        h.inner().clone(),
        "thread_message",
        json!({"thread":thread,"id":id}),
    )
    .await
}
#[tauri::command]
async fn detect_agents(h: State<'_, Host>) -> Result<Value, String> {
    rpc(h.inner().clone(), "detect_agents", json!({})).await
}
#[tauri::command]
async fn detect_existing_sign_ins(h: State<'_, Host>) -> Result<Value, String> {
    rpc(h.inner().clone(), "detect_existing_sign_ins", json!({})).await
}
#[tauri::command]
async fn connect_existing(
    h: State<'_, Host>,
    provider: String,
    name: Option<String>,
    color: Option<String>,
) -> Result<Value, String> {
    rpc(
        h.inner().clone(),
        "connect_existing",
        json!({"provider":provider,"name":name,"color":color}),
    )
    .await
}
#[tauri::command]
async fn recolor_account(
    h: State<'_, Host>,
    account: String,
    color: String,
) -> Result<Value, String> {
    rpc(
        h.inner().clone(),
        "recolor_account",
        json!({"account":account,"color":color}),
    )
    .await
}
#[tauri::command]
async fn rename_account(
    h: State<'_, Host>,
    account: String,
    name: String,
) -> Result<Value, String> {
    rpc(
        h.inner().clone(),
        "rename_account",
        json!({"account":account,"name":name}),
    )
    .await
}
#[tauri::command]
async fn set_account_enabled(
    h: State<'_, Host>,
    account: String,
    enabled: bool,
) -> Result<Value, String> {
    rpc(
        h.inner().clone(),
        "set_account_enabled",
        json!({"account":account,"enabled":enabled}),
    )
    .await
}
#[tauri::command]
async fn remove_account(h: State<'_, Host>, account: String) -> Result<Value, String> {
    rpc(
        h.inner().clone(),
        "remove_account",
        json!({ "account": account }),
    )
    .await
}
#[tauri::command]
async fn add_account(
    h: State<'_, Host>,
    name: String,
    provider: String,
    color: String,
) -> Result<Value, String> {
    rpc(
        h.inner().clone(),
        "add_account",
        json!({"name":name,"provider":provider,"color":color}),
    )
    .await
}
#[tauri::command]
async fn import_project(h: State<'_, Host>, path: String, color: String) -> Result<Value, String> {
    rpc(
        h.inner().clone(),
        "import_project",
        json!({"path":path,"color":color}),
    )
    .await
}
#[tauri::command]
async fn import_candidates(h: State<'_, Host>) -> Result<Value, String> {
    rpc(h.inner().clone(), "import_candidates", json!({})).await
}
#[tauri::command]
async fn import_sessions(h: State<'_, Host>, sessions: Value) -> Result<Value, String> {
    rpc(
        h.inner().clone(),
        "import_sessions",
        json!({"sessions":sessions}),
    )
    .await
}
#[tauri::command]
async fn set_project_hidden(
    h: State<'_, Host>,
    project: String,
    hidden: bool,
) -> Result<Value, String> {
    rpc(
        h.inner().clone(),
        "set_project_hidden",
        json!({"project":project,"hidden":hidden}),
    )
    .await
}
#[tauri::command]
async fn set_project_pinned(
    h: State<'_, Host>,
    project: String,
    pinned: bool,
) -> Result<Value, String> {
    rpc(
        h.inner().clone(),
        "set_project_pinned",
        json!({"project":project,"pinned":pinned}),
    )
    .await
}
#[tauri::command]
async fn save_project(h: State<'_, Host>, project: Value) -> Result<Value, String> {
    rpc(
        h.inner().clone(),
        "save_project",
        json!({"project":project}),
    )
    .await
}
#[tauri::command]
async fn commander_state(h: State<'_, Host>, project: Option<String>) -> Result<Value, String> {
    rpc(
        h.inner().clone(),
        "commander_state",
        with_project(json!({}), project),
    )
    .await
}
#[tauri::command]
async fn commander_todos(h: State<'_, Host>, project: Option<String>) -> Result<Value, String> {
    rpc(
        h.inner().clone(),
        "commander_todos",
        with_project(json!({}), project),
    )
    .await
}
#[tauri::command]
async fn commander_todo_save(
    h: State<'_, Host>,
    todo: Value,
    project: Option<String>,
) -> Result<Value, String> {
    rpc(
        h.inner().clone(),
        "commander_todo_save",
        with_project(json!({"todo":todo}), project),
    )
    .await
}
#[tauri::command]
async fn commander_notes(h: State<'_, Host>, project: Option<String>) -> Result<Value, String> {
    rpc(
        h.inner().clone(),
        "commander_notes",
        with_project(json!({}), project),
    )
    .await
}
#[tauri::command]
async fn commander_note_read(
    h: State<'_, Host>,
    name: String,
    project: Option<String>,
) -> Result<Value, String> {
    rpc(
        h.inner().clone(),
        "commander_note_read",
        with_project(json!({"name":name}), project),
    )
    .await
}
#[tauri::command]
async fn commander_note_write(
    h: State<'_, Host>,
    name: String,
    body: String,
    project: Option<String>,
) -> Result<Value, String> {
    rpc(
        h.inner().clone(),
        "commander_note_write",
        with_project(json!({"name":name,"body":body}), project),
    )
    .await
}
#[tauri::command]
async fn commander_note_delete(
    h: State<'_, Host>,
    name: String,
    project: Option<String>,
) -> Result<Value, String> {
    rpc(
        h.inner().clone(),
        "commander_note_delete",
        with_project(json!({"name":name}), project),
    )
    .await
}
#[tauri::command]
async fn commander_proposals(h: State<'_, Host>, project: Option<String>) -> Result<Value, String> {
    rpc(
        h.inner().clone(),
        "commander_proposals",
        with_project(json!({}), project),
    )
    .await
}
#[tauri::command]
async fn commander_proposal_respond(
    h: State<'_, Host>,
    id: String,
    approve: bool,
    prompt: Option<String>,
    permission_mode: Option<String>,
    project: Option<String>,
) -> Result<Value, String> {
    rpc(
        h.inner().clone(),
        "commander_proposal_respond",
        with_project(
            proposal_respond_params(id, approve, prompt, permission_mode),
            project,
        ),
    )
    .await
}
/// The host params for `commander_proposal_respond`; `permission_mode` is present only when the owner chose a level.
fn proposal_respond_params(
    id: String,
    approve: bool,
    prompt: Option<String>,
    permission_mode: Option<String>,
) -> Value {
    let mut params = json!({"id":id,"approve":approve,"prompt":prompt});
    if let Some(mode) = permission_mode {
        params["permission_mode"] = json!(mode);
    }
    params
}
#[tauri::command]
async fn commander_settings_get(h: State<'_, Host>) -> Result<Value, String> {
    rpc(h.inner().clone(), "commander_settings_get", json!({})).await
}
#[tauri::command]
async fn commander_settings_save(h: State<'_, Host>, settings: Value) -> Result<Value, String> {
    rpc(
        h.inner().clone(),
        "commander_settings_save",
        json!({"settings":settings}),
    )
    .await
}
#[tauri::command]
async fn commander_token_maxing_get(h: State<'_, Host>) -> Result<Value, String> {
    rpc(h.inner().clone(), "commander_token_maxing_get", json!({})).await
}
#[tauri::command]
async fn commander_token_maxing_save(h: State<'_, Host>, settings: Value) -> Result<Value, String> {
    rpc(
        h.inner().clone(),
        "commander_token_maxing_save",
        json!({"settings":settings}),
    )
    .await
}
#[tauri::command]
async fn commander_profile(h: State<'_, Host>) -> Result<Value, String> {
    rpc(h.inner().clone(), "commander_profile", json!({})).await
}
#[tauri::command]
async fn commander_profile_save(
    h: State<'_, Host>,
    name: Option<String>,
    soul: Option<String>,
    user: Option<String>,
    reason: Option<String>,
) -> Result<Value, String> {
    rpc(
        h.inner().clone(),
        "commander_profile_save",
        json!({"name":name,"soul":soul,"user":user,"reason":reason}),
    )
    .await
}
#[tauri::command]
async fn commander_revision_restore(
    h: State<'_, Host>,
    file: String,
    at: String,
) -> Result<Value, String> {
    rpc(
        h.inner().clone(),
        "commander_revision_restore",
        json!({"file":file,"at":at}),
    )
    .await
}
#[tauri::command]
async fn commander_memory(h: State<'_, Host>, project: Option<String>) -> Result<Value, String> {
    rpc(
        h.inner().clone(),
        "commander_memory",
        with_project(json!({}), project),
    )
    .await
}
#[tauri::command]
async fn commander_memory_save(
    h: State<'_, Host>,
    memory: Value,
    project: Option<String>,
) -> Result<Value, String> {
    rpc(
        h.inner().clone(),
        "commander_memory_save",
        with_project(json!({"memory":memory}), project),
    )
    .await
}
/// Adds the managed-project id to host params only when present, so the Master Chief wire format is unchanged.
fn with_project(mut params: Value, project: Option<String>) -> Value {
    if let Some(project) = project {
        params["project"] = json!(project);
    }
    params
}
#[tauri::command]
async fn manager_ensure(h: State<'_, Host>, project: String) -> Result<Value, String> {
    rpc(
        h.inner().clone(),
        "manager_ensure",
        json!({"project":project}),
    )
    .await
}
#[tauri::command]
async fn commander_activity(
    h: State<'_, Host>,
    project: Option<String>,
    limit: Option<u32>,
) -> Result<Value, String> {
    let mut params = with_project(json!({}), project);
    if let Some(limit) = limit {
        params["limit"] = json!(limit);
    }
    rpc(h.inner().clone(), "commander_activity", params).await
}
#[tauri::command]
async fn boards_list(h: State<'_, Host>, include_archived: Option<bool>) -> Result<Value, String> {
    rpc(
        h.inner().clone(),
        "boards_list",
        json!({"includeArchived":include_archived}),
    )
    .await
}
#[tauri::command]
async fn boards_get(
    h: State<'_, Host>,
    id: String,
    version: Option<u32>,
    viewed: Option<bool>,
) -> Result<Value, String> {
    rpc(
        h.inner().clone(),
        "boards_get",
        json!({"id":id,"version":version,"viewed":viewed}),
    )
    .await
}
#[tauri::command]
async fn boards_refresh(h: State<'_, Host>, id: String) -> Result<Value, String> {
    rpc(h.inner().clone(), "boards_refresh", json!({"id":id})).await
}
#[tauri::command]
async fn boards_action(
    h: State<'_, Host>,
    id: String,
    action: String,
    version: Option<u32>,
) -> Result<Value, String> {
    rpc(
        h.inner().clone(),
        "boards_action",
        json!({"id":id,"action":action,"version":version}),
    )
    .await
}
#[tauri::command]
async fn boards_set_scope(h: State<'_, Host>, id: String, scope: Value) -> Result<Value, String> {
    rpc(
        h.inner().clone(),
        "boards_set_scope",
        json!({"id":id,"scope":scope}),
    )
    .await
}
/// Per-board stored data (key/value, files, SQLite). The JS call is flat: `invoke("boards_data", { id, op, ...args })`,
/// so the raw JSON body is forwarded as the host params.
#[tauri::command]
async fn boards_data(
    h: State<'_, Host>,
    request: tauri::ipc::Request<'_>,
) -> Result<Value, String> {
    let params = match request.body() {
        tauri::ipc::InvokeBody::Json(v) if v.is_object() => v.clone(),
        _ => return Err("boards_data expects an object like { id, op, ... }".into()),
    };
    rpc(h.inner().clone(), "boards_data", params).await
}
#[tauri::command]
async fn crm_list_contacts(
    h: State<'_, Host>,
    query: Option<String>,
    include_archived: Option<bool>,
) -> Result<Value, String> {
    rpc(
        h.inner().clone(),
        "crm_list_contacts",
        json!({"query":query,"includeArchived":include_archived}),
    )
    .await
}
#[tauri::command]
async fn crm_get_contact(
    h: State<'_, Host>,
    id: Option<String>,
    email: Option<String>,
) -> Result<Value, String> {
    rpc(
        h.inner().clone(),
        "crm_get_contact",
        json!({"id":id,"email":email}),
    )
    .await
}
#[tauri::command]
async fn crm_save_contact(h: State<'_, Host>, contact: Value) -> Result<Value, String> {
    rpc(
        h.inner().clone(),
        "crm_save_contact",
        json!({"contact":contact}),
    )
    .await
}
#[tauri::command]
async fn crm_archive_contact(
    h: State<'_, Host>,
    id: String,
    archived: bool,
) -> Result<Value, String> {
    rpc(
        h.inner().clone(),
        "crm_archive_contact",
        json!({"id":id,"archived":archived}),
    )
    .await
}
#[tauri::command]
async fn crm_delete_contact(h: State<'_, Host>, id: String) -> Result<Value, String> {
    rpc(h.inner().clone(), "crm_delete_contact", json!({"id":id})).await
}
#[tauri::command]
async fn crm_add_activity(h: State<'_, Host>, input: Value) -> Result<Value, String> {
    rpc(h.inner().clone(), "crm_add_activity", input).await
}
#[tauri::command]
async fn crm_update_activity(
    h: State<'_, Host>,
    id: String,
    patch: Value,
) -> Result<Value, String> {
    rpc(
        h.inner().clone(),
        "crm_update_activity",
        json!({"id":id,"patch":patch}),
    )
    .await
}
#[tauri::command]
async fn crm_delete_activity(h: State<'_, Host>, id: String) -> Result<Value, String> {
    rpc(h.inner().clone(), "crm_delete_activity", json!({"id":id})).await
}
#[tauri::command]
async fn vault_list(h: State<'_, Host>) -> Result<Value, String> {
    rpc(h.inner().clone(), "vault_list", json!({})).await
}
#[tauri::command]
async fn vault_save(
    h: State<'_, Host>,
    handle: Option<String>,
    label: String,
    origin: String,
    username: String,
    password: String,
    selectors: Option<Value>,
) -> Result<Value, String> {
    rpc(h.inner().clone(), "vault_save", json!({"handle":handle,"label":label,"origin":origin,"username":username,"password":password,"selectors":selectors})).await
}
#[tauri::command]
async fn vault_delete(
    app: tauri::AppHandle,
    h: State<'_, Host>,
    handle: String,
) -> Result<Value, String> {
    let out = rpc(h.inner().clone(), "vault_delete", json!({"handle":handle})).await?;
    // The signed-in session goes with the login. A failure is logged and never blocks the delete.
    crate::vault_session::remove_store(&app, &handle).await;
    Ok(out)
}
#[tauri::command]
async fn vault_operations(h: State<'_, Host>, limit: Option<u64>) -> Result<Value, String> {
    rpc(
        h.inner().clone(),
        "vault_operations",
        json!({"limit":limit}),
    )
    .await
}
#[tauri::command]
async fn vault_handoffs(h: State<'_, Host>) -> Result<Value, String> {
    rpc(h.inner().clone(), "vault_handoffs", json!({})).await
}
#[tauri::command]
async fn vault_handoff_resolve(
    h: State<'_, Host>,
    id: String,
    outcome: String,
    note: Option<String>,
) -> Result<Value, String> {
    rpc(
        h.inner().clone(),
        "vault_handoff_resolve",
        json!({"id":id,"outcome":outcome,"note":note}),
    )
    .await
}
#[tauri::command]
async fn commander_procedures(
    h: State<'_, Host>,
    include_inactive: Option<bool>,
) -> Result<Value, String> {
    rpc(
        h.inner().clone(),
        "commander_procedures",
        json!({"include_inactive":include_inactive.unwrap_or(true)}),
    )
    .await
}
#[tauri::command]
async fn commander_procedure_save(h: State<'_, Host>, procedure: Value) -> Result<Value, String> {
    rpc(h.inner().clone(), "commander_procedure_save", procedure).await
}
#[tauri::command]
async fn project_manager_avatar_set(
    h: State<'_, Host>,
    project: String,
    avatar: Option<Value>,
) -> Result<Value, String> {
    rpc(
        h.inner().clone(),
        "project_manager_avatar_set",
        json!({"project":project,"avatar":avatar}),
    )
    .await
}
#[tauri::command]
async fn project_objective_set(
    h: State<'_, Host>,
    project: String,
    objective: Option<String>,
) -> Result<Value, String> {
    rpc(
        h.inner().clone(),
        "project_objective_set",
        json!({"project":project,"objective":objective}),
    )
    .await
}
#[tauri::command]
async fn commander_settings_set(
    h: State<'_, Host>,
    request: tauri::ipc::Request<'_>,
) -> Result<Value, String> {
    // Read the raw body: an explicit `null` clears a setting, an absent key leaves it alone.
    let tauri::ipc::InvokeBody::Json(body) = request.body() else {
        return Err("commander_settings_set expects a JSON object".into());
    };
    let mut p = serde_json::Map::new();
    for key in ["account", "model"] {
        if let Some(value) = body.get(key) {
            p.insert(key.into(), value.clone());
        }
    }
    rpc(
        h.inner().clone(),
        "commander_settings_set",
        Value::Object(p),
    )
    .await
}
#[tauri::command]
async fn load_project_order(h: State<'_, Host>) -> Result<Option<Vec<String>>, String> {
    crate::thread_list_settings::project_order(&h.root)
}
#[tauri::command]
async fn save_project_order(h: State<'_, Host>, order: Vec<String>) -> Result<(), String> {
    crate::thread_list_settings::save_project_order(&h.root, &order)
}
#[tauri::command]
async fn load_account_order(h: State<'_, Host>) -> Result<Option<Vec<String>>, String> {
    crate::thread_list_settings::load_account_order(&h.root)
}
#[tauri::command]
async fn save_account_order(h: State<'_, Host>, order: Vec<String>) -> Result<(), String> {
    crate::thread_list_settings::save_account_order(&h.root, &order)?;
    ACCOUNT_ORDER_DIRTY.store(true, std::sync::atomic::Ordering::SeqCst);
    Ok(())
}
#[tauri::command]
async fn save_thread_list(
    h: State<'_, Host>,
    settings: crate::thread_list_settings::ThreadListSettings,
) -> Result<(), String> {
    let fail = |step: &str, p: &std::path::Path, e: &dyn std::fmt::Display| -> String {
        eprintln!(
            "ev=thread_list.save_failed step={step} path={} error={e}",
            p.display()
        );
        format!("save_thread_list {step} {}: {e}", p.display())
    };
    let dir = h.root.join("companion");
    std::fs::create_dir_all(&dir).map_err(|e| fail("create_dir", &dir, &e))?;
    let path = dir.join("thread-list.json");
    let temporary = dir.join("thread-list.json.tmp");
    std::fs::write(
        &temporary,
        serde_json::to_vec(&settings).map_err(|e| e.to_string())?,
    )
    .map_err(|e| fail("write_tmp", &temporary, &e))?;
    std::fs::rename(&temporary, &path).map_err(|e| {
        fail(
            "rename",
            &path,
            &format!("{e} (from {})", temporary.display()),
        )
    })
}
#[tauri::command]
async fn save_preferences(
    h: State<'_, Host>,
    preferences: Option<Value>,
    patch: Option<Value>,
) -> Result<Value, String> {
    rpc(
        h.inner().clone(),
        "save_preferences",
        json!({"preferences":preferences,"patch":patch}),
    )
    .await
}
#[tauri::command]
async fn login(h: State<'_, Host>, account: String) -> Result<Value, String> {
    rpc(h.inner().clone(), "login", json!({"account":account})).await
}
#[tauri::command]
async fn login_state(h: State<'_, Host>, account: String) -> Result<Value, String> {
    rpc(h.inner().clone(), "login_state", json!({"account":account})).await
}
#[tauri::command]
async fn cancel_login(h: State<'_, Host>, account: String) -> Result<Value, String> {
    rpc(
        h.inner().clone(),
        "cancel_login",
        json!({"account":account}),
    )
    .await
}
/// Sign-in status of one HTTP/SSE MCP server, read through the account's own CLI.
#[tauri::command]
async fn mcp_status(
    h: State<'_, Host>,
    account: String,
    name: String,
    project: Option<String>,
) -> Result<Value, String> {
    rpc(
        h.inner().clone(),
        "mcp_status",
        json!({"account":account,"name":name,"project":project}),
    )
    .await
}
/// Runs the agent CLI's own `mcp login <name>` (opens the browser) under the account profile.
#[tauri::command]
async fn mcp_login(
    h: State<'_, Host>,
    account: String,
    name: String,
    project: Option<String>,
) -> Result<Value, String> {
    rpc(
        h.inner().clone(),
        "mcp_login",
        json!({"account":account,"name":name,"project":project}),
    )
    .await
}
#[tauri::command]
async fn mcp_login_state(
    h: State<'_, Host>,
    account: String,
    name: String,
) -> Result<Value, String> {
    rpc(
        h.inner().clone(),
        "mcp_login_state",
        json!({"account":account,"name":name}),
    )
    .await
}
#[tauri::command]
async fn mcp_login_cancel(
    h: State<'_, Host>,
    account: String,
    name: String,
) -> Result<Value, String> {
    rpc(
        h.inner().clone(),
        "mcp_login_cancel",
        json!({"account":account,"name":name}),
    )
    .await
}
#[tauri::command]
async fn auth_status(h: State<'_, Host>, account: String) -> Result<Value, String> {
    rpc(h.inner().clone(), "auth_status", json!({"account":account})).await
}
#[tauri::command]
async fn auth_check(h: State<'_, Host>, account: String) -> Result<Value, String> {
    rpc(h.inner().clone(), "auth_check", json!({"account":account})).await
}
#[tauri::command]
async fn account_models(h: State<'_, Host>, account: String) -> Result<Value, String> {
    rpc(
        h.inner().clone(),
        "account_models",
        json!({"account":account}),
    )
    .await
}
#[tauri::command]
async fn consume_reset(
    h: State<'_, Host>,
    account: String,
    credit_id: String,
    idempotency_key: String,
) -> Result<Value, String> {
    rpc(
        h.inner().clone(),
        "consume_reset",
        json!({"account":account,"creditId":credit_id,"idempotencyKey":idempotency_key}),
    )
    .await
}
#[tauri::command]
async fn account_usage(h: State<'_, Host>, account: String) -> Result<Value, String> {
    rpc(
        h.inner().clone(),
        "account_usage",
        json!({"account":account}),
    )
    .await
}
#[tauri::command]
async fn recommended_agent(h: State<'_, Host>, project: String) -> Result<Value, String> {
    rpc(
        h.inner().clone(),
        "recommended_agent",
        json!({"project":project}),
    )
    .await
}
#[tauri::command]
async fn vanity_stats(
    h: State<'_, Host>,
    day_starts: Vec<u64>,
    hour_starts: Vec<u64>,
    month_starts: Option<Vec<u64>>,
) -> Result<Value, String> {
    rpc(
        h.inner().clone(),
        "vanity_stats",
        json!({"day_starts":day_starts,"hour_starts":hour_starts,"month_starts":month_starts.unwrap_or_default()}),
    )
    .await
}
#[tauri::command]
async fn day_summary(h: State<'_, Host>, date: String) -> Result<Value, String> {
    rpc(h.inner().clone(), "day_summary", json!({"date":date})).await
}
#[tauri::command]
async fn summarize_day(
    h: State<'_, Host>,
    date: String,
    force: Option<bool>,
) -> Result<Value, String> {
    rpc(
        h.inner().clone(),
        "summarize_day",
        json!({"date":date,"force":force.unwrap_or(false)}),
    )
    .await
}
#[tauri::command]
async fn launch(
    h: State<'_, Host>,
    project: Option<String>,
    account: Option<String>,
    prompt: String,
    existing: Option<String>,
    options: Option<Value>,
    scout: Option<bool>,
) -> Result<Value, String> {
    let project = launch_project_arg(project, scout.unwrap_or(false))?;
    rpc(h.inner().clone(),"launch",json!({"project":project,"account":account,"prompt":prompt,"existing":existing,"options":options,"scout":scout.unwrap_or(false)})).await
}
/// A launch needs a project, except Scout's own agent runs (`scout: true`): those send an empty project and core
/// runs them in its hidden Scout workspace. Any other launch without a project fails loudly instead of landing there.
fn launch_project_arg(project: Option<String>, scout: bool) -> Result<String, String> {
    match project.filter(|p| !p.trim().is_empty()) {
        Some(p) => Ok(p),
        None if scout => Ok(String::new()),
        None => Err("Missing project: choose a project to start a thread.".into()),
    }
}
#[cfg(test)]
mod proposal_respond_params_tests {
    use super::proposal_respond_params;
    use serde_json::json;
    #[test]
    fn permission_mode_is_forwarded_only_when_present() {
        let plain = proposal_respond_params("p1".into(), true, None, None);
        assert_eq!(plain, json!({"id":"p1","approve":true,"prompt":null}));
        assert!(plain.get("permission_mode").is_none());
        let ask = proposal_respond_params("p1".into(), true, Some("go".into()), Some("ask".into()));
        assert_eq!(
            ask,
            json!({"id":"p1","approve":true,"prompt":"go","permission_mode":"ask"})
        );
    }
}
#[cfg(test)]
mod launch_project_tests {
    use super::launch_project_arg;
    #[test]
    fn scout_launch_without_project_is_accepted_as_empty() {
        assert_eq!(launch_project_arg(None, true), Ok(String::new()));
        assert_eq!(
            launch_project_arg(Some("  ".into()), true),
            Ok(String::new())
        );
    }
    #[test]
    fn non_scout_launch_without_project_is_rejected() {
        for p in [None, Some(String::new()), Some("  ".into())] {
            let err = launch_project_arg(p, false).unwrap_err();
            assert!(err.contains("Missing project"), "{err}");
        }
    }
    #[test]
    fn launch_with_project_passes_through() {
        assert_eq!(
            launch_project_arg(Some("p1".into()), false),
            Ok("p1".into())
        );
        assert_eq!(launch_project_arg(Some("p1".into()), true), Ok("p1".into()));
    }
}
#[tauri::command]
async fn list_slash_commands(
    h: State<'_, Host>,
    session: Option<String>,
    project: Option<String>,
    account: Option<String>,
) -> Result<Value, String> {
    rpc(
        h.inner().clone(),
        "list_slash_commands",
        json!({"session":session,"project":project,"account":account}),
    )
    .await
}
#[tauri::command]
async fn list_project_files(
    h: State<'_, Host>,
    session: Option<String>,
    project: Option<String>,
) -> Result<Value, String> {
    rpc(
        h.inner().clone(),
        "list_project_files",
        json!({"session":session,"project":project}),
    )
    .await
}
#[tauri::command]
async fn queue_message(
    h: State<'_, Host>,
    session: String,
    prompt: String,
    options: Value,
) -> Result<Value, String> {
    rpc(
        h.inner().clone(),
        "queue_message",
        json!({"session":session,"prompt":prompt,"options":options}),
    )
    .await
}
#[tauri::command]
async fn steer_message(
    h: State<'_, Host>,
    session: String,
    prompt: String,
    options: Value,
) -> Result<Value, String> {
    rpc(
        h.inner().clone(),
        "steer_message",
        json!({"session":session,"prompt":prompt,"options":options}),
    )
    .await
}
#[tauri::command]
async fn stop_background_task(
    h: State<'_, Host>,
    session: String,
    task_id: String,
) -> Result<Value, String> {
    rpc(
        h.inner().clone(),
        "stop_background_task",
        json!({"session":session,"task_id":task_id}),
    )
    .await
}
#[tauri::command]
async fn queue_action(
    h: State<'_, Host>,
    session: String,
    action: String,
    message: Option<String>,
    prompt: Option<String>,
    before: Option<String>,
) -> Result<Value, String> {
    rpc(h.inner().clone(), "queue_action", json!({"session":session,"action":action,"message":message,"prompt":prompt,"before":before})).await
}
#[tauri::command]
async fn stop(h: State<'_, Host>, session: String) -> Result<Value, String> {
    rpc(h.inner().clone(), "stop", json!({"session":session})).await
}
#[tauri::command]
async fn respond(
    h: State<'_, Host>,
    session: String,
    request_id: String,
    allow: bool,
    answers: Value,
    scope: Option<String>,
) -> Result<Value, String> {
    rpc(
        h.inner().clone(),
        "respond",
        json!({"session":session,"requestId":request_id,"allow":allow,"answers":answers,"scope":scope}),
    )
    .await
}
/// Live access-mode switch ("ask" | "bypass"): applies to the running turn too, not just the next message.
#[tauri::command]
async fn set_permission_mode(
    h: State<'_, Host>,
    session: String,
    mode: String,
) -> Result<Value, String> {
    rpc(
        h.inner().clone(),
        "set_permission_mode",
        json!({"session":session,"mode":mode}),
    )
    .await
}
#[tauri::command]
async fn stage_attachments(h: State<'_, Host>, paths: Vec<String>) -> Result<Value, String> {
    rpc(
        h.inner().clone(),
        "stage_attachments",
        json!({"paths":paths}),
    )
    .await
}
/// Pasted clipboard files: bytes are written to a private temp dir, staged through the existing
/// `stage_attachments` host RPC (older hosts keep working), and the temp dir is always removed.
#[tauri::command]
async fn stage_pasted_files(
    h: State<'_, Host>,
    files: Vec<crate::pasted_files::PastedFile>,
) -> Result<Value, String> {
    let temp = tauri::async_runtime::spawn_blocking(move || crate::pasted_files::prepare(files))
        .await
        .map_err(|e| e.to_string())??;
    rpc(
        h.inner().clone(),
        "stage_attachments",
        json!({"paths":temp.paths}),
    )
    .await
}
#[tauri::command]
async fn generated_file(
    h: State<'_, Host>,
    thread: String,
    href: String,
    offset: u64,
    length: Option<u64>,
) -> Result<Value, String> {
    generated_chunk(h.inner().clone(), thread, href, offset, length).await
}
#[tauri::command]
async fn markdown_file_read(
    h: State<'_, Host>,
    thread: String,
    href: String,
    known: Option<u64>,
) -> Result<Value, String> {
    markdown_read_call(h.inner().clone(), thread, href, known).await
}
#[tauri::command]
async fn markdown_file_write(
    h: State<'_, Host>,
    thread: String,
    href: String,
    text: String,
    expected: Option<u64>,
) -> Result<Value, String> {
    markdown_write_call(h.inner().clone(), thread, href, text, expected).await
}
/// No snapshot fallback here: the panel polls, and a full snapshot per poll is far too heavy. A stale host fails loudly instead.
const MARKDOWN_STALE_HOST: &str =
    "markdown_io: Restart Freddai so the background host can open and save Markdown files";
pub(crate) async fn markdown_read_call(
    h: Host,
    thread: String,
    href: String,
    known: Option<u64>,
) -> Result<Value, String> {
    rpc(
        h,
        "markdown_file_read",
        json!({"thread":thread,"href":href,"known":known}),
    )
    .await
    .map_err(|e| {
        if e.contains("Unknown host command") {
            MARKDOWN_STALE_HOST.to_string()
        } else {
            e
        }
    })
}
pub(crate) async fn markdown_write_call(
    h: Host,
    thread: String,
    href: String,
    text: String,
    expected: Option<u64>,
) -> Result<Value, String> {
    rpc(
        h,
        "markdown_file_write",
        json!({"thread":thread,"href":href,"text":text,"expected":expected}),
    )
    .await
    .map_err(|e| {
        if e.contains("Unknown host command") {
            MARKDOWN_STALE_HOST.to_string()
        } else {
            e
        }
    })
}
/// Opens a thread-referenced local HTML file in the browser panel: validated by the host reader, then served by `local_preview`.
#[tauri::command]
async fn preview_file_url(
    h: State<'_, Host>,
    thread: String,
    href: String,
) -> Result<Value, String> {
    let part = generated_chunk(h.inner().clone(), thread, href, 0, None).await?;
    let path = part["path"]
        .as_str()
        .ok_or("Restart Freddai so the background host can resolve file paths")?
        .to_string();
    let url = crate::local_preview::register(std::path::Path::new(&path))?;
    Ok(json!({"url":url,"path":path}))
}
pub(crate) async fn generated_chunk(
    h: Host,
    thread: String,
    href: String,
    offset: u64,
    length: Option<u64>,
) -> Result<Value, String> {
    match rpc(
        h.clone(),
        "generated_file",
        json!({"thread":thread,"href":href,"offset":offset,"length":length}),
    )
    .await
    {
        Err(e) if e.contains("Unknown host command") => {} // preserved older host: retain existing preview compatibility
        other => return other,
    }
    let db: freddai_core::runtime::Database =
        serde_json::from_value(rpc(h.clone(), "snapshot", json!({})).await?)
            .map_err(|e| e.to_string())?;
    tauri::async_runtime::spawn_blocking(move || {
        freddai_core::generated_files::chunk(&db, &thread, &href, offset, length)
    })
    .await
    .map_err(|e| e.to_string())?
}
#[tauri::command]
async fn preview_attachment(h: State<'_, Host>, id: String) -> Result<String, String> {
    let root = h.root.clone();
    tauri::async_runtime::spawn_blocking(move || freddai_core::attachments::preview(&root, &id))
        .await
        .map_err(|e| e.to_string())?
}
#[tauri::command]
async fn capture_screenshot(h: State<'_, Host>) -> Result<Value, String> {
    use crate::screen_grab::{self, Outcome};
    let dir = screen_grab::temp_dir()?;
    let png = dir.join(screen_grab::file_name());
    let target = png.clone();
    let outcome = tauri::async_runtime::spawn_blocking(move || screen_grab::capture(&target))
        .await
        .map_err(|e| e.to_string());
    let result = match outcome {
        Ok(Outcome::Captured) => {
            screen_grab::event("screen_grab.captured", "staging");
            // Same import as the file picker and drag-drop, so the host copies and de-duplicates it.
            let staged = rpc(
                h.inner().clone(),
                "stage_attachments",
                json!({"paths":[png.to_string_lossy()]}),
            )
            .await;
            if let Err(e) = &staged {
                screen_grab::event("screen_grab.stage_failed", e);
            }
            staged
        }
        Ok(Outcome::Cancelled) => {
            screen_grab::event("screen_grab.cancelled", "no file produced");
            Ok(Value::Null)
        }
        Ok(Outcome::Failed(message)) => {
            screen_grab::event("screen_grab.failed", &message);
            Err(message)
        }
        Err(e) => {
            screen_grab::event("screen_grab.failed", &e);
            Err(e)
        }
    };
    let _ = fs::remove_dir_all(&dir);
    result
}
#[tauri::command]
async fn thread_action(
    h: State<'_, Host>,
    session: String,
    action: String,
    project: Option<String>,
) -> Result<Value, String> {
    rpc(
        h.inner().clone(),
        "thread_action",
        json!({"session":session,"action":action,"project":project}),
    )
    .await
}
/// Closes this Mac's leftover private threads (crash or force-quit) and phone-owned ones idle for over 12 hours.
/// Returns how many were purged. A host from before private threads has none to purge.
#[tauri::command]
async fn private_sweep(h: State<'_, Host>) -> Result<Value, String> {
    private_sweep_host(h.inner().clone()).await
}
async fn private_sweep_host(host: Host) -> Result<Value, String> {
    match rpc(host, "private_purge", json!({"devices":"idle"})).await {
        Err(e) if e.contains("Unknown host command") => Ok(json!(0)),
        other => other,
    }
}
#[tauri::command]
async fn mark_read(h: State<'_, Host>, thread: String, at: u64) -> Result<Value, String> {
    rpc(
        h.inner().clone(),
        "mark_read",
        json!({"thread":thread,"at":at}),
    )
    .await
}
#[tauri::command]
async fn merge_read(h: State<'_, Host>, cursors: Value) -> Result<Value, String> {
    rpc(h.inner().clone(), "merge_read", json!({"cursors":cursors})).await
}
#[tauri::command]
async fn dismiss_callbacks(
    h: State<'_, Host>,
    thread: String,
    ids: Vec<String>,
) -> Result<Value, String> {
    rpc(
        h.inner().clone(),
        "dismiss_callbacks",
        json!({"thread":thread,"ids":ids}),
    )
    .await
}
#[tauri::command]
async fn rename_session(
    h: State<'_, Host>,
    session: String,
    title: String,
) -> Result<Value, String> {
    rpc(
        h.inner().clone(),
        "rename_session",
        json!({"session":session,"title":title}),
    )
    .await
}
#[tauri::command]
async fn remove_worktree(h: State<'_, Host>, session: String) -> Result<Value, String> {
    rpc(
        h.inner().clone(),
        "remove_worktree",
        json!({"session":session}),
    )
    .await
}
#[tauri::command]
async fn save_schedule(h: State<'_, Host>, schedule: Value) -> Result<Value, String> {
    // Old hosts ignore unknown JSON fields; never silently discard routine controls.
    if crate::companion_operations::schedule_needs_hello(&schedule) {
        let hello = rpc(h.inner().clone(), "hello", json!({})).await?;
        crate::companion_operations::require_schedule_support(&schedule, &hello)?;
    }
    rpc(
        h.inner().clone(),
        "save_schedule",
        json!({"schedule":schedule}),
    )
    .await
}
#[tauri::command]
async fn schedule_action(
    h: State<'_, Host>,
    schedule: String,
    action: String,
) -> Result<Value, String> {
    rpc(
        h.inner().clone(),
        "schedule_action",
        json!({"schedule":schedule,"action":action}),
    )
    .await
}
#[tauri::command]
async fn google_capability(h: State<'_, Host>) -> Result<Value, String> {
    let hello = rpc(h.inner().clone(), "hello", json!({})).await?;
    Ok(crate::companion_operations::google_capability(&hello))
}
#[tauri::command]
async fn whatsapp_control(h: State<'_, Host>, params: Value) -> Result<Value, String> {
    rpc(h.inner().clone(), "whatsapp_control", params).await
}
#[tauri::command]
async fn google_config_get(h: State<'_, Host>) -> Result<Value, String> {
    rpc(h.inner().clone(), "google_config_get", json!({})).await
}
#[tauri::command]
async fn google_config_set(
    h: State<'_, Host>,
    client_id: String,
    client_secret: Option<String>,
) -> Result<Value, String> {
    rpc(
        h.inner().clone(),
        "google_config_set",
        json!({"clientId":client_id,"clientSecret":client_secret}),
    )
    .await
}
#[tauri::command]
async fn google_connect_start(
    h: State<'_, Host>,
    services: Option<Vec<String>>,
) -> Result<Value, String> {
    rpc(
        h.inner().clone(),
        "google_connect_start",
        json!({"services":services}),
    )
    .await
}
#[tauri::command]
async fn google_connect_status(h: State<'_, Host>, flow_id: String) -> Result<Value, String> {
    rpc(
        h.inner().clone(),
        "google_connect_status",
        json!({"flowId":flow_id}),
    )
    .await
}
#[tauri::command]
async fn google_accounts(h: State<'_, Host>) -> Result<Value, String> {
    rpc(h.inner().clone(), "google_accounts", json!({})).await
}
#[tauri::command]
async fn google_disconnect(h: State<'_, Host>, email: String) -> Result<Value, String> {
    rpc(
        h.inner().clone(),
        "google_disconnect",
        json!({"email":email}),
    )
    .await
}
#[tauri::command]
async fn crm_contact_history(
    h: State<'_, Host>,
    email: String,
    account: Option<String>,
    max_emails: Option<u32>,
    months_back: Option<u32>,
) -> Result<Value, String> {
    rpc(
        h.inner().clone(),
        "crm_contact_history",
        json!({"email":email,"account":account,"maxEmails":max_emails,"monthsBack":months_back}),
    )
    .await
}
#[tauri::command]
async fn crm_gmail_message(
    h: State<'_, Host>,
    account: String,
    message_id: String,
) -> Result<Value, String> {
    rpc(
        h.inner().clone(),
        "crm_gmail_message",
        json!({"account":account,"messageId":message_id}),
    )
    .await
}
#[tauri::command]
async fn gmail_cards_capability(h: State<'_, Host>) -> Result<Value, String> {
    let hello = rpc(h.inner().clone(), "hello", json!({})).await?;
    Ok(crate::companion_operations::gmail_cards_capability(&hello))
}
#[tauri::command]
async fn gmail_card_message(
    h: State<'_, Host>,
    account: Option<String>,
    message_id: Option<String>,
    thread_id: Option<String>,
) -> Result<Value, String> {
    rpc(
        h.inner().clone(),
        "gmail_card_message",
        json!({"account":account,"message_id":message_id,"thread_id":thread_id}),
    )
    .await
}
#[tauri::command]
async fn gmail_card_draft_get(
    h: State<'_, Host>,
    account: Option<String>,
    draft_id: String,
) -> Result<Value, String> {
    rpc(
        h.inner().clone(),
        "gmail_card_draft_get",
        json!({"account":account,"draft_id":draft_id}),
    )
    .await
}
#[tauri::command]
#[allow(clippy::too_many_arguments)]
async fn gmail_card_draft_save(
    h: State<'_, Host>,
    account: Option<String>,
    draft_id: String,
    to: Vec<String>,
    cc: Vec<String>,
    bcc: Vec<String>,
    subject: String,
    body: String,
) -> Result<Value, String> {
    rpc(h.inner().clone(), "gmail_card_draft_save", json!({"account":account,"draft_id":draft_id,"to":to,"cc":cc,"bcc":bcc,"subject":subject,"body":body})).await
}
#[tauri::command]
async fn gmail_card_draft_send(
    h: State<'_, Host>,
    account: Option<String>,
    draft_id: String,
) -> Result<Value, String> {
    rpc(
        h.inner().clone(),
        "gmail_card_draft_send",
        json!({"account":account,"draft_id":draft_id}),
    )
    .await
}
#[tauri::command]
async fn google_triggers(h: State<'_, Host>) -> Result<Value, String> {
    rpc(h.inner().clone(), "google_triggers", json!({})).await
}
#[tauri::command]
async fn google_trigger_save(h: State<'_, Host>, trigger: Value) -> Result<Value, String> {
    rpc(
        h.inner().clone(),
        "google_trigger_save",
        json!({"trigger":trigger}),
    )
    .await
}
#[tauri::command]
async fn email_followups_status(h: State<'_, Host>) -> Result<Value, String> {
    rpc(h.inner().clone(), "email_followups_status", json!({})).await
}
#[tauri::command]
async fn google_trigger_delete(h: State<'_, Host>, id: String) -> Result<Value, String> {
    rpc(h.inner().clone(), "google_trigger_delete", json!({"id":id})).await
}
#[tauri::command]
async fn openrouter_status(h: State<'_, Host>) -> Result<Value, String> {
    rpc(h.inner().clone(), "openrouter_status", json!({})).await
}
#[tauri::command]
async fn openrouter_set_key(h: State<'_, Host>, key: Option<String>) -> Result<Value, String> {
    rpc(h.inner().clone(), "openrouter_set_key", json!({"key":key})).await
}
#[tauri::command]
async fn openrouter_check_model(h: State<'_, Host>, model: String) -> Result<Value, String> {
    rpc(
        h.inner().clone(),
        "openrouter_check_model",
        json!({"model":model}),
    )
    .await
}
#[tauri::command]
async fn openrouter_decision_models(h: State<'_, Host>) -> Result<Value, String> {
    rpc(h.inner().clone(), "openrouter_decision_models", json!({})).await
}
#[tauri::command]
async fn connectors_status(h: State<'_, Host>) -> Result<Value, String> {
    rpc(h.inner().clone(), "connectors_status", json!({})).await
}
#[tauri::command]
async fn connectors_set_credential(
    h: State<'_, Host>,
    value: Option<String>,
) -> Result<Value, String> {
    rpc(
        h.inner().clone(),
        "connectors_set_credential",
        json!({"value":value}),
    )
    .await
}
#[tauri::command]
async fn connectors_connect(h: State<'_, Host>, toolkit: String) -> Result<Value, String> {
    rpc(
        h.inner().clone(),
        "connectors_connect",
        json!({"toolkit":toolkit}),
    )
    .await
}
#[tauri::command]
async fn connectors_disconnect(h: State<'_, Host>, id: String) -> Result<Value, String> {
    rpc(h.inner().clone(), "connectors_disconnect", json!({"id":id})).await
}
#[tauri::command]
async fn connectors_cancel_pending(h: State<'_, Host>, id: String) -> Result<Value, String> {
    rpc(
        h.inner().clone(),
        "connectors_cancel_pending",
        json!({"id":id}),
    )
    .await
}
#[tauri::command]
async fn connectors_refresh(h: State<'_, Host>) -> Result<Value, String> {
    rpc(h.inner().clone(), "connectors_refresh", json!({})).await
}
#[tauri::command]
async fn connectors_provider(h: State<'_, Host>) -> Result<Value, String> {
    rpc(h.inner().clone(), "connectors_provider", json!({})).await
}
#[tauri::command]
async fn connectors_set_provider(h: State<'_, Host>, provider: String) -> Result<Value, String> {
    rpc(
        h.inner().clone(),
        "connectors_set_provider",
        json!({"provider":provider}),
    )
    .await
}
// Scout mail pane on a services-connected Gmail account. Core: crates/core/src/scout_mail.rs, scout_mail_host.rs.
/// Read-only archive search for Scout's "Show archived mail". Core: scout_mail::list_archived.
#[tauri::command]
async fn scout_list_archived(h: State<'_, Host>, params: Value) -> Result<Value, String> {
    rpc(h.inner().clone(), "scout_list_archived", params).await
}
#[tauri::command]
async fn scout_mail_thread(h: State<'_, Host>, params: Value) -> Result<Value, String> {
    rpc(h.inner().clone(), "scout_mail_thread", params).await
}
#[tauri::command]
async fn scout_mail_attachment(h: State<'_, Host>, params: Value) -> Result<Value, String> {
    rpc(h.inner().clone(), "scout_mail_attachment", params).await
}
#[tauri::command]
async fn scout_mail_send(h: State<'_, Host>, params: Value) -> Result<Value, String> {
    rpc(h.inner().clone(), "scout_mail_send", params).await
}
#[tauri::command]
async fn scout_mail_draft(h: State<'_, Host>, params: Value) -> Result<Value, String> {
    rpc(h.inner().clone(), "scout_mail_draft", params).await
}
#[tauri::command]
async fn scout_mail_archive(h: State<'_, Host>, params: Value) -> Result<Value, String> {
    rpc(h.inner().clone(), "scout_mail_archive", params).await
}
#[tauri::command]
async fn scout_mail_mark_read(h: State<'_, Host>, params: Value) -> Result<Value, String> {
    rpc(h.inner().clone(), "scout_mail_mark_read", params).await
}
// Scout automation (bucket revisions, issues, proposals, restricted runs). Core: crates/core/src/scout_auto.rs.
#[tauri::command]
async fn scout_auto_state(h: State<'_, Host>) -> Result<Value, String> {
    rpc(h.inner().clone(), "scout_auto_state", json!({})).await
}
#[tauri::command]
async fn scout_auto_activate(
    h: State<'_, Host>,
    bucket_id: String,
    mode: String,
    revision: String,
    account: Option<String>,
    project: Option<String>,
) -> Result<Value, String> {
    rpc(h.inner().clone(), "scout_auto_activate", json!({"bucket_id":bucket_id,"mode":mode,"revision":revision,"account":account,"project":project})).await
}
#[tauri::command]
async fn scout_auto_pause(
    h: State<'_, Host>,
    bucket_id: String,
    paused: bool,
) -> Result<Value, String> {
    rpc(
        h.inner().clone(),
        "scout_auto_pause",
        json!({"bucket_id":bucket_id,"paused":paused}),
    )
    .await
}
#[tauri::command]
async fn scout_auto_proposals(
    h: State<'_, Host>,
    state: Option<String>,
    bucket_id: Option<String>,
) -> Result<Value, String> {
    rpc(
        h.inner().clone(),
        "scout_auto_proposals",
        json!({"state":state,"bucket_id":bucket_id}),
    )
    .await
}
#[tauri::command]
async fn scout_auto_respond(
    h: State<'_, Host>,
    id: String,
    decision: String,
    request_id: Option<String>,
) -> Result<Value, String> {
    rpc(
        h.inner().clone(),
        "scout_auto_respond",
        json!({"id":id,"decision":decision,"request_id":request_id}),
    )
    .await
}
#[tauri::command]
async fn scout_auto_issue_action(
    h: State<'_, Host>,
    id: String,
    action: String,
    until: Option<Value>,
    note: Option<String>,
) -> Result<Value, String> {
    rpc(
        h.inner().clone(),
        "scout_auto_issue_action",
        json!({"id":id,"action":action,"until":until,"note":note}),
    )
    .await
}
#[tauri::command]
async fn scout_auto_muted_senders(h: State<'_, Host>) -> Result<Value, String> {
    rpc(h.inner().clone(), "scout_auto_muted_senders", json!({})).await
}
#[tauri::command]
async fn scout_auto_unmute_sender(
    h: State<'_, Host>,
    sender: String,
    account: String,
    bucket_id: String,
) -> Result<Value, String> {
    rpc(
        h.inner().clone(),
        "scout_auto_unmute_sender",
        json!({"sender":sender,"account":account,"bucket_id":bucket_id}),
    )
    .await
}
#[tauri::command]
async fn scout_auto_run_status(h: State<'_, Host>, proposal_id: String) -> Result<Value, String> {
    rpc(
        h.inner().clone(),
        "scout_auto_run_status",
        json!({"proposal_id":proposal_id}),
    )
    .await
}
#[tauri::command]
async fn scout_auto_delete_bucket(h: State<'_, Host>, params: Value) -> Result<Value, String> {
    rpc(h.inner().clone(), "scout_auto_delete_bucket", params).await
}
#[tauri::command]
async fn scout_auto_run_item(h: State<'_, Host>, params: Value) -> Result<Value, String> {
    rpc(h.inner().clone(), "scout_auto_run_item", params).await
}
/// Agent-free Scout inflow: incremental Gmail fetch, upsert, deterministic bucket match, proposals.
/// Returns `{syncedAt, sources:[{sourceId, fetched, newItems, error?}], matched, proposed, executed, needsAgent}`;
/// a concurrent call fails with `already_running`. Core: crates/core/src/scout_sync.rs.
#[tauri::command]
async fn scout_sync_now(h: State<'_, Host>) -> Result<Value, String> {
    rpc(h.inner().clone(), "scout_sync_now", json!({})).await
}
/// One-time import of the Scout app's data into `scout-v6/`. Core: crates/core/src/scout_import.rs. Desktop only (not exposed to the phone companion).
#[tauri::command]
async fn scout_import_status(h: State<'_, Host>) -> Result<Value, String> {
    rpc(h.inner().clone(), "scout_import_status", json!({})).await
}
#[tauri::command]
async fn scout_import_run(h: State<'_, Host>) -> Result<Value, String> {
    rpc(h.inner().clone(), "scout_import_run", json!({})).await
}
/// `{limit?, before?, account?}` -> `{entries: FeedEntry[], nextBefore?}`, newest first; `account` keeps one mail address (filtered before paging). Core: crates/core/src/scout_feed.rs.
#[tauri::command]
async fn scout_feed_list(h: State<'_, Host>, params: Value) -> Result<Value, String> {
    rpc(h.inner().clone(), "scout_feed_list", params).await
}
/// `{ids?, account?, bucketId?}` -> `{marked}`: marks Feed posts read (durable, in scout-feed.json). Core: crates/core/src/scout_feed.rs.
#[tauri::command]
async fn scout_feed_mark_read(h: State<'_, Host>, params: Value) -> Result<Value, String> {
    rpc(h.inner().clone(), "scout_feed_mark_read", params).await
}
/// `{}` -> `{records: NotifyRecord[]}`, oldest first, undelivered "Notify me" step records only.
#[tauri::command]
async fn scout_notify_pending(h: State<'_, Host>, params: Value) -> Result<Value, String> {
    rpc(h.inner().clone(), "scout_notify_pending", params).await
}
/// `{ids: string[]}` -> `{acked: number}`; marks the records delivered for good.
#[tauri::command]
async fn scout_notify_ack(h: State<'_, Host>, params: Value) -> Result<Value, String> {
    rpc(h.inner().clone(), "scout_notify_ack", params).await
}
#[tauri::command]
async fn scout_notes_list(h: State<'_, Host>, params: Value) -> Result<Value, String> {
    rpc(h.inner().clone(), "scout_notes_list", params).await
}
#[tauri::command]
async fn scout_notes_get(h: State<'_, Host>, params: Value) -> Result<Value, String> {
    rpc(h.inner().clone(), "scout_notes_get", params).await
}
#[tauri::command]
async fn scout_notes_passes(h: State<'_, Host>, params: Value) -> Result<Value, String> {
    rpc(h.inner().clone(), "scout_notes_passes", params).await
}
#[tauri::command]
async fn scout_notes_run_pass(h: State<'_, Host>, params: Value) -> Result<Value, String> {
    rpc(h.inner().clone(), "scout_notes_run_pass", params).await
}
#[tauri::command]
async fn scout_notes_restore(h: State<'_, Host>, params: Value) -> Result<Value, String> {
    rpc(h.inner().clone(), "scout_notes_restore", params).await
}
#[tauri::command]
async fn scout_notes_mark_read(h: State<'_, Host>, params: Value) -> Result<Value, String> {
    rpc(h.inner().clone(), "scout_notes_mark_read", params).await
}
#[tauri::command]
async fn scout_notes_set_thread(h: State<'_, Host>, params: Value) -> Result<Value, String> {
    rpc(h.inner().clone(), "scout_notes_set_thread", params).await
}
#[tauri::command]
async fn scout_auto_undo(h: State<'_, Host>, proposal_id: String) -> Result<Value, String> {
    rpc(
        h.inner().clone(),
        "scout_auto_undo",
        json!({"proposal_id":proposal_id}),
    )
    .await
}
#[tauri::command]
async fn scout_auto_run_triage(
    h: State<'_, Host>,
    model: Option<String>,
    project: Option<String>,
    account: Option<String>,
    prompt: String,
    request_id: Option<String>,
) -> Result<Value, String> {
    rpc(h.inner().clone(), "scout_auto_run_triage", json!({"model":model,"project":project,"account":account,"prompt":prompt,"request_id":request_id})).await
}
#[tauri::command]
async fn connectors_apple_mail_accounts(h: State<'_, Host>) -> Result<Value, String> {
    rpc(
        h.inner().clone(),
        "connectors_apple_mail_accounts",
        json!({}),
    )
    .await
}
/// Gmail history signals for Scout's suggestions: `sources` is `[{sourceId, account}]`. Host errors reach the UI unchanged.
#[tauri::command]
async fn scout_history_signals(
    h: State<'_, Host>,
    sources: Vec<Value>,
    window_days: Option<i64>,
) -> Result<Value, String> {
    rpc(
        h.inner().clone(),
        "google_history_signals",
        json!({"sources": sources, "windowDays": window_days}),
    )
    .await
}
// Scout data files and bucket-private skills live under `<root>/scout-v6/`; see scout_files.rs and scout_skills.rs.
#[tauri::command]
fn scout_inbox_read(h: State<'_, Host>) -> Result<String, String> {
    crate::scout_files::inbox_read(&h.root).map(|v| v.to_string())
}
#[tauri::command]
fn scout_sources_read(h: State<'_, Host>) -> Result<String, String> {
    crate::scout_files::sources_read(&h.root).map(|v| v.to_string())
}
#[tauri::command]
fn scout_sources_write(h: State<'_, Host>, content: String) -> Result<String, String> {
    crate::scout_files::sources_write(&h.root, &content).map(|v| v.to_string())
}
#[tauri::command]
fn scout_file_read(h: State<'_, Host>, name: String) -> Result<String, String> {
    crate::scout_files::file_read(&h.root, &name).map(|v| v.to_string())
}
#[tauri::command]
fn scout_file_write(h: State<'_, Host>, name: String, content: String) -> Result<String, String> {
    crate::scout_files::file_write(&h.root, &name, &content).map(|v| v.to_string())
}
/// Bucket-private Scout skills (`<root>/scout-v6/scout-skills/<bucketId>/<skill>/`); see scout_skills.rs. `path` is relative to the bucket folder.
#[tauri::command]
fn scout_skill_list(h: State<'_, Host>, bucket_id: String, skill: String) -> Result<Value, String> {
    crate::scout_skills::list(&h.root, &bucket_id, &skill)
}
#[tauri::command]
fn scout_skill_read_text(
    h: State<'_, Host>,
    bucket_id: String,
    path: String,
) -> Result<String, String> {
    crate::scout_skills::read_text(&h.root, &bucket_id, &path)
}
#[tauri::command]
fn scout_skill_write_text(
    h: State<'_, Host>,
    bucket_id: String,
    path: String,
    content: String,
) -> Result<Value, String> {
    crate::scout_skills::write_text(&h.root, &bucket_id, &path, &content)
}
#[tauri::command]
fn scout_skill_upload(
    h: State<'_, Host>,
    bucket_id: String,
    path: String,
    data_base64: Option<String>,
    source_path: Option<String>,
) -> Result<Value, String> {
    crate::scout_skills::upload(
        &h.root,
        &bucket_id,
        &path,
        data_base64.as_deref(),
        source_path.as_deref(),
    )
}
#[tauri::command]
fn scout_skill_replace(
    h: State<'_, Host>,
    bucket_id: String,
    path: String,
    data_base64: Option<String>,
    source_path: Option<String>,
) -> Result<Value, String> {
    crate::scout_skills::replace(
        &h.root,
        &bucket_id,
        &path,
        data_base64.as_deref(),
        source_path.as_deref(),
    )
}
#[tauri::command]
fn scout_skill_delete(
    h: State<'_, Host>,
    bucket_id: String,
    path: String,
) -> Result<Value, String> {
    crate::scout_skills::delete(&h.root, &bucket_id, &path)
}
#[tauri::command]
fn scout_skill_mkdir(h: State<'_, Host>, bucket_id: String, path: String) -> Result<Value, String> {
    crate::scout_skills::mkdir(&h.root, &bucket_id, &path)
}
#[tauri::command]
fn scout_skill_create_from_shared(
    h: State<'_, Host>,
    bucket_id: String,
    shared_skill_name: String,
) -> Result<Value, String> {
    crate::scout_skills::create_from_shared(&h.root, &bucket_id, &shared_skill_name)
}
#[tauri::command]
fn scout_skill_read_bytes(
    h: State<'_, Host>,
    bucket_id: String,
    path: String,
) -> Result<Value, String> {
    crate::scout_skills::read_bytes(&h.root, &bucket_id, &path)
}
// Apple Mail runs osascript in the host process (macOS attributes the Automation grant per process).
#[tauri::command]
async fn apple_mail_status(h: State<'_, Host>) -> Result<Value, String> {
    rpc(h.inner().clone(), "apple_mail_status", json!({})).await
}
#[tauri::command]
async fn apple_mail_set_enabled(h: State<'_, Host>, enabled: bool) -> Result<Value, String> {
    rpc(
        h.inner().clone(),
        "apple_mail_set_enabled",
        json!({"enabled":enabled}),
    )
    .await
}
#[tauri::command]
async fn apple_mail_check_access(h: State<'_, Host>) -> Result<Value, String> {
    rpc(h.inner().clone(), "apple_mail_check_access", json!({})).await
}
#[tauri::command]
async fn stop_all(h: State<'_, Host>) -> Result<Value, String> {
    rpc(h.inner().clone(), "stop_all", json!({})).await
}
#[cfg(target_os = "macos")]
#[tauri::command]
pub(crate) async fn voice_connection(
    h: State<'_, Host>,
    operation: String,
    input: Value,
) -> Result<Value, String> {
    let root = h.root.clone();
    tauri::async_runtime::spawn_blocking(move || {
        crate::voice::connections::call(&root, &operation, &input)
    })
    .await
    .map_err(|e| e.to_string())?
}
/// Call debug recording: `{enabled, session}` (the preference, and the active call's session id).
#[cfg(target_os = "macos")]
#[tauri::command]
pub(crate) async fn call_debug_state(h: State<'_, Host>) -> Result<serde_json::Value, String> {
    Ok(crate::voice::call_debug::state(&h.root))
}
/// Call debug recording: a batch of the desktop call controller's events (`src: "desktop-ui"`).
#[cfg(target_os = "macos")]
#[tauri::command]
pub(crate) async fn call_debug_events(
    h: State<'_, Host>,
    events: Vec<serde_json::Value>,
    r#final: bool,
) -> Result<serde_json::Value, String> {
    let session = crate::voice::call_debug::state(&h.root)["session"]
        .as_str()
        .map(str::to_string);
    let Some(session) = session else {
        return Ok(serde_json::json!({"accepted": 0, "active": false}));
    };
    crate::voice::call_debug::ingest_batch(
        &h.root,
        "desktop-ui",
        &serde_json::json!({"session": session, "events": events, "final": r#final}),
    )
}
#[cfg(target_os = "macos")]
#[tauri::command]
pub(crate) async fn recording_review(
    h: State<'_, Host>,
    input: serde_json::Value,
) -> Result<serde_json::Value, String> {
    let root = h.root.clone();
    tauri::async_runtime::spawn_blocking(move || {
        freddai_core::recording_retention::request(&root, &input)
    })
    .await
    .map_err(|e| e.to_string())?
}
/// Opens the call-debug folder in Finder.
#[cfg(target_os = "macos")]
#[tauri::command]
pub(crate) async fn call_debug_open_folder(h: State<'_, Host>) -> Result<(), String> {
    let dir = crate::voice::call_debug::folder(&h.root)?;
    let status = std::process::Command::new("open")
        .arg(&dir)
        .status()
        .map_err(|e| format!("Could not open {}: {e}", dir.display()))?;
    if status.success() {
        Ok(())
    } else {
        Err(format!(
            "Finder could not open {} ({status})",
            dir.display()
        ))
    }
}
/// Deletes every recorded call session except one that is recording right now.
#[cfg(target_os = "macos")]
#[tauri::command]
pub(crate) async fn call_debug_delete_all(h: State<'_, Host>) -> Result<serde_json::Value, String> {
    let root = h.root.clone();
    tauri::async_runtime::spawn_blocking(move || crate::voice::call_debug::delete_all(&root))
        .await
        .map_err(|e| e.to_string())?
}
#[cfg(target_os = "macos")]
#[tauri::command]
pub(crate) async fn voice_status(h: State<'_, Host>) -> Result<crate::voice::VoiceStatus, String> {
    Ok(crate::voice::status(&h.root))
}
#[cfg(target_os = "macos")]
#[tauri::command]
pub(crate) async fn voice_update_settings(
    h: State<'_, Host>,
    settings: crate::voice::settings::SettingsPatch,
) -> Result<crate::voice::VoiceStatus, String> {
    let root = h.root.clone();
    let disables_local = settings.local_voice_enabled == Some(false);
    tauri::async_runtime::spawn_blocking(move || {
        let r = crate::voice::update_settings(&root, settings);
        if r.is_ok() && disables_local {
            crate::voice::local_tts::shutdown_global();
        }
        r
    })
    .await
    .map_err(|e| e.to_string())?
}
#[cfg(target_os = "macos")]
#[tauri::command]
pub(crate) async fn voice_dictionary_list(h: State<'_, Host>) -> Result<serde_json::Value, String> {
    let root = h.root.clone();
    tauri::async_runtime::spawn_blocking(move || {
        freddai_core::voice_dictionary::list(&root)
            .map(|rules| serde_json::json!({ "rules": rules }))
    })
    .await
    .map_err(|e| e.to_string())?
}
#[cfg(target_os = "macos")]
#[tauri::command]
pub(crate) async fn voice_dictionary_add(
    h: State<'_, Host>,
    input: freddai_core::voice_dictionary::RuleInput,
) -> Result<freddai_core::voice_dictionary::DictionaryRule, String> {
    let root = h.root.clone();
    tauri::async_runtime::spawn_blocking(move || {
        freddai_core::voice_dictionary::add(&root, input, "settings")
    })
    .await
    .map_err(|e| e.to_string())?
}
#[cfg(target_os = "macos")]
#[tauri::command]
pub(crate) async fn voice_dictionary_update(
    h: State<'_, Host>,
    id: String,
    patch: freddai_core::voice_dictionary::RulePatch,
) -> Result<freddai_core::voice_dictionary::DictionaryRule, String> {
    let root = h.root.clone();
    tauri::async_runtime::spawn_blocking(move || {
        freddai_core::voice_dictionary::update(&root, &id, patch)
    })
    .await
    .map_err(|e| e.to_string())?
}
#[cfg(target_os = "macos")]
#[tauri::command]
pub(crate) async fn voice_dictionary_remove(
    h: State<'_, Host>,
    id: String,
) -> Result<freddai_core::voice_dictionary::DictionaryRule, String> {
    let root = h.root.clone();
    tauri::async_runtime::spawn_blocking(move || freddai_core::voice_dictionary::remove(&root, &id))
        .await
        .map_err(|e| e.to_string())?
}
#[cfg(target_os = "macos")]
#[tauri::command]
pub(crate) async fn voice_dictionary_preview(
    h: State<'_, Host>,
    text: String,
) -> Result<freddai_core::voice_dictionary::Applied, String> {
    let root = h.root.clone();
    tauri::async_runtime::spawn_blocking(move || {
        freddai_core::voice_dictionary::apply_from_disk(&root, &text)
    })
    .await
    .map_err(|e| e.to_string())?
}
#[cfg(target_os = "macos")]
#[tauri::command]
pub(crate) async fn voice_download_model(
    h: State<'_, Host>,
    id: String,
) -> Result<crate::voice::VoiceStatus, String> {
    let root = h.root.clone();
    tauri::async_runtime::spawn_blocking(move || crate::voice::download_model(&root, &id))
        .await
        .map_err(|e| e.to_string())?
}
#[cfg(target_os = "macos")]
#[tauri::command]
pub(crate) async fn voice_cancel_download(
    h: State<'_, Host>,
    id: String,
) -> Result<crate::voice::VoiceStatus, String> {
    let root = h.root.clone();
    tauri::async_runtime::spawn_blocking(move || crate::voice::cancel_download(&root, &id))
        .await
        .map_err(|e| e.to_string())?
}
#[cfg(target_os = "macos")]
#[tauri::command]
pub(crate) async fn voice_delete_model(
    h: State<'_, Host>,
    id: String,
) -> Result<crate::voice::VoiceStatus, String> {
    let root = h.root.clone();
    tauri::async_runtime::spawn_blocking(move || crate::voice::delete_model(&root, &id))
        .await
        .map_err(|e| e.to_string())?
}
#[cfg(target_os = "macos")]
#[tauri::command]
pub(crate) async fn voice_start_recording(h: State<'_, Host>) -> Result<(), String> {
    let root = h.root.clone();
    tauri::async_runtime::spawn_blocking(move || crate::voice::start_recording(&root))
        .await
        .map_err(|e| e.to_string())?
}
#[cfg(target_os = "macos")]
#[tauri::command]
pub(crate) async fn voice_stop_recording(
    h: State<'_, Host>,
) -> Result<crate::voice::Transcript, String> {
    let root = h.root.clone();
    tauri::async_runtime::spawn_blocking(move || crate::voice::stop_recording(&root))
        .await
        .map_err(|e| e.to_string())?
}
#[cfg(target_os = "macos")]
#[tauri::command]
pub(crate) fn voice_recording_level() -> f32 {
    crate::voice::recorder::level()
}
#[cfg(target_os = "macos")]
#[tauri::command]
pub(crate) async fn voice_cancel_recording() -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(crate::voice::cancel_recording)
        .await
        .map_err(|e| e.to_string())
}
#[cfg(target_os = "macos")]
pub(crate) fn voice_emitter(app: &tauri::AppHandle) -> crate::voice::call::Emit {
    let app = app.clone();
    std::sync::Arc::new(move |event: &str, payload: Value| {
        match event {
            "voice-tts://start" => crate::voice::call::set_playback(true),
            "voice-tts://end" => crate::voice::call::set_playback(false),
            _ => {}
        }
        if let Err(e) = tauri::Emitter::emit(&app, event, payload) {
            eprintln!("voice.emit.failed event={event} error={e}");
        }
    })
}
#[cfg(target_os = "macos")]
#[tauri::command]
pub(crate) async fn voice_call_start(
    app: tauri::AppHandle,
    h: State<'_, Host>,
    silence_ms: Option<u32>,
    min_speech_ms: Option<u32>,
) -> Result<(), String> {
    let (root, emit) = (h.root.clone(), voice_emitter(&app));
    tauri::async_runtime::spawn_blocking(move || {
        crate::voice::call::start(&root, emit, silence_ms, min_speech_ms)
    })
    .await
    .map_err(|e| e.to_string())?
}
#[cfg(target_os = "macos")]
#[tauri::command]
pub(crate) async fn voice_call_stop() -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(crate::voice::call::stop)
        .await
        .map_err(|e| e.to_string())?
}
#[cfg(target_os = "macos")]
#[tauri::command]
pub(crate) async fn voice_call_set_listening(listening: bool) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || crate::voice::call::set_listening(listening))
        .await
        .map_err(|e| e.to_string())?
}
#[cfg(target_os = "macos")]
#[tauri::command]
pub(crate) async fn voice_speak(
    app: tauri::AppHandle,
    text: String,
    voice: Option<String>,
    rate: Option<u32>,
) -> Result<(), String> {
    let emit = voice_emitter(&app);
    tauri::async_runtime::spawn_blocking(move || {
        crate::voice::tts::speak(&emit, &text, voice.as_deref(), rate)
    })
    .await
    .map_err(|e| e.to_string())?
}
#[cfg(target_os = "macos")]
#[tauri::command]
pub(crate) async fn voice_stop_speaking(app: tauri::AppHandle) -> Result<(), String> {
    let emit = voice_emitter(&app);
    tauri::async_runtime::spawn_blocking(move || crate::voice::tts::stop(&emit))
        .await
        .map_err(|e| e.to_string())
}
#[cfg(target_os = "macos")]
async fn local_voice_blocking<T: Send + 'static>(
    f: impl FnOnce() -> Result<T, String> + Send + 'static,
) -> Result<T, String> {
    tauri::async_runtime::spawn_blocking(f)
        .await
        .map_err(|e| e.to_string())?
}
#[cfg(target_os = "macos")]
#[tauri::command]
pub(crate) async fn voice_local_status(
    app: tauri::AppHandle,
    h: State<'_, Host>,
) -> Result<crate::voice::local_tts::LocalVoiceStatus, String> {
    let (root, emit) = (h.root.clone(), voice_emitter(&app));
    local_voice_blocking(move || Ok(crate::voice::local_tts::global(&root, &emit).status())).await
}
#[cfg(target_os = "macos")]
#[tauri::command]
pub(crate) async fn voice_local_set_enabled(
    app: tauri::AppHandle,
    h: State<'_, Host>,
    enabled: bool,
) -> Result<crate::voice::local_tts::LocalVoiceStatus, String> {
    let (root, emit) = (h.root.clone(), voice_emitter(&app));
    local_voice_blocking(move || crate::voice::local_tts::global(&root, &emit).set_enabled(enabled))
        .await
}
#[cfg(target_os = "macos")]
#[tauri::command]
pub(crate) async fn voice_local_setup(
    app: tauri::AppHandle,
    h: State<'_, Host>,
) -> Result<(), String> {
    let (root, emit) = (h.root.clone(), voice_emitter(&app));
    local_voice_blocking(move || crate::voice::local_tts::global(&root, &emit).setup()).await
}
#[cfg(target_os = "macos")]
#[tauri::command]
pub(crate) async fn voice_local_import_voice(
    app: tauri::AppHandle,
    h: State<'_, Host>,
    wav_path: String,
    transcript: String,
    name: String,
    attribution: String,
) -> Result<crate::voice::local_tts::LocalVoice, String> {
    let (root, emit) = (h.root.clone(), voice_emitter(&app));
    local_voice_blocking(move || {
        crate::voice::local_tts::global(&root, &emit).import_voice(
            &wav_path,
            &transcript,
            &name,
            &attribution,
        )
    })
    .await
}
#[cfg(target_os = "macos")]
#[tauri::command]
pub(crate) async fn voice_local_select_voice(
    app: tauri::AppHandle,
    h: State<'_, Host>,
    id: String,
) -> Result<crate::voice::local_tts::LocalVoice, String> {
    let (root, emit) = (h.root.clone(), voice_emitter(&app));
    local_voice_blocking(move || crate::voice::local_tts::global(&root, &emit).select_voice(&id))
        .await
}
#[cfg(target_os = "macos")]
#[tauri::command]
pub(crate) async fn voice_local_warm(
    app: tauri::AppHandle,
    h: State<'_, Host>,
) -> Result<(), String> {
    let (root, emit) = (h.root.clone(), voice_emitter(&app));
    local_voice_blocking(move || crate::voice::local_tts::global(&root, &emit).warm()).await
}
#[cfg(target_os = "macos")]
#[tauri::command]
pub(crate) async fn voice_local_speak(
    app: tauri::AppHandle,
    h: State<'_, Host>,
    utterance: String,
    seq: u32,
    text: String,
    join: Option<String>,
    text_ts: Option<f64>,
) -> Result<(), String> {
    let (root, emit) = (h.root.clone(), voice_emitter(&app));
    local_voice_blocking(move || {
        crate::voice::local_tts::global(&root, &emit).speak_with(
            &utterance,
            seq,
            &text,
            join.as_deref(),
            text_ts,
        )
    })
    .await
}
#[cfg(target_os = "macos")]
#[tauri::command]
pub(crate) async fn voice_local_finish(
    app: tauri::AppHandle,
    h: State<'_, Host>,
    utterance: String,
) -> Result<(), String> {
    let (root, emit) = (h.root.clone(), voice_emitter(&app));
    local_voice_blocking(move || crate::voice::local_tts::global(&root, &emit).finish(&utterance))
        .await
}
#[cfg(target_os = "macos")]
#[tauri::command]
pub(crate) async fn voice_local_stop(
    app: tauri::AppHandle,
    h: State<'_, Host>,
    utterance: Option<String>,
) -> Result<(), String> {
    let (root, emit) = (h.root.clone(), voice_emitter(&app));
    local_voice_blocking(move || {
        let voice = crate::voice::local_tts::global(&root, &emit);
        match utterance {
            Some(id) => voice.stop_utterance(&id),
            None => voice.stop(),
        }
    })
    .await
}
#[cfg(target_os = "macos")]
#[tauri::command]
pub(crate) async fn voice_local_release(
    app: tauri::AppHandle,
    h: State<'_, Host>,
) -> Result<(), String> {
    let (root, emit) = (h.root.clone(), voice_emitter(&app));
    local_voice_blocking(move || {
        crate::voice::local_tts::global(&root, &emit).release();
        Ok(())
    })
    .await
}
/// Host speech for satellites: `operation` is status|warm|synthesize|release, `input` is `{text?}`. A satellite Mac
/// forwards this to the host (it is not in `LOCAL_COMMANDS`); on the host it is answered here by the same
/// headless handler as the `local_speech` companion operation. Errors: `local_voice:<code>: <message>`.
#[cfg(target_os = "macos")]
#[tauri::command]
pub(crate) async fn voice_local_remote(
    h: State<'_, Host>,
    operation: String,
    input: Value,
) -> Result<Value, String> {
    let root = h.root.clone();
    local_voice_blocking(move || {
        crate::voice::local_tts::local_speech_remote(&root, &operation, &input)
    })
    .await
}
#[cfg(target_os = "macos")]
#[tauri::command]
pub(crate) async fn voice_list_voices() -> Result<Vec<crate::voice::tts::Voice>, String> {
    tauri::async_runtime::spawn_blocking(crate::voice::tts::list_voices)
        .await
        .map_err(|e| e.to_string())?
}
#[tauri::command]
pub(crate) fn startup_status() -> bool {
    #[cfg(windows)]
    return crate::windows_startup::enabled();
    #[cfg(not(windows))]
    {
        std::env::var_os("HOME")
            .map(|h| {
                PathBuf::from(h)
                    .join("Library/LaunchAgents/com.freddai.host.plist")
                    .exists()
            })
            .unwrap_or(false)
    }
}
#[tauri::command]
fn set_start_at_login(h: State<Host>, enabled: bool) -> Result<(), String> {
    configure_start_at_login(h.inner(), enabled)
}
pub(crate) fn configure_start_at_login(h: &Host, enabled: bool) -> Result<(), String> {
    #[cfg(windows)]
    return crate::windows_startup::configure(&h.binary, &h.root, enabled);
    #[cfg(not(windows))]
    {
        let home = std::env::var_os("HOME").ok_or("Cannot find home directory")?;
        let dir = PathBuf::from(home).join("Library/LaunchAgents");
        fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
        let file = dir.join("com.freddai.host.plist");
        if !enabled {
            if file.exists() {
                fs::remove_file(file).map_err(|e| e.to_string())?;
            }
            return Ok(());
        }
        fn xml(s: &str) -> String {
            s.replace('&', "&amp;")
                .replace('<', "&lt;")
                .replace('>', "&gt;")
                .replace('"', "&quot;")
        }
        let bin = h.binary.clone();
        let plist=format!("<?xml version=\"1.0\" encoding=\"UTF-8\"?><!DOCTYPE plist PUBLIC \"-//Apple//DTD PLIST 1.0//EN\" \"http://www.apple.com/DTDs/PropertyList-1.0.dtd\"><plist version=\"1.0\"><dict><key>Label</key><string>com.freddai.host</string><key>ProgramArguments</key><array><string>{}</string><string>--host</string><string>{}</string></array><key>RunAtLoad</key><true/><key>ProcessType</key><string>Background</string></dict></plist>",xml(&bin.to_string_lossy()),xml(&h.root.to_string_lossy()));
        fs::write(file, plist).map_err(|e| e.to_string())
    }
}

#[tauri::command]
fn platform() -> &'static str {
    "desktop"
}

#[tauri::command]
fn companion_devices(h: State<'_, Host>) -> Result<Value, String> {
    crate::companion_pairing::status(&h.root)
}
#[tauri::command]
fn companion_device_action(
    h: State<'_, Host>,
    action: String,
    id: String,
) -> Result<Value, String> {
    #[cfg(target_os = "macos")]
    if action == "begin" {
        crate::companion_pairing::provision(&h.root)?;
        crate::companion_server::ensure(h.root.clone(), h.binary.clone())?;
    }
    crate::companion_pairing::control(&h.root, &action, &id)
}
#[cfg(target_os = "macos")]
#[tauri::command]
fn awake_status(h: State<'_, Host>) -> Result<Value, String> {
    crate::awake::status(&h.root)
}
#[cfg(target_os = "macos")]
#[tauri::command]
fn awake_set_settings(
    h: State<'_, Host>,
    while_working: bool,
    while_paired: bool,
) -> Result<Value, String> {
    crate::awake::save_settings(
        &h.root,
        &crate::awake::AwakeSettings {
            while_working,
            while_paired,
        },
    )?;
    crate::awake::status(&h.root)
}
#[tauri::command]
fn notifications_settings(
    h: State<'_, Host>,
) -> Result<crate::notifications::NotificationSettings, String> {
    crate::notifications::load_settings(&h.root)
}
#[tauri::command]
fn notifications_set_settings(
    h: State<'_, Host>,
    settings: crate::notifications::NotificationSettings,
) -> Result<crate::notifications::NotificationSettings, String> {
    crate::notifications::save_settings(&h.root, &settings)?;
    Ok(settings)
}
/// Push `kind` for `thread_id` to every paired phone with a push registration (docs/companion-push.md).
/// Async + spawn_blocking: one blocking relay POST per device must not stall the UI thread.
#[cfg(target_os = "macos")]
#[tauri::command]
async fn companion_push_notify(
    h: State<'_, Host>,
    kind: String,
    thread_id: String,
    event_id: Option<String>,
) -> Result<crate::companion_push::PushReport, String> {
    let root = h.root.clone();
    tauri::async_runtime::spawn_blocking(move || {
        crate::companion_push::notify(&root, &kind, &thread_id, event_id.as_deref())
    })
    .await
    .map_err(|e| e.to_string())?
}
/// Desktop call heartbeat (JS: `invoke("call_presence_beat", { threadId })`); stays live 45 s unless beaten again.
#[tauri::command]
fn call_presence_beat(
    app: tauri::AppHandle,
    h: State<'_, Host>,
    thread_id: String,
) -> Result<(), String> {
    if thread_id.is_empty() || thread_id.len() > 200 {
        return Err(
            "call_presence_beat.threadId must be a thread id of 1 to 200 characters".into(),
        );
    }
    crate::call_presence::beat_and_emit(&app, "desktop", &thread_id);
    crate::call_presence::phone_beat(&h.root, "desktop", &thread_id)
}
#[tauri::command]
fn call_presence_end(app: tauri::AppHandle, h: State<'_, Host>) -> Result<(), String> {
    crate::call_presence::end_and_emit(&app, "desktop");
    crate::call_presence::phone_end(&h.root, "desktop")
}
#[tauri::command]
fn call_presence_threads() -> Vec<String> {
    crate::call_presence::active_threads()
}
#[tauri::command]
fn notifications_show_native(
    app: tauri::AppHandle,
    title: String,
    body: String,
) -> Result<(), String> {
    use tauri_plugin_notification::NotificationExt;
    app.notification()
        .builder()
        .title(title)
        .body(body)
        .show()
        .map_err(|e| {
            eprintln!("notifications: cannot show system notification: {e}");
            e.to_string()
        })
}

pub fn run(context: tauri::Context<tauri::Wry>) {
    let builder = tauri::Builder::default().plugin(tauri_plugin_opener::init());
    #[cfg(target_os = "macos")]
    let builder = builder.plugin(crate::show_and_tell::shortcut_plugin());
    builder
        .register_uri_scheme_protocol(crate::local_preview::SCHEME, |_, request| {
            crate::local_preview::respond(request.uri().path())
        })
        .register_uri_scheme_protocol(crate::board_frame::SCHEME, |_, request| {
            crate::board_frame::protocol(request.method().as_str(), request.uri().path())
        })
        .plugin(tauri_plugin_dialog::init())
        .manage(crate::call_focus::FocusState::new(false))
        .on_window_event(|window, event| {
            #[cfg(target_os = "macos")]
            // Keep the dashboard webview (including drafts and call state) on
            // ordinary close. Explicit app quit still tears down all windows.
            #[cfg(target_os = "macos")]
            if let tauri::WindowEvent::CloseRequested { api, .. } = event {
                if window.label() == "main" {
                    match window.hide() {
                        Ok(()) => api.prevent_close(),
                        Err(error) => eprintln!("ev=dashboard.hide_failed error={error:?}"),
                    }
                }
            }
            crate::call_focus::on_window_event(window, event);
            if let tauri::WindowEvent::DragDrop(drag) = event {
                log_drag_drop("window", window.label(), drag);
            }
            // CloseRequested, not Destroyed: Destroyed also fires for every window on quit and would empty the saved list.
            if let tauri::WindowEvent::CloseRequested { .. } = event {
                if window.label().starts_with("thread-") {
                    if let Some(state) = window
                        .app_handle()
                        .try_state::<crate::thread_restore::ThreadWindows>()
                    {
                        state.closed(window.label());
                    }
                }
            }
        })
        .on_webview_event(|webview, event| {
            if let tauri::WebviewEvent::DragDrop(drag) = event {
                log_drag_drop("webview", webview.label(), drag);
            }
        })
        .plugin(tauri_plugin_updater::Builder::new().build())
        .plugin(tauri_plugin_process::init())
        .plugin(tauri_plugin_notification::init())
        .setup(|app| {
            // FREDDAI_ROOT points a second, isolated instance (dev or test) at its own data dir;
            // the default is the bundle identifier's app data dir. Logged so a misdirected run is visible.
            let root = match std::env::var_os("FREDDAI_ROOT") {
                Some(dir) if !dir.is_empty() => {
                    let dir = PathBuf::from(dir);
                    eprintln!(
                        "{}",
                        json!({"event": "root.override", "root": dir.to_string_lossy()})
                    );
                    dir
                }
                _ => app.path().app_data_dir()?,
            };
            fs::create_dir_all(&root)?;
            let binary = host_binary(&root)?;
            #[cfg(target_os = "macos")]
            prune_host_cache(&root);
            let host = Host::new(root, binary);
            crate::storage_upgrade::set_app(app.handle().clone());
            crate::call_presence::start_ticker(app.handle().clone(), host.root.clone());
            #[cfg(target_os = "macos")]
            crate::call_focus::init(app.handle());
            // Run on a worker so a long storage upgrade does not block the event loop (and the window).
            // Quick starts finish within the grace period and behave exactly as before.
            let (tx, rx) = std::sync::mpsc::channel();
            let worker = host.clone();
            std::thread::spawn(move || {
                let _ = tx.send(ensure_host(&worker));
            });
            // An installed update reaches a busy host through its idle handshake: keep asking, off the UI.
            let watcher = host.clone();
            std::thread::spawn(move || loop {
                std::thread::sleep(IDLE_UPGRADE_WATCH);
                watcher.idle_upgrade_tick();
            });
            // Independent of post_start: a failed or delayed start must not leave phones without a supervised server.
            #[cfg(target_os = "macos")]
            crate::companion_server::supervise(host.root.clone(), host.binary.clone(), "gui");
            let post_start = |host: &Host| -> Result<(), String> {
                if startup_status() {
                    configure_start_at_login(host, true)?;
                }
                #[cfg(target_os = "macos")]
                crate::companion_server::ensure(host.root.clone(), host.binary.clone())?;
                Ok(())
            };
            match rx.recv_timeout(Duration::from_secs(2)) {
                // A storage error is latched and shown in the window with a Try again button; do not abort launch.
                Ok(Err(e)) if host.start_latch.lock().unwrap().current().is_some() => {
                    eprintln!(
                        "{}",
                        json!({"event": "host_startup.storage_error_shown_in_ui", "error": e})
                    );
                }
                Ok(result) => {
                    result.map_err(std::io::Error::other)?;
                    post_start(&host).map_err(std::io::Error::other)?;
                }
                Err(_) => {
                    // Still starting (storage upgrade): open the window now; the UI shows progress and
                    // its own host calls report any failure through the existing startup error.
                    let host = host.clone();
                    std::thread::spawn(move || match rx.recv() {
                        Ok(Ok(())) => {
                            if let Err(e) = post_start(&host) {
                                eprintln!(
                                    "{}",
                                    json!({"event": "host_startup.post_start_failed", "error": e})
                                );
                            }
                        }
                        Ok(Err(e)) => eprintln!(
                            "{}",
                            json!({"event": "host_startup.deferred_failed", "error": e})
                        ),
                        Err(e) => eprintln!(
                            "{}",
                            json!({"event": "host_startup.worker_lost", "error": e.to_string()})
                        ),
                    });
                }
            }
            crate::ui_zoom::init(&host.root);
            create_dashboard(app.handle(), host.root.clone())?;
            app.manage(crate::thread_restore::ThreadWindows::new(host.root.clone()));
            app.manage(crate::board_restore::BoardWindows::new(host.root.clone()));
            // Private threads left by a crash or force-quit are closed for good before anything is restored.
            // Not in satellite mode: that Mac does not own the host's threads.
            if !crate::satellite::enabled() {
                let sweep_host = host.clone();
                tauri::async_runtime::spawn(async move {
                    match private_sweep_host(sweep_host).await {
                        Ok(n) => eprintln!("{}", json!({"event": "private.sweep", "purged": n})),
                        Err(e) => eprintln!(
                            "{}",
                            json!({"event": "private.sweep_failed", "error": e})
                        ),
                    }
                });
            }
            app.manage(host);
            app.manage(crate::terminal::Terminals::default());
            app.manage(crate::dashboard_home::DashboardHome::default());
            #[cfg(target_os = "macos")]
            crate::show_and_tell::init(app.handle(), &app.state::<Host>().root);
            crate::vault_worker::start(app.handle());
            crate::host_changes::start(app.handle(), app.state::<Host>().root.clone());
            crate::updater::start(app.handle());
            #[cfg(target_os = "macos")]
            crate::updater::install_menu(app)?;
            #[cfg(target_os = "macos")]
            install_dashboard_menu(app)?;
            #[cfg(target_os = "macos")]
            crate::ui_zoom::install_menu(app)?;
            crate::thread_restore::restore_on_launch(app.handle().clone());
            crate::board_restore::restore_on_launch(app.handle().clone());
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            storage_upgrade_status,
            storage_start_failure,
            retry_host_start,
            vscode_available,
            open_project_vscode,
            open_app_window,
            focus_main_window,
            crate::dashboard_home::dashboard_home_ack,
            crate::dashboard_home::dashboard_take_recovery,
            crate::ui_error_log::ui_error_log,
            drag_debug_log,
            voice_log,
            crate::perf_probe::perf_probe_enabled,
            crate::perf_probe::perf_probe_log,
            crate::view_cache::view_cache_get,
            crate::view_cache::view_cache_put,
            crate::view_cache::view_cache_remove,
            crate::view_cache::view_cache_clear_scope,
            crate::view_cache::view_cache_clear_all,
            crate::view_cache::view_cache_retain_scopes,
            crate::view_cache::view_cache_stats,
            view_cache_identity,
            crate::native_drag::set_drag_regions,
            crate::ui_zoom::ui_zoom_command,
            crate::ui_zoom::ui_zoom_level,
            crate::deep_link::deep_link_take,
            preview_open,
            project_server_status,
            project_server_start,
            project_server_stop,
            project_servers_status,
            preview_port_listening,
            #[cfg(target_os = "macos")]
            crate::satellite::satellite_onboarding_needed,
            #[cfg(target_os = "macos")]
            crate::satellite::satellite_finish_onboarding,
            #[cfg(target_os = "macos")]
            crate::satellite::satellite_mode,
            #[cfg(target_os = "macos")]
            crate::satellite::satellite_set_mode,
            crate::browser::browser_view,
            crate::browser::vault_login_window,
            platform,
            open_thread_window,
            open_board_window,
            companion_devices,
            companion_device_action,
            #[cfg(target_os = "macos")]
            awake_status,
            #[cfg(target_os = "macos")]
            awake_set_settings,
            notifications_settings,
            notifications_set_settings,
            notifications_show_native,
            call_presence_beat,
            call_presence_end,
            call_presence_threads,
            #[cfg(target_os = "macos")]
            crate::call_window::call_window,
            #[cfg(target_os = "macos")]
            crate::call_focus::call_focus_report,
            #[cfg(target_os = "macos")]
            crate::call_focus::call_focus_current,
            #[cfg(target_os = "macos")]
            crate::call_focus::call_focus_clear,
            #[cfg(target_os = "macos")]
            companion_push_notify,
            git_history,
            agent_config,
            skills,
            git_status,
            git_diff_file,
            git_stage,
            git_unstage,
            git_discard,
            git_commit,
            git_push,
            git_pull,
            git_branches,
            git_switch_branch,
            git_pr_status,
            git_create_pr,
            git_ship_preview,
            git_commit_message_start,
            git_commit_message_state,
            crate::terminal::terminal_open,
            crate::terminal::terminal_write,
            crate::terminal::terminal_resize,
            crate::terminal::terminal_close,
            snapshot,
            snapshot_since,
            tool_text,
            thread_history,
            thread_message,
            detect_agents,
            detect_existing_sign_ins,
            connect_existing,
            add_account,
            set_account_enabled,
            remove_account,
            rename_account,
            recolor_account,
            save_project,
            set_project_hidden,
            set_project_pinned,
            import_project,
            import_candidates,
            import_sessions,
            save_preferences,
            save_thread_list,
            load_project_order,
            save_project_order,
            load_account_order,
            save_account_order,
            commander_state,
            commander_todos,
            commander_todo_save,
            commander_notes,
            commander_note_read,
            commander_note_write,
            commander_note_delete,
            commander_proposals,
            commander_proposal_respond,
            commander_profile,
            commander_settings_get,
            commander_settings_save,
            commander_token_maxing_get,
            commander_token_maxing_save,
            commander_profile_save,
            commander_revision_restore,
            commander_memory,
            commander_memory_save,
            manager_ensure,
            commander_activity,
            commander_procedures,
            vault_list,
            boards_list,
            boards_get,
            boards_refresh,
            boards_action,
            boards_data,
            boards_set_scope,
            crate::board_frame::board_frame_put,
            crate::board_frame::board_frame_drop,
            crm_list_contacts,
            crm_get_contact,
            crm_save_contact,
            crm_archive_contact,
            crm_delete_contact,
            crm_add_activity,
            crm_update_activity,
            crm_delete_activity,
            vault_save,
            vault_delete,
            vault_operations,
            vault_handoffs,
            vault_handoff_resolve,
            commander_procedure_save,
            project_objective_set,
            project_manager_avatar_set,
            commander_settings_set,
            login,
            login_state,
            cancel_login,
            mcp_status,
            mcp_login,
            mcp_login_state,
            mcp_login_cancel,
            auth_status,
            auth_check,
            account_usage,
            recommended_agent,
            consume_reset,
            account_models,
            day_summary,
            vanity_stats,
            summarize_day,
            launch,
            queue_message,
            list_slash_commands,
            list_project_files,
            steer_message,
            stop_background_task,
            queue_action,
            stop,
            respond,
            set_permission_mode,
            stage_attachments,
            stage_pasted_files,
            preview_attachment,
            generated_file,
            markdown_file_read,
            markdown_file_write,
            crate::media_actions::save_media_to_downloads,
            crate::media_actions::copy_media_to_clipboard,
            crate::media_actions::project_folder_status,
            preview_file_url,
            capture_screenshot,
            rename_session,
            mark_read,
            merge_read,
            dismiss_callbacks,
            thread_action,
            private_sweep,
            remove_worktree,
            save_schedule,
            schedule_action,
            google_capability,
            whatsapp_control,
            google_config_get,
            google_config_set,
            google_connect_start,
            google_connect_status,
            google_accounts,
            crm_contact_history,
            crm_gmail_message,
            gmail_cards_capability,
            gmail_card_message,
            gmail_card_draft_get,
            gmail_card_draft_save,
            gmail_card_draft_send,
            google_disconnect,
            google_triggers,
            google_trigger_save,
            google_trigger_delete,
            email_followups_status,
            connectors_status,
            connectors_set_credential,
            connectors_connect,
            connectors_disconnect,
            connectors_cancel_pending,
            connectors_refresh,
            connectors_provider,
            connectors_set_provider,
            scout_list_archived,
            scout_mail_thread,
            scout_mail_attachment,
            scout_mail_send,
            scout_mail_draft,
            scout_mail_archive,
            scout_mail_mark_read,
            scout_auto_state,
            scout_auto_activate,
            scout_auto_pause,
            scout_auto_proposals,
            scout_auto_respond,
            scout_auto_issue_action,
            scout_auto_run_status,
            scout_auto_muted_senders,
            scout_auto_unmute_sender,
            scout_auto_delete_bucket,
            scout_auto_run_item,
            scout_sync_now,
            scout_feed_list,
            scout_feed_mark_read,
            scout_notify_pending,
            scout_notify_ack,
            scout_import_status,
            scout_import_run,
            scout_notes_list,
            scout_notes_get,
            scout_notes_passes,
            scout_notes_run_pass,
            scout_notes_restore,
            scout_notes_mark_read,
            scout_notes_set_thread,
            scout_auto_undo,
            scout_auto_run_triage,
            scout_history_signals,
            scout_inbox_read,
            scout_sources_read,
            scout_sources_write,
            scout_file_read,
            scout_file_write,
            scout_skill_list,
            scout_skill_read_text,
            scout_skill_write_text,
            scout_skill_upload,
            scout_skill_replace,
            scout_skill_delete,
            scout_skill_mkdir,
            scout_skill_create_from_shared,
            scout_skill_read_bytes,
            connectors_apple_mail_accounts,
            apple_mail_status,
            apple_mail_set_enabled,
            apple_mail_check_access,
            openrouter_status,
            openrouter_set_key,
            openrouter_check_model,
            openrouter_decision_models,
            stop_all,
            restart_host_now,
            host_session_restart_notice,
            host_session_restart_ack,
            restart_resume_done,
            startup_status,
            set_start_at_login,
            crate::updater::updater_state,
            crate::updater::check_for_updates,
            crate::updater::install_update,
            crate::updater::restart_app,
            crate::updater::open_release_page,
            #[cfg(target_os = "macos")]
            voice_status,
            #[cfg(target_os = "macos")]
            voice_connection,
            #[cfg(target_os = "macos")]
            call_debug_state,
            #[cfg(target_os = "macos")]
            call_debug_events,
            #[cfg(target_os = "macos")]
            recording_review,
            #[cfg(target_os = "macos")]
            call_debug_open_folder,
            #[cfg(target_os = "macos")]
            call_debug_delete_all,
            #[cfg(target_os = "macos")]
            voice_update_settings,
            #[cfg(target_os = "macos")]
            voice_dictionary_list,
            #[cfg(target_os = "macos")]
            voice_dictionary_add,
            #[cfg(target_os = "macos")]
            voice_dictionary_update,
            #[cfg(target_os = "macos")]
            voice_dictionary_remove,
            #[cfg(target_os = "macos")]
            voice_dictionary_preview,
            #[cfg(target_os = "macos")]
            voice_download_model,
            #[cfg(target_os = "macos")]
            voice_cancel_download,
            #[cfg(target_os = "macos")]
            voice_delete_model,
            #[cfg(target_os = "macos")]
            voice_start_recording,
            #[cfg(target_os = "macos")]
            voice_stop_recording,
            #[cfg(target_os = "macos")]
            voice_cancel_recording,
            #[cfg(target_os = "macos")]
            voice_recording_level,
            #[cfg(target_os = "macos")]
            voice_call_start,
            #[cfg(target_os = "macos")]
            voice_call_stop,
            #[cfg(target_os = "macos")]
            voice_call_set_listening,
            #[cfg(target_os = "macos")]
            voice_speak,
            #[cfg(target_os = "macos")]
            voice_stop_speaking,
            #[cfg(target_os = "macos")]
            voice_list_voices,
            #[cfg(target_os = "macos")]
            voice_local_status,
            #[cfg(target_os = "macos")]
            voice_local_set_enabled,
            #[cfg(target_os = "macos")]
            voice_local_setup,
            #[cfg(target_os = "macos")]
            voice_local_import_voice,
            #[cfg(target_os = "macos")]
            voice_local_select_voice,
            #[cfg(target_os = "macos")]
            voice_local_warm,
            #[cfg(target_os = "macos")]
            voice_local_speak,
            #[cfg(target_os = "macos")]
            voice_local_finish,
            #[cfg(target_os = "macos")]
            voice_local_stop,
            #[cfg(target_os = "macos")]
            voice_local_release,
            #[cfg(target_os = "macos")]
            voice_local_remote,
            #[cfg(target_os = "macos")]
            crate::show_and_tell::show_and_tell_start,
            #[cfg(target_os = "macos")]
            crate::show_and_tell::show_and_tell_stop,
            #[cfg(target_os = "macos")]
            crate::show_and_tell::show_and_tell_cancel,
            #[cfg(target_os = "macos")]
            crate::show_and_tell::show_and_tell_send,
            #[cfg(target_os = "macos")]
            crate::show_and_tell::show_and_tell_send_transcript,
            #[cfg(target_os = "macos")]
            crate::show_and_tell::show_and_tell_orphans,
            #[cfg(target_os = "macos")]
            crate::show_and_tell::show_and_tell_settings_get,
            #[cfg(target_os = "macos")]
            crate::show_and_tell::show_and_tell_settings_set
        ])
        .build(context)
        .expect("error building Freddai")
        .run(|app, event| {
            #[cfg(target_os = "macos")]
            if let tauri::RunEvent::Opened { urls } = &event {
                crate::deep_link::on_opened(app, urls);
            }
            // Closing the last window requests an implicit exit. Keep the app menu
            // alive, but allow explicit Quit and restart (which carry an exit code).
            #[cfg(target_os = "macos")]
            if let tauri::RunEvent::ExitRequested {
                code: None, api, ..
            } = &event
            {
                api.prevent_exit();
                return;
            }
            // Windows are destroyed one by one on quit; the saved thread-window list must keep them.
            if matches!(event, tauri::RunEvent::ExitRequested { .. }) {
                if let Some(t) = app.try_state::<crate::thread_restore::ThreadWindows>() {
                    t.begin_exit();
                }
            }
            if matches!(event, tauri::RunEvent::Exit) {
                if let Some(t) = app.try_state::<crate::terminal::Terminals>() {
                    t.close_all();
                }
            }
            #[cfg(target_os = "macos")]
            if matches!(event, tauri::RunEvent::Exit) {
                // Finalize a running show and tell (stop + SIGTERM, bounded wait) before the process goes away.
                crate::show_and_tell::shutdown(app);
                crate::voice::transcribe::unload_all();
                crate::voice::local_tts::shutdown_global();
            }
            #[cfg(not(target_os = "macos"))]
            let _ = event;
        });
}

#[cfg(all(test, target_os = "macos"))]
mod host_cache_tests {
    use super::*;

    struct Workspace(PathBuf);
    impl Drop for Workspace {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }
    struct Child(std::process::Child);
    impl Drop for Child {
        fn drop(&mut self) {
            let _ = self.0.kill();
            let _ = self.0.wait();
        }
    }

    #[test]
    fn storage_error_latch_stops_polls_from_spawning_until_retry_clears_it() {
        let root = Workspace(
            std::env::temp_dir().join(format!("freddai-latch-test-{}", std::process::id())),
        );
        fs::create_dir_all(&root.0).unwrap();
        // The binary does not exist: any spawn attempt would fail with a different (spawn) error.
        let host = Host::new(root.0.clone(), PathBuf::from("/nonexistent/freddai-host"));
        host.latch_storage_failure(crate::storage_upgrade::StartFailure::from_error(
            "storage.migration_failed: boom (path=/x)",
        ));
        for _ in 0..3 {
            let e =
                call_with_recovery(&host, "snapshot_since", json!({"revision":0,"hostId":null}))
                    .unwrap_err();
            assert!(
                e.starts_with(crate::storage_upgrade::PAUSED_MARKER)
                    && e.contains("storage.migration_failed"),
                "{e}"
            );
        }
        assert!(
            !root.0.join("host.lock").exists(),
            "no start attempt touched the workspace lock"
        );
        host.start_latch.lock().unwrap().clear();
        let e = call_with_recovery(&host, "snapshot_since", json!({"revision":0,"hostId":null}))
            .unwrap_err();
        assert!(
            !e.contains(crate::storage_upgrade::PAUSED_MARKER),
            "after retry a start is attempted again: {e}"
        );
    }

    #[test]
    fn incremental_poll_retries_idle_upgrade_and_preserves_busy_host() {
        use std::io::{BufRead, BufReader, Write};
        use std::os::unix::net::UnixListener;
        let root = Workspace(std::env::temp_dir().join(format!(
            "freddai-stream-upgrade-test-{}",
            std::process::id()
        )));
        fs::create_dir_all(&root.0).unwrap();
        let listener = UnixListener::bind(root.0.join("host.sock")).unwrap();
        listener.set_nonblocking(true).unwrap();
        let server = std::thread::spawn(move || {
            for expected in [
                "snapshot_since",
                "hello",
                "upgrade_idle",
                "snapshot_since",
                "snapshot_since",
            ] {
                let deadline = std::time::Instant::now() + Duration::from_secs(2);
                let (mut stream, _) = loop {
                    if let Ok(connection) = listener.accept() {
                        break connection;
                    }
                    assert!(
                        std::time::Instant::now() < deadline,
                        "missing request {expected}"
                    );
                    std::thread::sleep(Duration::from_millis(10));
                };
                stream.set_nonblocking(false).unwrap();
                stream
                    .set_read_timeout(Some(Duration::from_secs(2)))
                    .unwrap();
                let mut line = String::new();
                BufReader::new(&stream).read_line(&mut line).unwrap();
                let request: Value = serde_json::from_str(&line).unwrap();
                assert_eq!(request["method"], expected);
                let reply = match expected {
                    "hello" => json!({"result":{"version":"2", "build":"old-host"}}),
                    "upgrade_idle" => json!({"error":"Active work prevents upgrade"}),
                    _ => json!({"error":"Unknown host command: snapshot_since"}),
                };
                writeln!(stream, "{reply}").unwrap();
            }
        });
        let host = Host::new(root.0.clone(), PathBuf::from("new-host"));
        let error =
            call_with_recovery(&host, "snapshot_since", json!({"revision":0,"hostId":null}))
                .unwrap_err();
        assert!(error.contains("Unknown host command"));
        // Another immediate poll must not repeat the busy-host handshake.
        assert!(
            call_with_recovery(&host, "snapshot_since", json!({"revision":0,"hostId":null}))
                .is_err()
        );
        server.join().unwrap();
    }

    #[test]
    fn unsupported_thread_action_preserves_busy_host_and_explains_recovery() {
        use std::io::{BufRead, BufReader, Write};
        use std::os::unix::net::UnixListener;
        let root = Workspace(
            std::env::temp_dir().join(format!("freddai-action-test-{}", std::process::id())),
        );
        fs::create_dir_all(&root.0).unwrap();
        let listener = UnixListener::bind(root.0.join("host.sock")).unwrap();
        let server = std::thread::spawn(move || {
            for expected in ["thread_action", "hello", "upgrade_idle", "thread_action"] {
                let (mut stream, _) = listener.accept().unwrap();
                let mut line = String::new();
                BufReader::new(&stream).read_line(&mut line).unwrap();
                let request: Value = serde_json::from_str(&line).unwrap();
                assert_eq!(request["method"], expected);
                let reply = match expected {
                    "hello" => json!({"result":{"version":"2", "build":"old-host"}}),
                    "upgrade_idle" => json!({"error":"Active work prevents upgrade"}),
                    _ => json!({"error":"Unknown thread action"}),
                };
                writeln!(stream, "{reply}").unwrap();
            }
        });
        let error = call_with_recovery(
            &Host::new(root.0.clone(), PathBuf::from("new-host")),
            "thread_action",
            json!({"session":"fixture", "action":"purge", "project":null}),
        )
        .unwrap_err();
        server.join().unwrap();
        assert!(error.contains("Let active work finish"), "{error}");
        assert!(error.contains("quit and reopen Freddai"), "{error}");
        assert!(!error.contains("Unknown thread action"));
    }

    #[test]
    fn rpc_dismiss_failure_on_stale_host_explains_instead_of_unknown_action() {
        use std::io::{BufRead, BufReader, Write};
        use std::os::unix::net::UnixListener;
        let root = Workspace(
            std::env::temp_dir().join(format!("freddai-dismiss-rpc-test-{}", std::process::id())),
        );
        fs::create_dir_all(&root.0).unwrap();
        let listener = UnixListener::bind(root.0.join("host.sock")).unwrap();
        let server = std::thread::spawn(move || {
            for expected in ["thread_action", "hello", "upgrade_idle", "thread_action"] {
                let (mut stream, _) = listener.accept().unwrap();
                let mut line = String::new();
                BufReader::new(&stream).read_line(&mut line).unwrap();
                let request: Value = serde_json::from_str(&line).unwrap();
                assert_eq!(request["method"], expected);
                let reply = match expected {
                    "hello" => json!({"result":{"version":"2", "build":"old-host"}}),
                    "upgrade_idle" => json!({"error":"Active work prevents upgrade"}),
                    _ => json!({"error":"Unknown thread action"}),
                };
                writeln!(stream, "{reply}").unwrap();
            }
        });
        let error = host_call_for_rpc(
            &Host::new(root.0.clone(), PathBuf::from("new-host")),
            "thread_action",
            json!({"session":"fixture", "action":"dismiss_failure", "project":null}),
        )
        .unwrap_err();
        server.join().unwrap();
        assert!(error.contains("quit and reopen Freddai"), "{error}");
        assert!(!error.contains("Unknown thread action"), "{error}");
    }

    #[test]
    #[ignore = "requires the installed Developer ID signed macOS app"]
    fn legacy_host_upgrades_to_installed_streaming_host() {
        use std::io::{BufRead, BufReader, Write};
        use std::os::unix::net::UnixListener;
        let root = Workspace(
            std::env::temp_dir().join(format!("freddai-stream-installed-{}", std::process::id())),
        );
        fs::create_dir_all(&root.0).unwrap();
        // Large history, no connected accounts, credentials or provider processes.
        let history = "synthetic history ".repeat(20_000);
        let sessions: Vec<Value> = (0..45)
            .map(|n| {
                json!({
                    "id":format!("fixture-{n}"),"project":"offline","account":"offline",
                    "title":"Fixture","status":"done","updated":1,
                    "messages":[{"id":"m","role":"assistant","text":history}],
                    "pending":null,"error":null
                })
            })
            .collect();
        fs::write(
            root.0.join("workspace.json"),
            serde_json::to_vec(&json!({
                "sessions":sessions,"accounts":[],"projects":[],
                "preferences":freddai_core::runtime::Database::default().preferences
            }))
            .unwrap(),
        )
        .unwrap();
        let binary = cache_host_binary(
            std::path::Path::new("/Applications/Freddai.app/Contents/MacOS/freddai-native"),
            &root.0,
        )
        .unwrap();
        let listener = UnixListener::bind(root.0.join("host.sock")).unwrap();
        listener.set_nonblocking(true).unwrap();
        let socket_path = root.0.join("host.sock");
        let legacy = std::thread::spawn(move || {
            for expected in ["snapshot_since", "hello", "upgrade_idle"] {
                let deadline = std::time::Instant::now() + Duration::from_secs(3);
                let (mut stream, _) = loop {
                    if let Ok(connection) = listener.accept() {
                        break connection;
                    }
                    assert!(std::time::Instant::now() < deadline, "missing {expected}");
                    std::thread::sleep(Duration::from_millis(5));
                };
                stream.set_nonblocking(false).unwrap();
                stream
                    .set_read_timeout(Some(Duration::from_secs(2)))
                    .unwrap();
                let mut line = String::new();
                BufReader::new(&stream).read_line(&mut line).unwrap();
                assert_eq!(
                    serde_json::from_str::<Value>(&line).unwrap()["method"],
                    expected
                );
                let reply = match expected {
                    "snapshot_since" => json!({"error":"Unknown host command: snapshot_since"}),
                    "hello" => json!({"result":{"version":"2","build":"legacy-fixture"}}),
                    _ => json!({"result":null}),
                };
                writeln!(stream, "{reply}").unwrap();
            }
            drop(listener);
            fs::remove_file(socket_path).unwrap();
        });
        let host = Host::new(root.0.clone(), binary.clone());
        let first =
            call_with_recovery(&host, "snapshot_since", json!({"revision":0,"hostId":null}));
        legacy.join().unwrap();
        // Always shut down the isolated host, even when an assertion below fails.
        let verification = (|| {
            let first = first?;
            assert_eq!(first["build"].as_str(), binary.to_str());
            assert_eq!(first["sessions"].as_array().unwrap().len(), 45);
            assert!(first["accounts"].as_array().unwrap().is_empty());
            let full_bytes = serde_json::to_vec(&first).unwrap().len();
            let started = std::time::Instant::now();
            let same = call_with_recovery(
                &host,
                "snapshot_since",
                json!({
                    "revision":first["revision"],"hostId":first["hostId"]
                }),
            )?;
            let elapsed = started.elapsed();
            let unchanged_bytes = serde_json::to_vec(&same).unwrap().len();
            assert_eq!(same["unchanged"], true);
            assert!(unchanged_bytes < 1024);
            assert!(elapsed < Duration::from_millis(250));
            eprintln!("stream verification: full_bytes={full_bytes} unchanged_bytes={unchanged_bytes} unchanged_ms={:.2}", elapsed.as_secs_f64()*1000.0);
            Ok::<(), String>(())
        })();
        let shutdown = freddai_core::host::call(&root.0, "upgrade_idle", json!({}));
        verification.unwrap();
        shutdown.unwrap();
        std::thread::sleep(Duration::from_millis(250));
    }

    #[test]
    #[ignore = "requires the installed Developer ID signed macOS app"]
    fn cached_signed_host_starts() {
        let root = Workspace(std::env::temp_dir().join(format!(
            "freddai-cache-test-{}-{}", std::process::id(),
            std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_nanos()
        )));
        let exe = cache_host_binary(
            std::path::Path::new("/Applications/Freddai.app/Contents/MacOS/freddai-native"),
            &root.0,
        )
        .unwrap();
        assert_eq!(
            exe,
            cache_host_binary(
                std::path::Path::new("/Applications/Freddai.app/Contents/MacOS/freddai-native"),
                &root.0
            )
            .unwrap()
        );
        let signature = Command::new("/usr/bin/codesign")
            .args(["--verify", "--strict", "--verbose=2"])
            .arg(&exe)
            .output()
            .unwrap();
        assert!(
            signature.status.success(),
            "Cached host lost its signature: {}",
            String::from_utf8_lossy(&signature.stderr)
        );
        let mut child = Child(
            Command::new(&exe)
                .arg("--host")
                .arg(&root.0)
                .stdin(Stdio::null())
                .stdout(Stdio::null())
                .stderr(Stdio::inherit())
                .spawn()
                .unwrap(),
        );
        for _ in 0..100 {
            assert!(
                child.0.try_wait().unwrap().is_none(),
                "Cached host exited before responding"
            );
            if let Ok(reply) = freddai_core::host::call(&root.0, "hello", json!({})) {
                assert_eq!(reply["version"], freddai_core::host::VERSION);
                assert_eq!(reply["build"].as_str(), exe.to_str());
                return;
            }
            std::thread::sleep(Duration::from_millis(20));
        }
        panic!("Cached signed host never became ready");
    }
}

#[cfg(test)]
mod upgrade_retry_tests {
    use super::*;

    #[test]
    fn thread_window_routes_exact_id_and_preserves_native_chrome() {
        let mut base = tauri::utils::config::WindowConfig::default();
        base.visible = false;
        base.min_width = Some(640.);
        let id = "thread / ?&=# café";
        let config =
            crate::thread_windows::window_config(base, "thread-test".into(), id, "Focused task")
                .unwrap();
        assert_eq!(config.label, "thread-test");
        assert_eq!(config.title, "Focused task — Freddai");
        assert!(config.visible);
        assert_eq!(config.min_width, Some(640.));
        let tauri::WebviewUrl::App(path) = config.url else {
            panic!("Expected bundled app URL")
        };
        let url = tauri::Url::parse(&format!("http://localhost/{}", path.display())).unwrap();
        assert_eq!(url.path(), "/index.html");
        assert_eq!(
            url.query_pairs().collect::<Vec<_>>(),
            vec![("thread".into(), id.into())]
        );
        assert_eq!(url.fragment(), None);
    }

    #[test]
    fn retry_waits_for_idle_and_throttles() {
        let ok = UPGRADE_RETRY_INTERVAL;
        assert!(upgrade_attempt_due(None, 0));
        assert!(upgrade_attempt_due(Some(ok), 0));
        assert!(!upgrade_attempt_due(Some(ok - Duration::from_secs(1)), 0));
        assert!(!upgrade_attempt_due(None, 1));
        assert!(!upgrade_attempt_due(Some(ok * 2), 2));
    }

    #[test]
    fn counts_busy_sessions_only() {
        let reply = json!({"sessions":[{"status":"running"},{"status":"done"},{"status":"waiting"},{"status":"failed"}]});
        assert_eq!(running_sessions(&reply), 2);
        assert_eq!(running_sessions(&json!({"error":"x"})), 0);
    }

    #[cfg(unix)]
    #[test]
    fn forced_restart_on_legacy_host_fails_loudly() {
        use std::io::{BufRead, BufReader, Write};
        use std::os::unix::net::UnixListener;
        let root =
            std::env::temp_dir().join(format!("freddai-force-legacy-{}", std::process::id()));
        fs::create_dir_all(&root).unwrap();
        let listener = UnixListener::bind(root.join("host.sock")).unwrap();
        let server = std::thread::spawn(move || {
            // The first call records running threads; the legacy host rejects it too, which is tolerated.
            for method in ["snapshot_since", "upgrade_force"] {
                let (mut stream, _) = listener.accept().unwrap();
                let mut line = String::new();
                BufReader::new(&stream).read_line(&mut line).unwrap();
                assert_eq!(
                    serde_json::from_str::<Value>(&line).unwrap()["method"],
                    method
                );
                writeln!(
                    stream,
                    "{}",
                    json!({"error":format!("Unknown host command: {method}")})
                )
                .unwrap();
            }
        });
        let error =
            force_upgrade_host(&Host::new(root.clone(), PathBuf::from("new-host"))).unwrap_err();
        server.join().unwrap();
        let _ = fs::remove_dir_all(&root);
        assert!(error.contains("Quit Freddai"), "{error}");
    }

    #[test]
    fn resume_list_is_persisted_merged_and_expires() {
        let root = std::env::temp_dir().join(format!("freddai-resume-list-{}", std::process::id()));
        fs::create_dir_all(&root).unwrap();
        write_restart_resume(&root, &["a".into(), "b".into()]).unwrap();
        write_restart_resume(&root, &["b".into(), "c".into()]).unwrap();
        assert_eq!(read_restart_resume(&root), vec!["a", "b", "c"]);
        fs::write(
            root.join(RESTART_RESUME_FILE),
            json!({"at": 1, "threads": ["old"]}).to_string(),
        )
        .unwrap();
        assert!(read_restart_resume(&root).is_empty());
        let _ = fs::remove_dir_all(&root);
        assert_eq!(
            running_session_ids(
                &json!({"sessions":[{"id":"x","status":"running"},{"id":"y","status":"done"},{"id":"z","status":"waiting"}]})
            ),
            vec!["x", "z"]
        );
    }

    /// A host that cannot stop in time is terminated (with its CLI child) and the new host is attempted.
    #[cfg(unix)]
    #[test]
    fn force_failure_terminates_old_host_and_its_children() {
        use std::io::{BufRead, BufReader, Write};
        use std::os::unix::net::UnixListener;
        use std::os::unix::process::CommandExt;
        let root = std::env::temp_dir().join(format!("freddai-force-kill-{}", std::process::id()));
        fs::create_dir_all(&root).unwrap();
        fs::write(root.join("host.lock"), "").unwrap();
        // Stand-in host: holds host.lock open and has a child in its own process group.
        let mut old = Command::new("/bin/sh");
        old.arg("-c")
            .arg(
                "exec 9<host.lock; /bin/sh -c 'exec sleep 60' & echo $! > child.pid; exec sleep 60",
            )
            .current_dir(&root);
        unsafe {
            old.pre_exec(|| {
                libc::setsid();
                Ok(())
            });
        }
        let mut old = old.spawn().unwrap();
        for _ in 0..50 {
            if root.join("child.pid").exists() {
                break;
            }
            std::thread::sleep(Duration::from_millis(50));
        }
        std::thread::sleep(Duration::from_millis(200));
        let child: u32 = fs::read_to_string(root.join("child.pid"))
            .unwrap()
            .trim()
            .parse()
            .unwrap();
        let listener = UnixListener::bind(root.join("host.sock")).unwrap();
        let server = std::thread::spawn(move || {
            // First call is the snapshot (no sessions), second is upgrade_force which fails.
            for reply in [
                json!({"result":{"sessions":[{"id":"t1","status":"running"}]}}),
                json!({"error":"Running threads did not stop in time (1: t1); the host was not restarted."}),
            ] {
                let (mut stream, _) = listener.accept().unwrap();
                let mut line = String::new();
                BufReader::new(&stream).read_line(&mut line).unwrap();
                writeln!(stream, "{reply}").unwrap();
            }
        });
        let error = force_upgrade_host(&Host::new(
            root.clone(),
            PathBuf::from("/nonexistent/new-host"),
        ))
        .unwrap_err();
        server.join().unwrap();
        old.wait().unwrap();
        assert!(
            !crate::storage_upgrade::pid_alive(child) || {
                std::thread::sleep(Duration::from_millis(300));
                !crate::storage_upgrade::pid_alive(child)
            },
            "CLI child survived"
        );
        assert_eq!(
            read_restart_resume(&root),
            vec!["t1"],
            "resume list must survive a failed start: {error}"
        );
        let _ = fs::remove_dir_all(&root);
    }
}

#[cfg(test)]
mod preview_open_tests {
    use super::*;
    use std::time::Duration;
    fn root() -> std::path::PathBuf {
        let r = std::env::temp_dir().join(format!(
            "freddai-preview-open-{}",
            crate::companion_crypto::random()
        ));
        std::fs::create_dir_all(r.join("companion")).unwrap();
        r
    }
    fn free_port() -> u16 {
        std::net::TcpListener::bind("127.0.0.1:0")
            .unwrap()
            .local_addr()
            .unwrap()
            .port()
    }
    fn code(e: &str) -> &str {
        e.split(':').next().unwrap()
    }
    #[test]
    fn rejects_bad_urls_and_ports() {
        let r = root();
        assert_eq!(
            code(
                &preview_open_blocking(&r, "http://example.com:3000", false, Duration::ZERO, &[])
                    .unwrap_err()
            ),
            "preview_invalid_url"
        );
        assert_eq!(
            code(
                &preview_open_blocking(&r, "http://localhost:81", false, Duration::ZERO, &[])
                    .unwrap_err()
            ),
            "preview_not_granted"
        );
        assert_eq!(
            code(
                &preview_open_blocking(&r, "http://localhost:49744", false, Duration::ZERO, &[])
                    .unwrap_err()
            ),
            "preview_not_granted"
        );
        let dead = free_port();
        assert_eq!(
            code(
                &preview_open_blocking(
                    &r,
                    &format!("http://localhost:{dead}"),
                    false,
                    Duration::ZERO,
                    &[]
                )
                .unwrap_err()
            ),
            "preview_port_unreachable",
            "unshared, nothing listening"
        );
        let _ = std::fs::remove_dir_all(r);
    }
    #[test]
    fn listening_port_reports_listening_and_drops_fragment() {
        let l = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let port = l.local_addr().unwrap().port();
        let r = root();
        let v = preview_open_blocking(
            &r,
            &format!("http://127.0.0.1:{port}/a?b=1#frag"),
            false,
            Duration::ZERO,
            &[],
        )
        .unwrap();
        assert_eq!(
            (v["status"].as_str(), v["url"].as_str()),
            (
                Some("listening"),
                Some(format!("http://localhost:{port}/a?b=1").as_str())
            )
        );
        let _ = std::fs::remove_dir_all(r);
    }
    #[test]
    fn shared_command_is_started_then_listening() {
        let r = root();
        let port = free_port();
        // Raw-socket listener: `http.server` does a getfqdn() reverse-DNS lookup before listen(), which hangs on macOS CI.
        let cmd = format!("exec python3 -c 'import socket;s=socket.socket();s.setsockopt(socket.SOL_SOCKET,socket.SO_REUSEADDR,1);s.bind((\"127.0.0.1\",{port}));s.listen(8)\nwhile True: c,_=s.accept(); c.close()'");
        freddai_core::preview_grants::record_share(&r, port, Some(&cmd), Some(&r)).unwrap();
        let url = format!("http://localhost:{port}/");
        let mut status = String::new();
        let confirm =
            preview_open_blocking(&r, &url, false, Duration::from_secs(1), &[]).unwrap_err();
        assert_eq!(
            confirm,
            format!("preview_server_confirm: {cmd} @ {}", r.display())
        );
        assert!(
            !r.join("companion/preview-servers.json").exists(),
            "nothing may spawn without start"
        );
        for _ in 0..20 {
            match preview_open_blocking(&r, &url, true, Duration::from_secs(1), &[]) {
                Ok(v) => {
                    status = v["status"].as_str().unwrap().to_owned();
                    if status == "listening" {
                        break;
                    }
                }
                Err(e) if e.starts_with("preview_server_starting") => {}
                Err(e) => panic!("{e}"),
            }
        }
        let registry =
            std::fs::read_to_string(r.join("companion/preview-servers.json")).unwrap_or_default();
        let entries: Value = serde_json::from_str(&registry).unwrap_or(Value::Null);
        for pid in entries
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(|e| e["pid"].as_u64())
            .filter(|p| *p > 1)
        {
            // Not the `kill` binary: procps mis-parses `-<pgid>` and killed the harness's own group on Linux CI.
            #[cfg(unix)]
            unsafe {
                libc::kill(-(pid as libc::pid_t), libc::SIGKILL);
                libc::kill(pid as libc::pid_t, libc::SIGKILL);
            }
        }
        let _ = std::fs::remove_dir_all(&r);
        assert_eq!(status, "listening", "registry: {registry}");
    }
    #[test]
    fn project_dev_server_port_is_granted_without_a_share_and_starts() {
        use freddai_core::{project_server::Entry, runtime::DevServer};
        let r = root();
        let port = free_port();
        let cmd = format!("exec python3 -c 'import socket;s=socket.socket();s.setsockopt(socket.SOL_SOCKET,socket.SO_REUSEADDR,1);s.bind((\"127.0.0.1\",{port}));s.listen(8)\nwhile True: c,_=s.accept(); c.close()'");
        let projects = vec![Entry {
            id: "p".into(),
            path: r.to_string_lossy().into_owned(),
            dev_server: DevServer {
                command: cmd.clone(),
                cwd: None,
                port,
                path: None,
            },
        }];
        let url = format!("http://localhost:{port}/");
        assert!(
            freddai_core::preview_grants::share(&r, port).is_none()
                && !crate::preview_host::is_granted(port),
            "no share"
        );
        assert_eq!(
            code(&preview_open_blocking(&r, &url, false, Duration::ZERO, &[]).unwrap_err()),
            "preview_port_unreachable",
            "without the project it is not granted"
        );
        assert_eq!(
            preview_open_blocking(&r, &url, false, Duration::ZERO, &projects).unwrap_err(),
            format!("preview_server_confirm: {cmd} @ {}", r.display())
        );
        assert!(
            !r.join("companion/preview-servers.json").exists(),
            "nothing may spawn without start"
        );
        let mut status = String::new();
        for _ in 0..20 {
            match preview_open_blocking(&r, &url, true, Duration::from_secs(1), &projects) {
                Ok(v) => {
                    status = v["status"].as_str().unwrap().to_owned();
                    if status == "listening" {
                        break;
                    }
                }
                Err(e) if e.starts_with("preview_server_starting") => {}
                Err(e) => panic!("{e}"),
            }
        }
        let stopped = freddai_core::preview_grants::stop(&r, port);
        let registry =
            std::fs::read_to_string(r.join("companion/preview-servers.json")).unwrap_or_default();
        for pid in serde_json::from_str::<Value>(&registry)
            .ok()
            .as_ref()
            .and_then(Value::as_array)
            .into_iter()
            .flatten()
            .filter_map(|e| e["pid"].as_u64())
            .filter(|p| *p > 1)
        {
            #[cfg(unix)]
            unsafe {
                libc::kill(-(pid as libc::pid_t), libc::SIGKILL);
            }
        }
        let _ = std::fs::remove_dir_all(&r);
        assert_eq!(status, "listening");
        assert!(stopped.is_ok(), "{stopped:?}");
    }
}

#[cfg(test)]
mod host_lock_tests {
    use super::*;
    use fs2::FileExt;
    fn setup(name: &str) -> (PathBuf, Host) {
        let root =
            std::env::temp_dir().join(format!("freddai-host-lock-{name}-{}", std::process::id()));
        let _ = fs::remove_dir_all(&root);
        fs::create_dir_all(&root).unwrap();
        let host = Host::new(root.clone(), PathBuf::from("new-host"));
        (root, host)
    }
    fn hold_lock(root: &std::path::Path, hold: Duration) -> std::thread::JoinHandle<()> {
        let file = fs::OpenOptions::new()
            .create(true)
            .read(true)
            .write(true)
            .truncate(false)
            .open(root.join("host.lock"))
            .unwrap();
        file.lock_exclusive().unwrap();
        std::thread::spawn(move || {
            std::thread::sleep(hold);
            let _ = FileExt::unlock(&file);
        })
    }
    #[test]
    fn waits_for_workspace_lock_release_before_spawning() {
        let (root, host) = setup("release");
        let holder = hold_lock(&root, Duration::from_millis(400));
        let start = std::time::Instant::now();
        let result = wait_for_workspace_release(&host, Duration::from_secs(5)).unwrap();
        let elapsed = start.elapsed();
        holder.join().unwrap();
        assert_eq!(result, WorkspaceWait::FreeToSpawn);
        assert!(
            elapsed >= Duration::from_millis(300),
            "returned too early: {elapsed:?}"
        );
        assert!(
            elapsed < Duration::from_secs(3),
            "returned too late: {elapsed:?}"
        );
        let _ = fs::remove_dir_all(&root);
    }
    #[test]
    fn workspace_lock_wait_fails_loudly_at_deadline() {
        let (root, host) = setup("deadline");
        let holder = hold_lock(&root, Duration::from_secs(2));
        let error = wait_for_workspace_release(&host, Duration::from_millis(300)).unwrap_err();
        assert!(error.contains("still holds the workspace"), "{error}");
        holder.join().unwrap();
        let _ = fs::remove_dir_all(&root);
    }
}

/// Logs native drag-and-drop enter/drop/leave (not the noisy "over") to stderr -> native.log.
fn log_drag_drop(source: &str, label: &str, event: &tauri::DragDropEvent) {
    let (name, paths, position) = match event {
        tauri::DragDropEvent::Enter { paths, position } => {
            ("enter", paths.len(), Some([position.x, position.y]))
        }
        tauri::DragDropEvent::Drop { paths, position } => {
            ("drop", paths.len(), Some([position.x, position.y]))
        }
        tauri::DragDropEvent::Leave => ("leave", 0, None),
        _ => return,
    };
    eprintln!(
        "{}",
        json!({"event": format!("drag_drop.{source}.{name}"), "label": label, "paths": paths, "position": position})
    );
}

#[cfg(test)]
mod explain_rpc_error_tests {
    use super::*;

    #[test]
    fn explain_rpc_error_rewrites_unknown_host_command() {
        let msg = explain_rpc_error("recolor_account", "Unknown host command: recolor_account");
        assert!(msg.contains("still running the previous version"), "{msg}");
        assert!(
            msg.contains("\"recolor_account\" is not available yet"),
            "{msg}"
        );
        assert!(msg.contains("Restart now"), "{msg}");
        assert!(
            msg.ends_with("(host said: Unknown host command: recolor_account)"),
            "{msg}"
        );
    }

    #[test]
    fn explain_rpc_error_passes_other_errors_through() {
        assert_eq!(
            explain_rpc_error("recolor_account", "disk full"),
            "disk full"
        );
    }

    #[test]
    fn explain_rpc_error_leaves_snapshot_since_alone() {
        let raw = "Unknown host command: snapshot_since";
        assert_eq!(explain_rpc_error("snapshot_since", raw), raw);
    }

    #[test]
    fn truncate_chars_caps_long_errors() {
        assert_eq!(truncate_chars(&"é".repeat(250), 200).chars().count(), 201);
        assert_eq!(truncate_chars("short", 200), "short");
    }
}

#[cfg(test)]
mod view_cache_identity_tests {
    use super::local_view_cache_identity;

    #[test]
    fn local_identity_is_created_once_and_differs_per_root() {
        let base = std::env::temp_dir().join(format!("freddai-vci-{}", std::process::id()));
        let (a, b) = (base.join("a"), base.join("b"));
        let first = local_view_cache_identity(&a).unwrap();
        assert_eq!(first.len(), 32);
        assert_eq!(first, local_view_cache_identity(&a).unwrap());
        assert_ne!(first, local_view_cache_identity(&b).unwrap());
        std::fs::write(a.join("view-cache-identity"), "garbage").unwrap();
        let repaired = local_view_cache_identity(&a).unwrap();
        assert_eq!(repaired.len(), 32);
        assert_ne!(repaired, "garbage");
        let _ = std::fs::remove_dir_all(&base);
    }
}
#[cfg(all(test, target_os = "macos"))]
mod host_copy_tests {
    use super::*;

    #[test]
    fn host_copies_are_bounded_by_count_as_well_as_age() {
        let hours = |h: u64| Duration::from_secs(h * 3600);
        assert!(!host_copy_expired(hours(2), 0));
        assert!(!host_copy_expired(hours(71), 3));
        assert!(host_copy_expired(hours(72), 0));
        assert!(!host_copy_expired(Duration::from_secs(60), 18));
        assert!(host_copy_expired(hours(1), 4));
    }
}
