//! Per-preview supervisor. `preview_grants::spawn` launches one of these (detached, own session)
//! instead of the shell directly; it runs the shell command as its child in the same session/process
//! group, restarts it when it exits (backoff 1 s, 2 s, 4 s .. 30 s, reset after 60 s up), gives up after
//! 5 exits within 60 s (recording `failed` on the registry entry), bounds the log, shuts the server down
//! when unused for too long, and exits when its registry entry is removed or replaced.
//!
//! Binaries find it through `preview_grants::set_supervisor` (the app re-executes itself with
//! `--freddai-preview-supervise`, see `maybe_run_from_argv`) or `FREDDAI_PREVIEW_SUPERVISOR`.
//!
//! Test/ops overrides (read by the supervisor process): `FREDDAI_PREVIEW_IDLE_SECS` (default 72 h),
//! `FREDDAI_PREVIEW_TICK_MS` (periodic checks, default 30 s), `FREDDAI_PREVIEW_BACKOFF_MS` (first
//! restart delay, default 1000), `FREDDAI_PREVIEW_LOG_MAX` (log size limit in bytes, default 5 MB).
pub use crate::preview_grants::set_supervisor;

/// The argv[1] flag that turns a Freddai binary into a preview supervisor.
pub const SUPERVISE_FLAG: &str = "--freddai-preview-supervise";

/// If argv[1] is `--freddai-preview-supervise`, runs the supervisor and never returns. Call this at the
/// very top of `main`, before any GUI/single-instance initialisation.
pub fn maybe_run_from_argv() {
    let args: Vec<String> = std::env::args().collect();
    if args.get(1).map(String::as_str) == Some(SUPERVISE_FLAG) {
        main_from_args(args[2..].to_vec());
    }
}

/// Runs the supervisor for `[root, port, cwd, command]` and exits the process.
pub fn main_from_args(args: Vec<String>) -> ! {
    #[cfg(unix)]
    {
        let code = match args.as_slice() {
            [root, port, cwd, command] => match port.parse::<u16>() {
                Ok(port) => imp::run(
                    std::path::Path::new(root),
                    port,
                    std::path::Path::new(cwd),
                    command,
                ),
                Err(_) => {
                    eprintln!("ev=preview.supervisor_bad_args reason=port args={args:?}");
                    2
                }
            },
            _ => {
                eprintln!("ev=preview.supervisor_bad_args expected=<root> <port> <cwd> <command> args={args:?}");
                2
            }
        };
        std::process::exit(code)
    }
    #[cfg(not(unix))]
    {
        let _ = args;
        eprintln!("preview supervisor is only supported on unix");
        std::process::exit(1)
    }
}

#[cfg(unix)]
mod imp {
    use crate::preview_grants as pg;
    use serde_json::{json, Value};
    use std::{
        collections::VecDeque,
        fs,
        io::Write,
        os::unix::{fs::OpenOptionsExt, process::ExitStatusExt},
        path::Path,
        process::{Child, Command, Stdio},
        sync::atomic::{AtomicBool, Ordering},
        time::{Duration, Instant},
    };

    static STOP: AtomicBool = AtomicBool::new(false);

    extern "C" fn on_signal(_: libc::c_int) {
        STOP.store(true, Ordering::SeqCst);
    }

    fn env_u64(name: &str, default: u64) -> u64 {
        std::env::var(name)
            .ok()
            .and_then(|v| v.parse().ok())
            .unwrap_or(default)
    }

    struct Cfg {
        idle_secs: u64,
        tick: Duration,
        backoff_base: Duration,
        log_max: u64,
    }
    impl Cfg {
        fn from_env() -> Cfg {
            Cfg {
                idle_secs: env_u64("FREDDAI_PREVIEW_IDLE_SECS", 72 * 3600),
                tick: Duration::from_millis(env_u64("FREDDAI_PREVIEW_TICK_MS", 30_000).max(10)),
                backoff_base: Duration::from_millis(
                    env_u64("FREDDAI_PREVIEW_BACKOFF_MS", 1000).max(1),
                ),
                log_max: env_u64("FREDDAI_PREVIEW_LOG_MAX", 5 * 1024 * 1024),
            }
        }
    }

