//! Integration tests for the preview supervisor (real processes, ephemeral ports, temp roots).
#![cfg(unix)]
use freddai_core::preview_grants::{
    allocate_port, ensure_running, port_owner, record, record_share, server_info, start_command,
    status, stop, PortOwner, ServerState, ServerStatus, StopOutcome,
};
use serde_json::Value;
use std::{
    fs,
    io::{Read, Write},
    net::{TcpListener, TcpStream},
    os::unix::process::CommandExt,
    path::PathBuf,
    process::Command,
    sync::Mutex,
    time::{Duration, Instant},
};

const SUPERVISOR: &str = env!("CARGO_BIN_EXE_freddai-preview-supervisor");
const LAUNCHER: &str = env!("CARGO_BIN_EXE_freddai-preview-testlauncher");

// The supervisor reads tuning env vars, so tests that set them must not overlap with others.
static SERIAL: Mutex<()> = Mutex::new(());

struct Fx {
    root: PathBuf,
    cwd: PathBuf,
    env: Vec<&'static str>,
    pids: Vec<u32>,
    _guard: std::sync::MutexGuard<'static, ()>,
}

impl Fx {
    fn new() -> Fx {
        let guard = SERIAL.lock().unwrap_or_else(|e| e.into_inner());
        let id = uuid_like();
        let root = std::env::temp_dir().join(format!("freddai-psup-{id}"));
        let cwd = std::env::temp_dir().join(format!("freddai-psupcwd-{id}"));
        fs::create_dir_all(&cwd).unwrap();
        fs::create_dir_all(&root).unwrap();
        let mut fx = Fx {
            root,
            cwd: cwd.clone(),
            env: vec![],
            pids: vec![],
            _guard: guard,
        };
        fx.set("FREDDAI_PREVIEW_SUPERVISOR", SUPERVISOR);
        // An empty HOME keeps the login shell fast (no ~/.zshrc, no nvm).
        fx.set("HOME", cwd.to_str().unwrap());
        fx
    }
    fn set(&mut self, k: &'static str, v: &str) {
        std::env::set_var(k, v);
        self.env.push(k);
    }
    fn registry(&self) -> Vec<Value> {
        fs::read_to_string(self.root.join("companion/preview-servers.json"))
            .ok()
            .and_then(|t| serde_json::from_str::<Vec<Value>>(&t).ok())
            .unwrap_or_default()
    }
    fn entry(&self, port: u16) -> Option<Value> {
        self.registry()
            .into_iter()
            .find(|e| e["port"].as_u64() == Some(port as u64))
    }
    fn pid(&mut self, port: u16) -> u32 {
        let pid = self.entry(port).expect("registry entry")["pid"]
            .as_u64()
            .unwrap() as u32;
        self.pids.push(pid);
        pid
    }
    fn events(&self) -> Vec<Value> {
        fs::read_to_string(self.root.join("companion/preview-events.log"))
            .unwrap_or_default()
            .lines()
            .filter_map(|l| serde_json::from_str(l).ok())
            .collect()
    }
    fn has_event(&self, name: &str, port: u16) -> bool {
        self.events()
            .iter()
            .any(|e| e["event"] == name && e["port"].as_u64() == Some(port as u64))
    }
    fn start(&mut self, port: u16, command: &str) -> ServerState {
        let state = start_command(
            &self.root,
            port,
            command,
            &self.cwd,
            Duration::from_secs(20),
        );
        if let Some(e) = self.entry(port) {
            self.pids.push(e["pid"].as_u64().unwrap() as u32);
        }
        state
    }
}

impl Drop for Fx {
    fn drop(&mut self) {
        let mut pids = self.pids.clone();
        pids.extend(
            self.registry()
                .iter()
                .filter_map(|e| e["pid"].as_u64().map(|p| p as u32)),
        );
        for pid in pids {
            unsafe {
                libc::kill(-(pid as libc::pid_t), libc::SIGKILL);
                libc::kill(pid as libc::pid_t, libc::SIGKILL);
            }
        }
        for k in &self.env {
            std::env::remove_var(k);
        }
        let _ = fs::remove_dir_all(&self.root);
        let _ = fs::remove_dir_all(&self.cwd);
    }
}

fn uuid_like() -> String {
    format!(
        "{}-{}",
        std::process::id(),
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos()
    )
}

fn free_port() -> u16 {
    TcpListener::bind("127.0.0.1:0")
        .unwrap()
        .local_addr()
        .unwrap()
        .port()
}

