//! Per-project dev servers: the command a project's preview links need, started once from the project menu
//! and left running (they outlive the app). Process management is `preview_grants`' detached manager; this
//! module maps projects onto it and shapes the status JSON the desktop and satellite commands return:
//! `{configured, state: stopped|starting|running|failed, managed, port, url, command, cwd, pid?, detail?, log?}`.
//! Errors are `"<code>: <detail>"` strings.
use crate::preview_grants::{self as pg, ServerState, ServerStatus, StopOutcome};
use crate::runtime::{DevServer, Project, Runtime};
use serde::{Deserialize, Serialize};
use serde_json::{json, Map, Value};
use std::{
    path::{Path, PathBuf},
    time::Duration,
};

/// A project that has a dev server, as handed from the host to the app (`project_dev_servers` RPC).
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct Entry {
    pub id: String,
    pub path: String,
    pub dev_server: DevServer,
}

pub fn entries(projects: &[Project]) -> Vec<Entry> {
    projects
        .iter()
        .filter_map(|p| {
            Some(Entry {
                id: p.id.clone(),
                path: p.path.clone(),
                dev_server: p.dev_server.clone()?,
            })
        })
        .collect()
}
pub fn entries_of(rt: &Runtime) -> Vec<Entry> {
    rt.with_db(|db| entries(&db.projects))
}
/// Parses the `project_dev_servers` RPC reply.
pub fn parse(v: Value) -> Result<Vec<Entry>, String> {
    serde_json::from_value(v)
        .map_err(|e| format!("project_server_unavailable: invalid project_dev_servers reply: {e}"))
}
pub fn for_port(entries: &[Entry], port: u16) -> Option<&Entry> {
    entries.iter().find(|e| e.dev_server.port == port)
}
fn find<'a>(entries: &'a [Entry], project: &str) -> Result<&'a Entry, String> {
    entries.iter().find(|e| e.id == project).ok_or_else(|| {
        log("not_configured", project, None, "project has no dev server");
        format!("project_server_not_configured: project {project} has no dev server")
    })
}
fn log(event: &str, project: &str, port: Option<u16>, reason: &str) {
    eprintln!(
        "{}",
        json!({"event": format!("project_server.{event}"), "project": project, "port": port, "reason": reason})
    );
}

pub fn not_configured() -> Value {
    json!({"configured": false, "state": "stopped"})
}
impl Entry {
    pub fn cwd(&self) -> &str {
        self.dev_server.cwd_or(&self.path)
    }
    pub fn url(&self) -> String {
        format!(
            "http://localhost:{}{}",
            self.dev_server.port,
            self.dev_server.path.as_deref().unwrap_or("/")
        )
    }
}

fn shape(root: &Path, e: &Entry, status: &ServerStatus) -> Value {
    let d = &e.dev_server;
    let mut v = Map::new();
    v.insert("configured".into(), json!(true));
    v.insert("port".into(), json!(d.port));
    v.insert("url".into(), json!(e.url()));
    v.insert("command".into(), json!(d.command));
    v.insert("cwd".into(), json!(e.cwd()));
    let log = pg::log_path(root, d.port);
    let (state, managed) = match status {
        ServerStatus::Running { managed, pid } => {
            if let Some(pid) = pid {
                v.insert("pid".into(), json!(pid));
            }
            if *managed {
                v.insert("log".into(), json!(log));
            }
            ("running", *managed)
        }
        ServerStatus::Starting { pid, log } => {
            v.insert("pid".into(), json!(pid));
            v.insert("log".into(), json!(log));
            ("starting", true)
        }
        ServerStatus::Failed { detail, log } => {
            v.insert("detail".into(), json!(detail));
            v.insert("log".into(), json!(log));
            ("failed", false)
        }
        ServerStatus::Stopped => ("stopped", false),
    };
    v.insert("state".into(), json!(state));
    v.insert("managed".into(), json!(managed));
    // Additive supervisor facts: supervised, restarts, last_exit, last_used, failed.
    if let Some(Value::Object(info)) = pg::server_info(root, d.port) {
        for (k, val) in info {
            v.entry(k).or_insert(val);
        }
    }
    Value::Object(v)
}

pub fn status_of(root: &Path, e: &Entry, probe: Duration) -> Value {
    shape(root, e, &pg::status_within(root, e.dev_server.port, probe))
}