    struct Ctx<'a> {
        root: &'a Path,
        port: u16,
        me: u32,
        cfg: Cfg,
        last_tick: Instant,
        last_entry_check: Instant,
    }

    impl Ctx<'_> {
        /// Appends a marker line to the preview log.
        fn mark(&self, msg: &str) {
            let mut options = fs::OpenOptions::new();
            options.create(true).append(true).mode(0o600);
            if let Ok(mut f) = options.open(pg::log_path(self.root, self.port)) {
                let _ = writeln!(f, "[freddai-preview] {msg}");
            }
        }
        fn event(&self, name: &str, mut fields: Value) {
            fields["port"] = json!(self.port);
            fields["pid"] = json!(self.me);
            pg::event(self.root, name, fields);
        }
        /// Edits our registry entry under the lock; false when it is gone or names another pid.
        fn update(&self, f: impl FnOnce(&mut Value)) -> bool {
            let result = pg::with_lock(self.root, "preview-servers.lock", || {
                let mut entries = pg::read_servers(self.root);
                let Some(e) = entries.iter_mut().find(|v| {
                    pg::entry_port(v) == Some(self.port) && pg::entry_pid(v) == Some(self.me)
                }) else {
                    return Ok(false);
                };
                f(e);
                pg::write_servers(self.root, &entries)?;
                Ok(true)
            });
            result.unwrap_or_else(|e| {
                eprintln!(
                    "ev=preview.registry_write_failed port={} error={e:?}",
                    self.port
                );
                true
            })
        }
        /// Our registry entry (read under the lock so a spawn in progress is visible).
        fn entry(&self) -> Option<Value> {
            pg::with_lock(self.root, "preview-servers.lock", || {
                Ok(pg::read_servers(self.root)
                    .into_iter()
                    .find(|v| pg::entry_port(v) == Some(self.port)))
            })
            .ok()
            .flatten()
        }
        fn remove_entry(&self) {
            let _ = pg::with_lock(self.root, "preview-servers.lock", || {
                let mut entries = pg::read_servers(self.root);
                let before = entries.len();
                entries.retain(|v| {
                    !(pg::entry_port(v) == Some(self.port) && pg::entry_pid(v) == Some(self.me))
                });
                if entries.len() != before {
                    pg::write_servers(self.root, &entries)?;
                }
                Ok(())
            });
        }

        /// Periodic checks, run at most every `tick`. Some(who) = shut down because of `who`.
        fn periodic(&mut self) -> Option<&'static str> {
            if self.last_entry_check.elapsed() < self.cfg.tick.min(Duration::from_secs(2)) {
                return None;
            }
            self.last_entry_check = Instant::now();
            let full = self.last_tick.elapsed() >= self.cfg.tick;
            // Entry removed or naming another pid: we were stopped or replaced.
            let Some(entry) = self.entry() else {
                return Some("entry_gone");
            };
            if pg::entry_pid(&entry) != Some(self.me) {
                return Some("replaced");
            }
            if !full {
                return None;
            }
            self.last_tick = Instant::now();
            let last_used = entry["last_used"]
                .as_u64()
                .or_else(|| entry["started"].as_u64())
                .unwrap_or(0);
            if pg::now().saturating_sub(last_used) > self.cfg.idle_secs {
                return Some("idle");
            }
            self.bound_log();
            None
        }

        fn bound_log(&self) {
            let path = pg::log_path(self.root, self.port);
            let size = fs::metadata(&path).map(|m| m.len()).unwrap_or(0);
            if size > self.cfg.log_max {
                // Children hold the file open in append mode, so they continue at the new end.
                if fs::OpenOptions::new()
                    .write(true)
                    .open(&path)
                    .and_then(|f| f.set_len(0))
                    .is_ok()
                {
                    self.mark(&format!(
                        "log truncated (was {size} bytes, limit {})",
                        self.cfg.log_max
                    ));
                }
            }
        }
    }

    fn spawn_child(ctx: &Ctx, command: &str, cwd: &Path) -> Result<Child, String> {
        let log = pg::log_path(ctx.root, ctx.port);
        let mut options = fs::OpenOptions::new();
        options.create(true).append(true).mode(0o600);
        let out = options
            .open(&log)
            .map_err(|e| format!("cannot open log {}: {e}", log.display()))?;
        let err = out.try_clone().map_err(|e| e.to_string())?;
        let (shell, script) = pg::shell_invocation(command);
        let mut cmd = Command::new(shell);
        cmd.arg("-lc")
            .arg(script)
            .current_dir(cwd)
            .stdin(Stdio::null())
            .stdout(out)
            .stderr(err);
        pg::apply_child_env(&mut cmd, ctx.port);
        // Same session and process group as the supervisor: a group SIGTERM/SIGKILL reaches everything.
        cmd.spawn().map_err(|e| format!("spawn failed: {e}"))
    }

    /// SIGTERMs the child (and group), waits up to 3 s, then SIGKILLs it.
    fn stop_child(child: &mut Child) {
        let pid = child.id() as libc::pid_t;
        unsafe {
            libc::kill(pid, libc::SIGTERM);
        }
        let deadline = Instant::now() + Duration::from_secs(3);
        while Instant::now() < deadline {
            if matches!(child.try_wait(), Ok(Some(_))) {
                return;
            }
            std::thread::sleep(Duration::from_millis(50));
        }
        unsafe {
            libc::kill(pid, libc::SIGKILL);
        }
        let _ = child.wait();
    }

    /// Last act: kill whatever is left in our group (including ourselves).
    fn finish(me: u32, code: i32) -> i32 {
        unsafe {
            libc::kill(-(me as libc::pid_t), libc::SIGKILL);
        }
        code
    }

    fn exit_json(status: &std::process::ExitStatus, uptime: Duration) -> Value {
        json!({
            "status": status.code(),
            "signal": status.signal(),
            "ts": pg::now(),
            "uptime_s": uptime.as_secs(),
        })
    }

    pub fn run(root: &Path, port: u16, cwd: &Path, command: &str) -> i32 {
        let me = std::process::id();
        unsafe {
            for sig in [libc::SIGTERM, libc::SIGINT, libc::SIGHUP] {
                libc::signal(
                    sig,
                    on_signal as extern "C" fn(libc::c_int) as libc::sighandler_t,
                );
            }
        }
        let mut ctx = Ctx {
            root,
            port,
            me,
            cfg: Cfg::from_env(),
            last_tick: Instant::now(),
            last_entry_check: Instant::now(),
        };
        ctx.mark(&format!("supervisor start pid={me} port={port}"));
        let cap = ctx.cfg.backoff_base * 30;
        let mut backoff = ctx.cfg.backoff_base;
        let mut recent: VecDeque<Instant> = VecDeque::new();
        let mut restarts: u64 = 0;
        let mut first = true;
        loop {
            if STOP.load(Ordering::SeqCst) {
                ctx.mark("stopping (signal)");
                return finish(me, 0);
            }
            let started = Instant::now();
            let mut child = match spawn_child(&ctx, command, cwd) {
                Ok(c) => c,
                Err(e) => {
                    ctx.mark(&format!("start failed: {e}"));
                    ctx.update(|en| {
                        en["last_exit"] = json!({"status": null, "signal": null, "error": e, "ts": pg::now(), "uptime_s": 0});
                    });
                    // Counts as an exit below, via a synthetic status-less path.
                    recent.push_back(Instant::now());
                    if give_up_check(&mut recent, &ctx, &format!("could not start: {e}")) {
                        return finish(me, 1);
                    }
                    if !sleep_backoff(&mut ctx, &mut backoff, cap) {
                        return finish(me, 0);
                    }
                    continue;
                }
            };
            let child_pid = child.id();
            ctx.mark(&format!("start pid={child_pid} command={command}"));
            if first {
                first = false;
            } else {
                ctx.event(
                    "restart",
                    json!({"child_pid": child_pid, "restarts": restarts, "command": command}),
                );
            }
            ctx.update(|en| en["child_pid"] = json!(child_pid));
            // Wait for the child, handling signals and periodic checks.
            let status = loop {
                match child.try_wait() {
                    Ok(Some(status)) => break status,
                    Ok(None) => {}
                    Err(e) => {
                        ctx.mark(&format!("wait failed: {e}"));
                        return finish(me, 1);
                    }
                }
                if STOP.load(Ordering::SeqCst) {
                    ctx.mark("stopping (signal)");
                    stop_child(&mut child);
                    return finish(me, 0);
                }
                if let Some(who) = ctx.periodic() {
                    stop_child(&mut child);
                    return shutdown(&ctx, who);
                }
                std::thread::sleep(Duration::from_millis(50));
            };
            let uptime = started.elapsed();
            let exit = exit_json(&status, uptime);
            let desc = pg::describe_exit(&exit);
            ctx.mark(&format!(
                "exit {desc} after {}s (pid={child_pid})",
                uptime.as_secs()
            ));
            ctx.event(
                "child_exit",
                json!({"child_pid": child_pid, "status": status.code(), "signal": status.signal(), "uptime_s": uptime.as_secs(), "command": command}),
            );
            if STOP.load(Ordering::SeqCst) {
                return finish(me, 0);
            }
            if uptime >= Duration::from_secs(60) {
                backoff = ctx.cfg.backoff_base;
                recent.clear();
            }
            recent.push_back(Instant::now());
            ctx.update(|en| en["last_exit"] = exit.clone());
            if give_up_check(&mut recent, &ctx, &format!("last {desc}")) {
                return finish(me, 1);
            }
            restarts += 1;
            ctx.update(|en| en["restarts"] = json!(restarts));
            ctx.mark(&format!("restart in {:.1}s", backoff.as_secs_f32()));
            if !sleep_backoff(&mut ctx, &mut backoff, cap) {
                return finish(me, 0);
            }
        }
    }

    /// True (after recording `failed`) when 5 exits happened within 60 s.
    fn give_up_check(recent: &mut VecDeque<Instant>, ctx: &Ctx, last: &str) -> bool {
        while recent
            .front()
            .is_some_and(|t| t.elapsed() > Duration::from_secs(60))
        {
            recent.pop_front();
        }
        if recent.len() < 5 {
            return false;
        }
        let detail = format!(
            "the server exited {} times within 60 s and was not restarted again ({last})",
            recent.len()
        );
        ctx.mark(&format!("giving up: {detail}"));
        ctx.update(|en| en["failed"] = json!({"detail": detail, "ts": pg::now()}));
        ctx.event("give_up", json!({"detail": detail}));
        true
    }

    /// Sleeps the backoff (doubling it for next time) in small steps. False = shut down meanwhile.
    fn sleep_backoff(ctx: &mut Ctx, backoff: &mut Duration, cap: Duration) -> bool {
        let wait = *backoff;
        *backoff = (*backoff * 2).min(cap);
        let until = Instant::now() + wait;
        while Instant::now() < until {
            if STOP.load(Ordering::SeqCst) {
                ctx.mark("stopping (signal)");
                return false;
            }
            if let Some(who) = ctx.periodic() {
                shutdown(ctx, who);
                return false;
            }
            std::thread::sleep(Duration::from_millis(50));
        }
        true
    }

    /// Idle / entry-gone / replaced shutdown. The child has been stopped already.
    fn shutdown(ctx: &Ctx, who: &'static str) -> i32 {
        ctx.mark(&format!("shutting down ({who})"));
        // "idle" is ours to record; for entry_gone/replaced whoever removed the entry logged the stop.
        if who == "idle" {
            ctx.event("stop", json!({"who": "idle"}));
            ctx.remove_entry();
        }
        finish(ctx.me, 0)
    }
}