/// A tiny raw-socket HTTP server answering 200 (python's http.server can hang in getfqdn on macOS).
fn http_cmd(port: u16) -> String {
    let py = [
        "import socket",
        "s=socket.socket()",
        "s.setsockopt(socket.SOL_SOCKET,socket.SO_REUSEADDR,1)",
        &format!("s.bind((\"127.0.0.1\",{port}))"),
        "s.listen(8)",
        "while True:",
        " c,_=s.accept()",
        " c.recv(1024)",
        " c.sendall(b\"HTTP/1.0 200 OK\\r\\nContent-Length: 2\\r\\n\\r\\nok\")",
        " c.close()",
    ]
    .join("\n");
    format!("exec python3 -c '{py}'")
}

fn http_ok(port: u16) -> bool {
    let addr = std::net::SocketAddr::from(([127, 0, 0, 1], port));
    let Ok(mut s) = TcpStream::connect_timeout(&addr, Duration::from_millis(500)) else {
        return false;
    };
    let _ = s.set_read_timeout(Some(Duration::from_secs(2)));
    if s.write_all(b"GET / HTTP/1.0\r\n\r\n").is_err() {
        return false;
    }
    let mut body = String::new();
    let _ = s.read_to_string(&mut body);
    body.starts_with("HTTP/1.0 200")
}

fn wait_until(secs: u64, mut f: impl FnMut() -> bool) -> bool {
    let deadline = Instant::now() + Duration::from_secs(secs);
    while Instant::now() < deadline {
        if f() {
            return true;
        }
        std::thread::sleep(Duration::from_millis(100));
    }
    f()
}

fn group_alive(pid: u32) -> bool {
    unsafe { libc::kill(-(pid as libc::pid_t), 0) == 0 }
}

fn closed(port: u16) -> bool {
    !freddai_core::preview_grants::is_listening(port)
}

// a. The server outlives the process (and process group) that launched it.
#[test]
fn launcher_exit_independence() {
    let mut fx = Fx::new();
    let port = free_port();
    let mut launcher = Command::new(LAUNCHER)
        .arg(&fx.root)
        .arg(port.to_string())
        .arg(&fx.cwd)
        .arg(http_cmd(port))
        .process_group(0)
        .spawn()
        .unwrap();
    let launcher_pgid = launcher.id() as libc::pid_t;
    let exit = launcher.wait().unwrap();
    assert!(exit.success(), "launcher failed: {exit:?}");
    let sup = fx.pid(port);
    // Kill everything left in the launcher's own group.
    unsafe {
        libc::kill(-launcher_pgid, libc::SIGKILL);
    }
    std::thread::sleep(Duration::from_millis(500));
    let (sid, pgid) = unsafe {
        (
            libc::getsid(sup as libc::pid_t),
            libc::getpgid(sup as libc::pid_t),
        )
    };
    assert_eq!(sid as u32, sup, "supervisor must be its own session leader");
    assert_eq!(pgid as u32, sup);
    assert_ne!(pgid, launcher_pgid, "supervisor left the launcher's group");
    assert!(
        http_ok(port),
        "server must keep serving after its launcher died"
    );
    assert_eq!(
        status(&fx.root, port),
        ServerStatus::Running {
            managed: true,
            pid: Some(sup)
        }
    );
    assert_eq!(port_owner(&fx.root, port), PortOwner::Managed { pid: sup });
    assert!(fx.entry(port).unwrap()["supervised"] == true);
    let _ = stop(&fx.root, port);
}

// b. A crashed server child is restarted.
#[test]
fn crash_recovery() {
    let mut fx = Fx::new();
    fx.set("FREDDAI_PREVIEW_BACKOFF_MS", "200");
    let port = free_port();
    assert_eq!(fx.start(port, &http_cmd(port)), ServerState::Listening);
    assert!(wait_until(5, || fx
        .entry(port)
        .is_some_and(|e| e["child_pid"].is_u64())));
    let child = fx.entry(port).unwrap()["child_pid"].as_u64().unwrap() as libc::pid_t;
    assert_ne!(child as u32, fx.pid(port), "child is not the supervisor");
    unsafe {
        libc::kill(child, libc::SIGKILL);
    }
    assert!(
        wait_until(15, || fx
            .entry(port)
            .is_some_and(|e| e["restarts"].as_u64().unwrap_or(0) >= 1)
            && http_ok(port)),
        "server must serve again; entry={:?} log={}",
        fx.entry(port),
        fs::read_to_string(fx.root.join(format!("companion/preview-{port}.log")))
            .unwrap_or_default()
    );
    assert!(fx.has_event("child_exit", port));
    assert!(wait_until(5, || fx.has_event("restart", port)));
    let info = server_info(&fx.root, port).unwrap();
    assert_eq!(info["supervised"], true);
    assert!(info["restarts"].as_u64().unwrap() >= 1);
    assert_eq!(info["last_exit"]["signal"], 9);
    let _ = stop(&fx.root, port);
}

