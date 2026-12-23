//! `freddai_share_preview` / `freddai_stop_preview` / `freddai_list_previews` through the MCP dispatcher, with
//! real supervised servers on ephemeral ports in temp roots.
#![cfg(unix)]
use freddai_core::mcp::{dispatch, Context};
use freddai_core::preview_grants as pg;
use freddai_core::runtime::Runtime;
use serde_json::{json, Value};
use std::{
    fs,
    io::{Read, Write},
    net::{TcpListener, TcpStream},
    path::PathBuf,
    sync::Mutex,
    time::{Duration, Instant},
};

const SUPERVISOR: &str = env!("CARGO_BIN_EXE_freddai-preview-supervisor");

// Tests set process-wide env vars: run one at a time.
static SERIAL: Mutex<()> = Mutex::new(());

struct Fx {
    root: PathBuf,
    docs: PathBuf,
    script: PathBuf,
    rt: Option<Runtime>,
    _guard: std::sync::MutexGuard<'static, ()>,
}

impl Fx {
    fn new() -> Fx {
        let guard = SERIAL.lock().unwrap_or_else(|e| e.into_inner());
        let id = format!(
            "{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        );
        let base = std::env::temp_dir().join(format!("freddai-pshare-{id}"));
        let root = base.join("state");
        let docs = base.join("docs");
        let home = base.join("home");
        for d in [&root, &docs, &home] {
            fs::create_dir_all(d).unwrap();
        }
        std::env::set_var("FREDDAI_PREVIEW_SUPERVISOR", SUPERVISOR);
        // An empty HOME keeps the login shell fast (no ~/.zshrc, no nvm).
        std::env::set_var("HOME", &home);
        // python's http.server can hang in getfqdn on macOS; skip that lookup.
        let script = base.join("serve.py");
        fs::write(
            &script,
            "import sys, functools, socketserver, http.server\n\
             class S(http.server.ThreadingHTTPServer):\n\
             \x20   def server_bind(self):\n\
             \x20       socketserver.TCPServer.server_bind(self)\n\
             \x20       self.server_name = 'localhost'\n\
             \x20       self.server_port = self.server_address[1]\n\
             h = functools.partial(http.server.SimpleHTTPRequestHandler, directory=sys.argv[2])\n\
             S(('127.0.0.1', int(sys.argv[1])), h).serve_forever()\n",
        )
        .unwrap();
        fs::write(
            docs.join("index.html"),
            "<html><head><title>Docs</title></head><body>welcome to the docs</body></html>",
        )
        .unwrap();
        let rt = Runtime::open(root.clone()).unwrap();
        let project = rt
            .import_project(docs.to_str().unwrap(), "#abcdef".into())
            .unwrap();
        // Sessions: `full` has Full Access, `ask` asks before running commands.
        let mut db = rt.snapshot();
        drop(rt);
        for (id, mode) in [("full", "bypass"), ("ask", "ask")] {
            db.sessions.push(
                serde_json::from_value(json!({"id":id,"project":project.id,"account":"offline-fixture",
                    "title":id,"status":"done","updated":1,"messages":[],"options":{"permission_mode":mode}}))
                .unwrap(),
            );
        }
        freddai_core::workspace_store::replace(&root, &db).unwrap();
        let rt = Runtime::open(root.clone()).unwrap();
        Fx {
            root,
            docs,
            script,
            rt: Some(rt),
            _guard: guard,
        }
    }
    fn ctx(&self, thread: &str) -> Context {
        let project = self
            .rt()
            .snapshot()
            .sessions
            .iter()
            .find(|s| s.id == thread)
            .map(|s| s.project.clone());
        Context {
            project,
            thread: Some(thread.into()),
        }
    }
    fn rt(&self) -> &Runtime {
        self.rt.as_ref().unwrap()
    }
    fn call(&self, thread: &str, name: &str, args: Value) -> Result<Value, String> {
        dispatch(self.rt(), name, args, &self.ctx(thread))
    }
    fn serve_command(&self) -> String {
        format!(
            "exec python3 {} {{port}} {}",
            self.script.display(),
            self.docs.display()
        )
    }
    fn share_args(&self, extra: Value) -> Value {
        let mut a = json!({"command":self.serve_command(),"cwd":self.docs});
        for (k, v) in extra.as_object().unwrap() {
            a[k] = v.clone();
        }
        a
    }
}

impl Drop for Fx {
    fn drop(&mut self) {
        // Kill every process group Freddai started under this root.
        let registry = fs::read_to_string(self.root.join("companion/preview-servers.json"))
            .ok()
            .and_then(|t| serde_json::from_str::<Vec<Value>>(&t).ok())
            .unwrap_or_default();
        for e in registry {
            if let Some(pid) = e["pid"].as_u64() {
                unsafe {
                    libc::kill(-(pid as libc::pid_t), libc::SIGKILL);
                    libc::kill(pid as libc::pid_t, libc::SIGKILL);
                }
            }
        }
        self.rt = None;
        std::env::remove_var("FREDDAI_PREVIEW_SUPERVISOR");
        if let Some(base) = self.root.parent() {
            let _ = fs::remove_dir_all(base);
        }
    }
}

fn http_status(port: u16, path: &str) -> Option<u16> {
    let addr = std::net::SocketAddr::from(([127, 0, 0, 1], port));
    let mut s = TcpStream::connect_timeout(&addr, Duration::from_millis(500)).ok()?;
    s.set_read_timeout(Some(Duration::from_secs(3))).ok()?;
    s.write_all(format!("GET {path} HTTP/1.0\r\n\r\n").as_bytes())
        .ok()?;
    let mut out = String::new();
    let _ = s.read_to_string(&mut out);
    out.split_whitespace().nth(1)?.parse().ok()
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

/// A listener Freddai did not start (this test process), serving a fixed good page.
fn foreign_page(body: &'static str) -> u16 {
    let l = TcpListener::bind("127.0.0.1:0").unwrap();
    let port = l.local_addr().unwrap().port();
    std::thread::spawn(move || {
        for mut s in l.incoming().flatten() {
            let mut buf = [0u8; 2048];
            let _ = s.read(&mut buf);
            let head = format!(
                "HTTP/1.1 200 OK\r\nContent-Type: text/html\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                body.len()
            );
            let _ = s.write_all(head.as_bytes());
            let _ = s.write_all(body.as_bytes());
        }
    });
    port
}

#[test]
fn full_access_thread_starts_verifies_lists_and_stops() {
    let fx = Fx::new();
    // 1. Started by Freddai, verified, and still serving after the handler returned.
    let r = fx
        .call(
            "full",
            "freddai_share_preview",
            fx.share_args(json!({"title":"Docs","expect_text":"WELCOME"})),
        )
        .unwrap();
    assert_eq!(
        (r["verified"].clone(), r["managed"].clone()),
        (json!(true), json!(true)),
        "{r}"
    );
    assert_eq!(r["status"], 200);
    assert_eq!(r["title"], "Docs");
    let port = r["port"].as_u64().unwrap() as u16;
    assert_eq!(r["url"], format!("http://localhost:{port}/"));
    let text = r["text"].as_str().unwrap();
    assert!(
        text.contains("Verified: HTTP 200") && text.contains("freddai_stop_preview"),
        "{text}"
    );
    assert_eq!(http_status(port, "/"), Some(200));
    assert!(matches!(
        pg::port_owner(&fx.root, port),
        pg::PortOwner::Managed { .. }
    ));
    assert!(pg::share(&fx.root, port).unwrap().command.is_some());

    // 4. The `{port}` form is stable per cwd + name and differs for another name.
    let again = fx
        .call("full", "freddai_share_preview", fx.share_args(json!({})))
        .unwrap();
    assert_eq!(again["port"].as_u64().unwrap() as u16, port, "{again}");
    let other = fx
        .call(
            "full",
            "freddai_share_preview",
            fx.share_args(json!({"name":"second"})),
        )
        .unwrap();
    let other_port = other["port"].as_u64().unwrap() as u16;
    assert_ne!(other_port, port);
    assert_eq!(http_status(other_port, "/"), Some(200));

    // 9. list shows both running; stop frees the port.
    let listed = fx.call("full", "freddai_list_previews", json!({})).unwrap();
    let items = listed["previews"].as_array().unwrap();
    assert_eq!(items.len(), 2, "{listed}");
    let mine = items.iter().find(|p| p["port"] == port).unwrap();
    assert_eq!(mine["state"], "running");
    assert!(mine["command"]
        .as_str()
        .unwrap()
        .contains(&port.to_string()));
    assert!(
        mine["pid"].as_u64().is_some()
            && mine["log"]
                .as_str()
                .unwrap()
                .ends_with(&format!("preview-{port}.log"))
    );
    let stopped = fx
        .call("full", "freddai_stop_preview", json!({"port":port}))
        .unwrap();
    assert_eq!(stopped["stopped"], true, "{stopped}");
    assert!(wait_until(10, || !pg::is_listening(port)), "port is freed");
    let events = fs::read_to_string(fx.root.join("companion/preview-events.log")).unwrap();
    assert!(
        events
            .lines()
            .any(|l| l.contains("\"event\":\"stop\"") && l.contains("\"who\":\"agent\"")),
        "{events}"
    );
}

#[test]
fn page_with_a_missing_asset_is_not_verified_and_not_recorded() {
    let fx = Fx::new();
    fs::write(
        fx.docs.join("index.html"),
        "<html><head><link rel=\"stylesheet\" href=\"/missing.css\"></head><body>hi</body></html>",
    )
    .unwrap();
    let err = fx
        .call("full", "freddai_share_preview", fx.share_args(json!({})))
        .unwrap_err();
    assert!(
        err.contains("preview_not_verified") && err.contains("/missing.css"),
        "{err}"
    );
    assert!(err.contains("do NOT give the user this link"), "{err}");
    assert!(pg::shares(&fx.root).is_empty(), "no share recorded");
    // The server is still up so the agent can fix and call again.
    let port = pg::managed_ports(&fx.root)[0];
    assert_eq!(http_status(port, "/"), Some(200));
}

#[test]
fn expect_text_mismatch_is_an_error() {
    let fx = Fx::new();
    let err = fx
        .call(
            "full",
            "freddai_share_preview",
            fx.share_args(json!({"expect_text":"a different app"})),
        )
        .unwrap_err();
    assert!(
        err.contains("preview_not_verified") && err.contains("expected text"),
        "{err}"
    );
}

#[test]
fn foreign_listener_is_reported_never_killed_and_stop_refuses_it() {
    let fx = Fx::new();
    let port = foreign_page("<html>someone else</html>");
    let err = fx
        .call(
            "full",
            "freddai_share_preview",
            fx.share_args(json!({"port":port})),
        )
        .unwrap_err();
    assert!(
        err.contains("preview_port_in_use") && err.contains("did not start"),
        "{err}"
    );
    assert!(
        pg::is_listening(port),
        "the foreign listener is still alive"
    );
    let refused = fx
        .call("full", "freddai_stop_preview", json!({"port":port}))
        .unwrap_err();
    assert!(refused.contains("project_server_not_managed"), "{refused}");
    assert!(pg::is_listening(port));
    // No command: the foreign page verifies, but the result warns the link will die.
    let ok = fx
        .call("full", "freddai_share_preview", json!({"port":port}))
        .unwrap();
    assert_eq!(
        (ok["verified"].clone(), ok["managed"].clone()),
        (json!(true), json!(false))
    );
    assert!(ok["text"]
        .as_str()
        .unwrap()
        .contains("Warning: Freddai did not start this server"));
    let conflicts = fs::read_to_string(fx.root.join("companion/preview-events.log")).unwrap();
    assert!(conflicts.contains("\"event\":\"conflict\""), "{conflicts}");
}

#[test]
fn nothing_listening_without_a_command_is_an_error() {
    let fx = Fx::new();
    let port = TcpListener::bind("127.0.0.1:0")
        .unwrap()
        .local_addr()
        .unwrap()
        .port();
    let err = fx
        .call("full", "freddai_share_preview", json!({"port":port}))
        .unwrap_err();
    assert!(err.contains("preview_port_unreachable"), "{err}");
}

#[test]
fn approval_mode_thread_only_records_the_command() {
    let fx = Fx::new();
    let r = fx
        .call("ask", "freddai_share_preview", fx.share_args(json!({})))
        .unwrap();
    let port = r["port"].as_u64().unwrap() as u16;
    assert_eq!(
        (r["verified"].clone(), r["managed"].clone()),
        (json!(false), json!(false)),
        "{r}"
    );
    assert!(
        r["text"]
            .as_str()
            .unwrap()
            .contains("the user starts it with a click"),
        "{r}"
    );
    std::thread::sleep(Duration::from_millis(500));
    assert!(!pg::is_listening(port), "nothing was spawned");
    assert!(pg::managed_ports(&fx.root).is_empty());
    assert!(!fx.root.join("companion/preview-servers.json").exists());
    assert!(
        pg::share(&fx.root, port).unwrap().command.is_some(),
        "recorded for the user's Start click"
    );
}