/// `project_server_status`: no side effects.
pub fn status(root: &Path, entries: &[Entry], project: &str) -> Value {
    match entries.iter().find(|e| e.id == project) {
        Some(e) => status_of(root, e, Duration::from_millis(300)),
        None => not_configured(),
    }
}

/// `project_servers_status`: every configured project, probed concurrently with a short timeout.
pub fn all_status(root: &Path, entries: &[Entry]) -> Value {
    let probe = Duration::from_millis(200);
    let results: Vec<(String, Value)> = std::thread::scope(|s| {
        let handles: Vec<_> = entries
            .iter()
            .map(|e| s.spawn(move || (e.id.clone(), status_of(root, e, probe))))
            .collect();
        handles.into_iter().zip(entries).map(|(h, e)| h.join().unwrap_or_else(|_| {
            log("status_failed", &e.id, Some(e.dev_server.port), "status probe panicked");
            (e.id.clone(), json!({"configured": true, "state": "failed", "managed": false, "port": e.dev_server.port, "url": e.url(), "command": e.dev_server.command, "cwd": e.cwd(), "detail": "status probe failed"}))
        })).collect()
    });
    Value::Object(results.into_iter().collect())
}

/// `project_server_start`: starts the project's server unless it already runs, waiting up to `wait`.
/// Callers must only call this on an explicit user action.
pub fn start(
    root: &Path,
    entries: &[Entry],
    project: &str,
    wait: Duration,
) -> Result<Value, String> {
    let e = find(entries, project)?;
    let port = e.dev_server.port;
    let cwd = PathBuf::from(e.cwd());
    if let Err(reason) = e.dev_server.validate().and_then(|_| {
        pg::check_cwd(&cwd).map_err(|r| format!("project_server_invalid: dev_server.cwd: {r}"))
    }) {
        log("start_failed", project, Some(port), &reason);
        return Err(reason);
    }
    match pg::start_command(root, port, &e.dev_server.command, &cwd, wait) {
        ServerState::Listening | ServerState::Starting { .. } => {
            let v = status_of(root, e, Duration::from_millis(300));
            log(
                "started",
                project,
                Some(port),
                v["state"].as_str().unwrap_or("?"),
            );
            Ok(v)
        }
        ServerState::Failed { detail, .. } => {
            log("start_failed", project, Some(port), &detail);
            Err(format!("project_server_failed: {detail}"))
        }
        ServerState::NoCommand => {
            log("start_failed", project, Some(port), "no command");
            Err("project_server_failed: no command to run".into())
        }
    }
}

/// `project_server_stop`: stops the server Freddai started; refuses a listener it did not start.
pub fn stop(root: &Path, entries: &[Entry], project: &str) -> Result<Value, String> {
    let e = find(entries, project)?;
    let port = e.dev_server.port;
    match pg::stop(root, port) {
        Ok(outcome) => {
            log(
                "stopped",
                project,
                Some(port),
                match outcome {
                    StopOutcome::Stopped { .. } => "stopped",
                    StopOutcome::NotRunning => "not_running",
                },
            );
            Ok(status_of(root, e, Duration::from_millis(300)))
        }
        Err(reason) => {
            log("stop_failed", project, Some(port), &reason);
            Err(reason)
        }
    }
}

/// `preview_port_listening`: loopback only.
pub fn port_listening(port: u64) -> Result<Value, String> {
    let port = pg::check_port(port).map_err(|r| format!("preview_invalid_port: {r}"))?;
    Ok(json!({"listening": pg::listening_within(port, Duration::from_millis(300))}))
}