// c. A crash loop gives up, reports Failed, leaves no processes, and a later start works.
#[test]
fn crash_loop_gives_up_and_can_restart() {
    let mut fx = Fx::new();
    fx.set("FREDDAI_PREVIEW_BACKOFF_MS", "20");
    let port = free_port();
    match fx.start(port, "echo crash-marker; exit 3") {
        ServerState::Failed { detail, .. } => {
            assert!(detail.contains("exit status 3"), "{detail}")
        }
        other => panic!("{other:?}"),
    }
    let sup = fx.pid(port);
    assert!(
        wait_until(30, || fx
            .entry(port)
            .is_some_and(|e| e["failed"].is_object())
            && !group_alive(sup)),
        "supervisor must give up and exit; entry={:?}",
        fx.entry(port)
    );
    match status(&fx.root, port) {
        ServerStatus::Failed { detail, .. } => {
            assert!(detail.contains("exit status 3"), "{detail}");
            assert!(detail.contains("crash-marker"), "log tail: {detail}");
        }
        other => panic!("{other:?}"),
    }
    assert!(fx.has_event("give_up", port));
    assert!(!group_alive(sup), "no orphan processes left in the group");
    // A fresh start clears the failed mark.
    assert_eq!(fx.start(port, &http_cmd(port)), ServerState::Listening);
    let new = fx.pid(port);
    assert_ne!(new, sup);
    assert!(fx.entry(port).unwrap()["failed"].is_null());
    assert!(http_ok(port));
    let _ = stop(&fx.root, port);
}

// d. A foreign listener is never taken over or killed.
#[test]
fn port_conflict_with_foreign_listener() {
    let mut fx = Fx::new();
    let foreign = TcpListener::bind("127.0.0.1:0").unwrap();
    let port = foreign.local_addr().unwrap().port();
    match fx.start(port, &http_cmd(port)) {
        ServerState::Failed { detail, .. } => {
            assert!(detail.starts_with("preview_port_in_use: port "), "{detail}");
            assert!(
                detail.contains(&format!("pid {}", std::process::id())),
                "{detail}"
            );
            assert!(detail.contains("which Freddai did not start"), "{detail}");
        }
        other => panic!("{other:?}"),
    }
    assert!(fx.entry(port).is_none(), "nothing was spawned");
    assert!(fx.has_event("conflict", port));
    assert!(
        TcpStream::connect(("127.0.0.1", port)).is_ok(),
        "foreign listener still alive"
    );
    assert!(matches!(
        port_owner(&fx.root, port),
        PortOwner::Foreign { pid: Some(p), .. } if p == std::process::id()
    ));
    // Grant-only flow: a share without a command over the agent's own listener stays Listening.
    record(&fx.root, port).unwrap();
    assert_eq!(
        ensure_running(&fx.root, port, Duration::from_secs(1)),
        ServerState::Listening
    );
    drop(foreign);
}

// e. Several previews run side by side and stop independently.
#[test]
fn concurrent_previews() {
    let fx = Fx::new();
    let ports: Vec<u16> = {
        let l: Vec<TcpListener> = (0..3)
            .map(|_| TcpListener::bind("127.0.0.1:0").unwrap())
            .collect();
        l.iter().map(|l| l.local_addr().unwrap().port()).collect()
    };
    let states: Vec<ServerState> = std::thread::scope(|s| {
        let handles: Vec<_> = ports
            .iter()
            .map(|&p| {
                let (root, cwd) = (fx.root.clone(), fx.cwd.clone());
                s.spawn(move || {
                    start_command(&root, p, &http_cmd(p), &cwd, Duration::from_secs(25))
                })
            })
            .collect();
        handles.into_iter().map(|h| h.join().unwrap()).collect()
    });
    assert!(
        states.iter().all(|s| *s == ServerState::Listening),
        "{states:?}"
    );
    assert!(ports.iter().all(|p| http_ok(*p)));
    let pid0 = fx.entry(ports[0]).unwrap()["pid"].as_u64().unwrap() as u32;
    assert_eq!(
        stop(&fx.root, ports[0]),
        Ok(StopOutcome::Stopped { pid: pid0 })
    );
    assert!(closed(ports[0]), "stop frees the port");
    assert!(http_ok(ports[1]) && http_ok(ports[2]));
    for p in &ports[1..] {
        assert!(matches!(
            stop(&fx.root, *p),
            Ok(StopOutcome::Stopped { .. })
        ));
        assert!(closed(*p));
    }
}

