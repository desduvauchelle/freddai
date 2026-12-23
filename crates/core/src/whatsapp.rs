//! The Mac host owns the bridge's pipes. Only the desktop may request the pairing credential.
use crate::runtime::{LaunchOptions, PermissionMode, Runtime};
use serde_json::{json, Value};
use std::{
    fs,
    io::{BufRead, BufReader, Write},
    path::{Path, PathBuf},
    process::{Command, Stdio},
    sync::{Mutex, OnceLock},
    thread,
    time::Duration,
};

struct Channel {
    generation: u64,
    last_error: Option<String>,
    dir: PathBuf,
    status: Value,
    stdin: Option<std::process::ChildStdin>,
}
static CHANNEL: OnceLock<Mutex<Channel>> = OnceLock::new();
fn channel() -> Result<std::sync::MutexGuard<'static, Channel>, String> {
    CHANNEL
        .get()
        .ok_or("WhatsApp host unavailable")?
        .lock()
        .map_err(|_| "WhatsApp host lock failed".into())
}
fn fault(event: &str, reason: &str) {
    eprintln!("{}", json!({"event":event,"reason":reason}));
    if let Ok(mut c) = channel() {
        c.last_error = Some(reason.to_owned());
    }
}
pub fn control(p: &Value) -> Result<Value, String> {
    let mut c = channel()?;
    let enabled = c.dir.join("enabled");
    match p["action"].as_str().unwrap_or("status") {
        "connect" => {
            c.last_error = None;
            fs::write(enabled, b"1").map_err(|e| e.to_string())?;
            c.status = json!({"state":"Connecting"});
        }
        "disconnect" => {
            c.generation += 1;
            c.last_error = None;
            if enabled.exists() {
                fs::remove_file(enabled).map_err(|e| e.to_string())?;
            }
            if let Some(pipe) = c.stdin.as_mut() {
                writeln!(pipe, "{}", json!({"action":"disconnect"})).map_err(|e| e.to_string())?;
            } else {
                let session = c.dir.join("session");
                if session.exists() {
                    fs::remove_dir_all(session).map_err(|e| e.to_string())?;
                }
            }
            c.status = json!({"state":"Disconnected"});
        }
        "allowlist" => {
            let list = p["numbers"].as_array().ok_or("Expected phone numbers")?;
            for n in list {
                let s = n
                    .as_str()
                    .and_then(|n| n.strip_prefix('+'))
                    .ok_or("Use international numbers beginning with +")?;
                if !(6..=15).contains(&s.len())
                    || s.starts_with('0')
                    || !s.bytes().all(|c| c.is_ascii_digit())
                {
                    return Err("Invalid international number".into());
                }
            }
            crate::commander::write_atomic(
                &c.dir.join("allowlist.json"),
                p["numbers"].to_string().as_bytes(),
            )?;
        }
        "notice" => {
            return Ok(
                json!({"error":c.last_error.as_ref().map(|e|json!(e)).unwrap_or_else(||c.status["error"].clone())}),
            )
        }
        "status" => {}
        _ => return Err("Unknown WhatsApp action".into()),
    }
    let mut status = c.status.clone();
    if let Some(e) = &c.last_error {
        status["error"] = json!(e);
    }
    let list = c.dir.join("allowlist.json");
    if list.exists() {
        status["numbers"] = serde_json::from_slice(&fs::read(list).map_err(|e| e.to_string())?)
            .map_err(|e| format!("Invalid allowlist: {e}"))?;
    }
    Ok(status)
}
fn approval(rt: &Runtime, sid: &str) -> Result<bool, String> {
    Ok(crate::commander::store(rt)?
        .proposals()?
        .iter()
        .any(|p| p.status == "pending" && p.caller_thread.as_deref() == Some(sid)))
}
fn turn(rt: &Runtime, dir: &Path, event: &Value) -> Result<String, String> {
    let conversation = event["conversation"].as_str().ok_or("Missing chat")?;
    let number = conversation
        .strip_prefix("whatsapp:+")
        .filter(|n| !n.is_empty() && n.bytes().all(|b| b.is_ascii_digit()))
        .ok_or("Invalid WhatsApp chat")?;
    let account = event["account"]
        .as_str()
        .filter(|s| !s.is_empty() && s.bytes().all(|b| b.is_ascii_digit()))
        .ok_or("Invalid linked account")?;
    let mapping = dir.join(format!("thread-{account}-{number}"));
    let existing = match fs::read_to_string(&mapping) {
        Ok(v) => Some(v),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => None,
        Err(e) => return Err(e.to_string()),
    };
    if let Some(s) = existing.as_ref().and_then(|id| rt.session_brief(id)) {
        if s.status == "waiting" || approval(rt, &s.id)? {
            return Ok(format!("{} needs your approval in Freddai.", s.title));
        }
        if !matches!(s.status.as_str(), "idle" | "done" | "failed" | "stopped") {
            return Err("WhatsApp conversation is busy".into());
        }
    }
    let prompt = event["text"]
        .as_str()
        .ok_or("Missing WhatsApp message")?
        .to_owned();
    use sha2::{Digest, Sha256};
    let id = event["id"]
        .as_str()
        .ok_or("Missing WhatsApp message identifier")?;
    let request = format!(
        "whatsapp-{:x}",
        Sha256::digest(format!("{account}/{number}/{id}"))
    );
    let chief = rt.ensure_commander()?;
    let sid = rt.launch_with(
        chief.id,
        None,
        prompt.clone(),
        existing,
        LaunchOptions {
            permission_mode: Some(PermissionMode::Ask),
            whatsapp_message: true,
            request_id: Some(request.clone()),
            ..Default::default()
        },
    )?;
    crate::commander::write_atomic(&mapping, sid.as_bytes())?;
    for _ in 0..1800 {
        thread::sleep(Duration::from_secs(1));
        let s = rt
            .session_brief(&sid)
            .ok_or("WhatsApp conversation unavailable")?;
        if s.status == "waiting" || approval(rt, &s.id)? {
            return Ok(format!("{} needs your approval in Freddai.", s.title));
        }
        if matches!(s.status.as_str(), "failed" | "stopped") {
            return Err(format!("{}: {}", s.title, s.status));
        }
        if matches!(s.status.as_str(), "idle" | "done") {
            return reply_for(&request, |before| rt.thread_history(&sid, before));
        }
    }
    Err("WhatsApp turn timed out".into())
}
// Walk backward across history pages. Crossing any other user turn invalidates its later replies.
fn reply_for(
    request: &str,
    mut page: impl FnMut(Option<&str>) -> Result<Value, String>,
) -> Result<String, String> {
    let mut cursor = None;
    let mut reply = None;
    loop {
        let history = page(cursor.as_deref())?;
        for message in history["messages"]
            .as_array()
            .ok_or("Missing transcript")?
            .iter()
            .rev()
        {
            if message["role"] == "user" {
                if message["id"] == request {
                    return reply.ok_or("Master Chief returned no reply".into());
                }
                reply = None;
            } else if message["role"] == "assistant" && reply.is_none() {
                reply = message["text"]
                    .as_str()
                    .filter(|t| !t.is_empty())
                    .map(String::from);
            }
        }
        cursor = Some(
            history["before"]
                .as_str()
                .ok_or("WhatsApp turn missing from transcript")?
                .to_owned(),
        );
    }
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn bridge_exit_codes() {
        assert!(!exit_is_failure(Some(42), false));
        assert!(!exit_is_failure(Some(0), false));
        assert!(!exit_is_failure(Some(1), true));
        assert!(exit_is_failure(Some(1), false));
        assert!(exit_is_failure(None, false));
        assert!(exit_is_failure(None, true));
        assert!(exit_is_failure(Some(2), true));
    }
    #[test]
    fn reply_is_confined_to_its_whatsapp_turn_across_pages() {
        let result = reply_for("whatsapp-1", |before| {
            Ok(if before.is_none() {
                json!({"messages":[{"role":"assistant","text":"WhatsApp reply"},{"role":"user","id":"desktop-2"},{"role":"assistant","text":"private desktop reply"}],"before":"cursor"})
            } else {
                json!({"messages":[{"role":"user","id":"whatsapp-1"}]})
            })
        });
        assert_eq!(result.unwrap(), "WhatsApp reply");
    }
}
/// The bridge exits 1 on purpose after it reports `whatsapp.disconnected` so the host restarts it;
/// that is a reconnect (already logged as `whatsapp.connection_dropped`), not a crash. 42 = clean stop.
fn exit_is_failure(code: Option<i32>, saw_disconnect: bool) -> bool {
    match code {
        Some(0) | Some(42) => false,
        Some(1) => !saw_disconnect,
        _ => true,
    }
}
fn run(rt: &Runtime, dir: &Path) -> Result<(), String> {
    let resources = std::env::current_exe()
        .map_err(|e| e.to_string())?
        .parent()
        .and_then(Path::parent)
        .ok_or("Missing application bundle")?
        .join("Resources/whatsapp");
    let node = crate::platform::executable_in("node", crate::platform::cli_dirs())
        .ok_or("Install Node.js 22 or later on this Mac to connect WhatsApp")?;
    let mut child = Command::new(node)
        .arg(resources.join("bridge.mjs"))
        .arg(dir)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .spawn()
        .map_err(|e| e.to_string())?;
    let generation = {
        let mut c = channel()?;
        c.generation += 1;
        c.stdin = child.stdin.take();
        c.generation
    };
    let (tx, rx) = std::sync::mpsc::sync_channel::<Value>(64);
    let worker_rt = rt.clone();
    let worker_dir = dir.to_owned();
    thread::spawn(move || {
        for event in rx {
            if !channel().is_ok_and(|c| c.generation == generation && c.stdin.is_some()) {
                break;
            }
            let reply = match turn(&worker_rt, &worker_dir, &event) {
                Ok(reply) => reply,
                Err(err) => {
                    fault("whatsapp.routing_failed", &err);
                    continue;
                }
            };
            if let Err(err) = channel().and_then(|mut c| {
                if c.generation != generation {
                    return Err("WhatsApp session changed before reply".into());
                }
                writeln!(
                    c.stdin
                        .as_mut()
                        .ok_or("WhatsApp disconnected before reply")?,
                    "{}",
                    json!({"action":"reply","conversation":event["conversation"],"text":reply})
                )
                .map_err(|e| e.to_string())
            }) {
                fault("whatsapp.send_failed", &err);
            }
        }
    });
    let mut saw_disconnect = false;
    for line in BufReader::new(child.stdout.take().unwrap()).lines() {
        let e: Value =
            serde_json::from_str(&line.map_err(|e| e.to_string())?).map_err(|e| e.to_string())?;
        match e["event"].as_str() {
            Some("whatsapp.waiting_for_scan") => {
                channel()?.status = json!({"state":"Waiting for scan","qr":e["qr"]})
            }
            Some("whatsapp.connected") => {
                let mut c = channel()?;
                c.status = json!({"state":"Connected","number":e["jid"].as_str().unwrap_or("").split([':', '@']).next()});
                c.last_error = None;
            }
            Some("whatsapp.logged_out") => {
                let mut c = channel()?;
                c.status = json!({"state":"Logged out","error":"WhatsApp logged out. Connect again to scan a new code."});
                let flag = c.dir.join("enabled");
                if flag.exists() {
                    fs::remove_file(flag).map_err(|e| e.to_string())?;
                }
                eprintln!("{}", e);
            }
            Some("whatsapp.message") => {
                if tx.try_send(e).is_err() {
                    fault(
                        "whatsapp.routing_failed",
                        "WhatsApp message queue full or unavailable",
                    );
                }
            }
            Some("whatsapp.send_failed") => fault(
                "whatsapp.send_failed",
                e["reason"].as_str().unwrap_or("Send failed"),
            ),
            Some("whatsapp.disconnected") => {
                saw_disconnect = true;
                fault("whatsapp.connection_dropped", "WhatsApp connection dropped");
                channel()?.status =
                    json!({"state":"Disconnected","error":"WhatsApp connection dropped"});
                eprintln!("{}", e);
            }
            _ => eprintln!("{}", e),
        }
    }
    channel()?.stdin = None;
    let status = child.wait().map_err(|e| e.to_string())?;
    if exit_is_failure(status.code(), saw_disconnect) {
        return Err(format!("WhatsApp bridge exited with {status}"));
    }
    Ok(())
}
pub fn start(root: &Path, rt: Runtime) {
    let dir = root.join("whatsapp");
    if let Err(e) = crate::runtime::private_dir(&dir) {
        fault("whatsapp.storage_failed", &e);
        return;
    }
    if CHANNEL
        .set(Mutex::new(Channel {
            generation: 0,
            last_error: None,
            dir: dir.clone(),
            status: json!({"state":"Disconnected"}),
            stdin: None,
        }))
        .is_err()
    {
        return;
    }
    thread::spawn(move || loop {
        if dir.join("enabled").exists() {
            if let Err(e) = run(&rt, &dir) {
                fault("whatsapp.bridge_failed", &e);
            }
        }
        thread::sleep(Duration::from_secs(2));
    });
}