/// `freddai_share_preview` auto-capture: when `cwd` is in a project (longest matching path wins) that has no
/// dev server, saves `{command, cwd, port, path}` as its dev server. Returns the line to append to the tool
/// result, if any.
pub fn capture_from_share(
    rt: &Runtime,
    command: &str,
    cwd: &Path,
    port: u16,
    path: Option<&str>,
) -> Option<String> {
    let canonical = crate::platform::canonicalize(cwd).unwrap_or_else(|_| cwd.to_path_buf());
    let project = rt.with_db(|db| {
        db.projects
            .iter()
            .filter(|p| {
                let root = Path::new(&p.path);
                canonical.starts_with(root) || cwd.starts_with(root)
            })
            .max_by_key(|p| p.path.len())
            .cloned()
    })?;
    if let Some(existing) = &project.dev_server {
        if existing.command == command && existing.port == port {
            return None;
        }
        return Some(format!(
            "This project's dev server is `{}` on port {}; it was not changed.",
            existing.command, existing.port
        ));
    }
    let wanted = DevServer {
        command: command.to_string(),
        cwd: Some(cwd.to_string_lossy().into_owned()),
        port,
        path: path.filter(|p| *p != "/").map(str::to_string),
    };
    if let Err(reason) = wanted.validate() {
        log("capture_failed", &project.id, Some(port), &reason);
        return Some(format!(
            "Could not save it as the project's dev server: {reason}"
        ));
    }
    let mut saved = false;
    let result = rt.update_project(&project.id, |p| {
        if p.dev_server.is_none() {
            p.dev_server = Some(wanted.clone());
            saved = true;
        }
    });
    match result {
        Ok(p) if saved => {
            log(
                "captured",
                &p.id,
                Some(port),
                "saved from freddai_share_preview",
            );
            Some(format!("Saved as the dev server of project {}: the user can start and stop it from the project menu.", p.name))
        }
        Ok(p) => {
            let d = p.dev_server.unwrap_or(wanted);
            Some(format!(
                "This project's dev server is `{}` on port {}; it was not changed.",
                d.command, d.port
            ))
        }
        Err(reason) => {
            log("capture_failed", &project.id, Some(port), &reason);
            Some(format!(
                "Could not save it as the project's dev server: {reason}"
            ))
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn dev_server_serde_round_trips_and_validates() {
        let d = DevServer {
            command: "pnpm dev".into(),
            cwd: None,
            port: 5010,
            path: Some("/app".into()),
        };
        let v = serde_json::to_value(&d).unwrap();
        assert_eq!(
            v,
            json!({"command":"pnpm dev","cwd":null,"port":5010,"path":"/app"})
        );
        assert_eq!(
            serde_json::from_value::<DevServer>(json!({"command":"x","port":3000})).unwrap(),
            DevServer {
                command: "x".into(),
                cwd: None,
                port: 3000,
                path: None
            }
        );
        assert!(d.validate().is_ok());
        let tmp = std::env::temp_dir().to_string_lossy().into_owned();
        let bad = |d: DevServer, field: &str| {
            let e = d.validate().unwrap_err();
            assert!(
                e.starts_with(&format!("project_server_invalid: dev_server.{field}:")),
                "{e}"
            );
        };
        bad(
            DevServer {
                port: 80,
                ..d.clone()
            },
            "port",
        );
        bad(
            DevServer {
                port: pg::COMPANION_PORT,
                ..d.clone()
            },
            "port",
        );
        bad(
            DevServer {
                command: " ".into(),
                ..d.clone()
            },
            "command",
        );
        bad(
            DevServer {
                command: "a\0b".into(),
                ..d.clone()
            },
            "command",
        );
        bad(
            DevServer {
                command: "x".repeat(4097),
                ..d.clone()
            },
            "command",
        );
        bad(
            DevServer {
                cwd: Some("relative".into()),
                ..d.clone()
            },
            "cwd",
        );
        bad(
            DevServer {
                cwd: Some("/nonexistent-freddai-dir".into()),
                ..d.clone()
            },
            "cwd",
        );
        bad(
            DevServer {
                path: Some("//evil".into()),
                ..d.clone()
            },
            "path",
        );
        bad(
            DevServer {
                path: Some("x".into()),
                ..d.clone()
            },
            "path",
        );
        assert!(DevServer {
            cwd: Some(tmp),
            ..d.clone()
        }
        .validate()
        .is_ok());
    }

    #[test]
    fn project_round_trips_dev_server_through_save_and_update() {
        let root = std::env::temp_dir().join(format!("freddai-devsrv-{}", uuid::Uuid::new_v4()));
        let folder = root.join("proj");
        std::fs::create_dir_all(&folder).unwrap();
        let rt = Runtime::open(root.join("state")).unwrap();
        let old: Project = serde_json::from_value(json!({"id":"","name":"P","path":folder,"color":"#000000","policy":"inherit","account":null,"last":null})).unwrap();
        assert!(old.dev_server.is_none());
        assert!(
            serde_json::to_value(&old)
                .unwrap()
                .get("dev_server")
                .is_none(),
            "absent field is not serialized"
        );
        let p = rt.project(old).unwrap();
        let d = DevServer {
            command: "pnpm dev".into(),
            cwd: Some("".into()),
            port: 5010,
            path: None,
        };
        let saved = rt
            .project(Project {
                dev_server: Some(d),
                ..p.clone()
            })
            .unwrap();
        assert_eq!(
            saved.dev_server.as_ref().unwrap().cwd,
            None,
            "blank cwd means the project folder"
        );
        rt.update_project(&p.id, |p| p.name = "Q".into()).unwrap();
        let entries = entries_of(&rt);
        assert_eq!(entries.len(), 1);
        assert_eq!(
            (entries[0].dev_server.port, entries[0].cwd()),
            (5010, saved.path.as_str())
        );
        let reparsed = parse(serde_json::to_value(&entries).unwrap()).unwrap();
        assert_eq!(reparsed, entries);
        let Err(err) = rt.project(Project {
            dev_server: Some(DevServer {
                command: "x".into(),
                cwd: None,
                port: 80,
                path: None,
            }),
            ..saved.clone()
        }) else {
            panic!("port 80 must be refused")
        };
        assert!(err.contains("dev_server.port"), "{err}");
        rt.project(Project {
            dev_server: None,
            ..saved
        })
        .unwrap();
        assert!(entries_of(&rt).is_empty(), "None clears it");
        drop(rt);
        let _ = std::fs::remove_dir_all(root);
    }

    #[test]
    fn unconfigured_project_reports_and_errors() {
        let root = std::env::temp_dir().join(format!("freddai-devsrv-{}", uuid::Uuid::new_v4()));
        assert_eq!(status(&root, &[], "p"), not_configured());
        assert!(start(&root, &[], "p", Duration::ZERO)
            .unwrap_err()
            .starts_with("project_server_not_configured:"));
        assert!(stop(&root, &[], "p")
            .unwrap_err()
            .starts_with("project_server_not_configured:"));
        assert!(port_listening(80)
            .unwrap_err()
            .starts_with("preview_invalid_port:"));
        let l = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        assert_eq!(
            port_listening(l.local_addr().unwrap().port() as u64).unwrap(),
            json!({"listening": true})
        );
    }

    #[cfg(unix)]
    #[test]
    fn start_status_stop_cycle() {
        let root = std::env::temp_dir().join(format!("freddai-devsrv-{}", uuid::Uuid::new_v4()));
        let cwd = std::env::temp_dir();
        let port = std::net::TcpListener::bind("127.0.0.1:0")
            .unwrap()
            .local_addr()
            .unwrap()
            .port();
        let command = format!("exec python3 -c 'import socket;s=socket.socket();s.setsockopt(socket.SOL_SOCKET,socket.SO_REUSEADDR,1);s.bind((\"127.0.0.1\",{port}));s.listen(8)\nwhile True: c,_=s.accept(); c.close()'");
        let entries = vec![Entry {
            id: "p".into(),
            path: cwd.to_string_lossy().into_owned(),
            dev_server: DevServer {
                command,
                cwd: None,
                port,
                path: Some("/x".into()),
            },
        }];
        let s = status(&root, &entries, "p");
        assert_eq!(
            (
                s["configured"].as_bool(),
                s["state"].as_str(),
                s["url"].as_str()
            ),
            (
                Some(true),
                Some("stopped"),
                Some(format!("http://localhost:{port}/x").as_str())
            )
        );
        let mut state = String::new();
        for _ in 0..20 {
            let v = start(&root, &entries, "p", Duration::from_secs(1)).unwrap();
            state = v["state"].as_str().unwrap().into();
            if state == "running" {
                assert_eq!(v["managed"], true);
                break;
            }
        }
        let all = all_status(&root, &entries);
        let pid = all["p"]["pid"].as_u64();
        let stopped = stop(&root, &entries, "p");
        if let Some(pid) = pid {
            unsafe {
                libc::kill(-(pid as libc::pid_t), libc::SIGKILL);
            }
        }
        assert_eq!(state, "running");
        assert_eq!(all["p"]["state"], "running");
        assert_eq!(stopped.unwrap()["state"], "stopped");
        assert!(!pg::is_listening(port));
        let _ = std::fs::remove_dir_all(root);
    }
}