// f. The limit refuses and never evicts.
#[test]
fn limit_refuses_without_evicting() {
    let mut fx = Fx::new();
    fx.set("FREDDAI_PREVIEW_MAX", "2");
    let ports: Vec<u16> = {
        let l: Vec<TcpListener> = (0..3)
            .map(|_| TcpListener::bind("127.0.0.1:0").unwrap())
            .collect();
        l.iter().map(|l| l.local_addr().unwrap().port()).collect()
    };
    assert_eq!(
        fx.start(ports[0], &http_cmd(ports[0])),
        ServerState::Listening
    );
    assert_eq!(
        fx.start(ports[1], &http_cmd(ports[1])),
        ServerState::Listening
    );
    match fx.start(ports[2], &http_cmd(ports[2])) {
        ServerState::Failed { detail, .. } => {
            assert!(
                detail.starts_with("preview_limit: 2 previews are already running (ports "),
                "{detail}"
            );
            assert!(
                detail.contains(&ports[0].to_string()) && detail.contains(&ports[1].to_string())
            );
        }
        other => panic!("{other:?}"),
    }
    assert!(fx.entry(ports[2]).is_none());
    assert!(http_ok(ports[0]) && http_ok(ports[1]), "nothing evicted");
    assert!(fx.has_event("limit", ports[2]));
    for p in &ports[..2] {
        let _ = stop(&fx.root, *p);
    }
}

// g. Explicit stop kills supervisor and child and nothing restarts it.
#[test]
fn explicit_stop_is_final() {
    let mut fx = Fx::new();
    let port = free_port();
    assert_eq!(fx.start(port, &http_cmd(port)), ServerState::Listening);
    let sup = fx.pid(port);
    assert_eq!(stop(&fx.root, port), Ok(StopOutcome::Stopped { pid: sup }));
    assert!(!group_alive(sup) && closed(port));
    std::thread::sleep(Duration::from_secs(3));
    assert!(closed(port), "must not be restarted");
    assert!(!group_alive(sup));
    assert!(fx.entry(port).is_none());
    assert!(fx
        .events()
        .iter()
        .any(|e| e["event"] == "stop" && e["who"] == "explicit"));
    assert_eq!(status(&fx.root, port), ServerStatus::Stopped);
}

// h. An unused server shuts itself down.
#[test]
fn idle_shutdown() {
    let mut fx = Fx::new();
    fx.set("FREDDAI_PREVIEW_IDLE_SECS", "3");
    fx.set("FREDDAI_PREVIEW_TICK_MS", "100");
    let port = free_port();
    assert_eq!(fx.start(port, &http_cmd(port)), ServerState::Listening);
    let sup = fx.pid(port);
    assert!(
        wait_until(20, || fx.entry(port).is_none()
            && !group_alive(sup)
            && closed(port)),
        "idle server must stop itself; entry={:?}",
        fx.entry(port)
    );
    assert!(fx.events().iter().any(|e| e["event"] == "stop"
        && e["who"] == "idle"
        && e["port"].as_u64() == Some(port as u64)));
}

// i. Stale links: a stopped managed share restarts; an expired share does not; a removed entry stops the server.
#[test]
fn stale_link_restart_and_expiry() {
    let mut fx = Fx::new();
    fx.set("FREDDAI_PREVIEW_TICK_MS", "200");
    let port = free_port();
    record_share(&fx.root, port, Some(&http_cmd(port)), Some(&fx.cwd)).unwrap();
    // A managed share lives 30 days.
    let grants: Vec<Value> = serde_json::from_str(
        &fs::read_to_string(fx.root.join("companion/preview-grants.json")).unwrap(),
    )
    .unwrap();
    let expires = grants[0]["expires"].as_u64().unwrap();
    let now = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap()
        .as_secs();
    assert!(expires > now + 29 * 86400, "managed share TTL is 30 days");
    assert_eq!(
        ensure_running(&fx.root, port, Duration::from_secs(20)),
        ServerState::Listening
    );
    let first = fx.pid(port);
    assert!(http_ok(port));
    assert!(matches!(
        stop(&fx.root, port),
        Ok(StopOutcome::Stopped { .. })
    ));
    assert!(closed(port));
    // Opening the link again restarts it from the share.
    assert_eq!(
        ensure_running(&fx.root, port, Duration::from_secs(20)),
        ServerState::Listening
    );
    let second = fx.pid(port);
    assert_ne!(first, second);
    assert!(http_ok(port));
    // Removing the registry entry makes the supervisor shut its server down promptly.
    fs::write(fx.root.join("companion/preview-servers.json"), "[]").unwrap();
    assert!(
        wait_until(15, || closed(port) && !group_alive(second)),
        "supervisor must exit when its entry disappears"
    );
    // And the link still restarts it.
    assert_eq!(
        ensure_running(&fx.root, port, Duration::from_secs(20)),
        ServerState::Listening
    );
    let _ = fx.pid(port);
    let _ = stop(&fx.root, port);

    // An expired share is not restartable.
    let dead = free_port();
    fs::write(
        fx.root.join("companion/preview-grants.json"),
        format!(
            r#"[{{"port":{dead},"expires":1,"command":{:?},"cwd":{:?}}}]"#,
            http_cmd(dead),
            fx.cwd.to_string_lossy()
        ),
    )
    .unwrap();
    assert_eq!(
        ensure_running(&fx.root, dead, Duration::from_secs(2)),
        ServerState::NoCommand
    );
    assert!(closed(dead) && fx.entry(dead).is_none());
}

// j. Stable port allocation.
#[test]
fn allocate_port_is_stable_and_safe() {
    let fx = Fx::new();
    let a = allocate_port(&fx.root, "project-a").unwrap();
    assert_eq!(allocate_port(&fx.root, "project-a").unwrap(), a);
    let b = allocate_port(&fx.root, "project-b").unwrap();
    assert_ne!(a, b);
    assert!((4300..=4899).contains(&a) && (4300..=4899).contains(&b));
    // A foreign listener on a's port: the same key gets another port, and so does a fresh root.
    if let Ok(l) = TcpListener::bind(("127.0.0.1", a)) {
        let moved = allocate_port(&fx.root, "project-a").unwrap();
        assert_ne!(moved, a, "a port with a foreign listener is skipped");
        let other_root = fx.root.join("other");
        let fresh = allocate_port(&other_root, "project-a").unwrap();
        assert_ne!(fresh, a);
        drop(l);
    }
    // A key whose hash lands exactly on 4388 must walk past it.
    let key = (0..100_000)
        .map(|i| format!("k{i}"))
        .find(|k| fnv1a(k) % 600 == 88)
        .unwrap();
    let p = allocate_port(&fx.root, &key).unwrap();
    assert_ne!(p, 4388);
    assert!((4300..=4899).contains(&p));
    for i in 0..10 {
        assert_ne!(allocate_port(&fx.root, &format!("many-{i}")).unwrap(), 4388);
    }
}

fn fnv1a(key: &str) -> u64 {
    let mut h: u64 = 0xcbf29ce484222325;
    for b in key.as_bytes() {
        h ^= *b as u64;
        h = h.wrapping_mul(0x100000001b3);
    }
    h
}

// k. The log is bounded.
#[test]
fn log_is_truncated_when_too_big() {
    let mut fx = Fx::new();
    fx.set("FREDDAI_PREVIEW_LOG_MAX", "20000");
    fx.set("FREDDAI_PREVIEW_TICK_MS", "100");
    let port = free_port();
    let chatty = "while true; do echo xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx; sleep 0.01; done";
    let _ = start_command(&fx.root, port, chatty, &fx.cwd, Duration::from_millis(300));
    let _ = fx.pid(port);
    let log = fx.root.join(format!("companion/preview-{port}.log"));
    assert!(
        wait_until(20, || fs::read_to_string(&log)
            .is_ok_and(|t| t.contains("log truncated"))),
        "log never truncated"
    );
    let size = fs::metadata(&log).unwrap().len();
    assert!(size < 60_000, "log stays bounded, got {size}");
    let _ = stop(&fx.root, port);
}
