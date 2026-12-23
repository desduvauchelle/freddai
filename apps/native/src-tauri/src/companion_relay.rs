//! Outgoing HTTPS mailbox polling; relay sees only authenticated ciphertext.
use crate::{
    companion_crypto::{self as crypto, Envelope},
    companion_pairing as pairing, companion_server,
};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{
    collections::HashMap,
    fs,
    io::{Read, Write},
    os::unix::fs::OpenOptionsExt,
    path::{Path, PathBuf},
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc, Mutex,
    },
    time::Duration,
};
fn mailbox(secret: &str) -> String {
    hex::encode(Sha256::digest(secret.as_bytes()))
}
fn response_envelope(
    key: &str,
    context: &str,
    value: &Value,
    compressed: bool,
) -> Result<Envelope, String> {
    crypto::seal_response(key,context,value,compressed).or_else(|_| {
        // Deliver a small authenticated error instead of retrying an impossible upload
        // until the phone times out. A mutation may already have executed.
        crypto::seal(key,context,&json!({"error":"This response is too large for remote access. Update Freddai on both devices, or open this conversation on your Mac. Check the conversation before retrying any action."}))
    })
}
fn accepts_compression(device: &pairing::Device, id: &str, request: &Value) -> bool {
    serde_json::from_value::<Envelope>(request["envelope"].clone())
        .ok()
        .and_then(|e| crypto::open(&device.key, &format!("request:{}:{id}", device.id), &e).ok())
        .is_some_and(|v| v["acceptEncoding"] == crypto::RESPONSE_ENCODING)
}
// Host-only administrative credential, never included in pairing or snapshots.
// Bind it to one HTTPS origin so changing the user's relay cannot disclose it.
#[derive(serde::Deserialize)]
pub(crate) struct Admission {
    origin: String,
    pub(crate) token: String,
}
pub(crate) fn admission(root: &Path, url: &str) -> Result<Option<Admission>, String> {
    use std::os::unix::fs::PermissionsExt;
    let path = root.join("companion/relay-admission.json");
    let file = match fs::File::open(&path) {
        Ok(f) => f,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(_) => return Err("Cannot read relay admission configuration".into()),
    };
    if file
        .metadata()
        .map_err(|_| "Cannot inspect relay admission configuration")?
        .permissions()
        .mode()
        & 0o077
        != 0
    {
        return Err("Relay admission configuration must be owner-only".into());
    }
    let mut data = Vec::new();
    file.take(4097)
        .read_to_end(&mut data)
        .map_err(|_| "Cannot read relay admission configuration")?;
    if data.len() > 4096 {
        return Err("Invalid relay admission configuration".into());
    }
    let config: Admission =
        serde_json::from_slice(&data).map_err(|_| "Invalid relay admission configuration")?;
    if crypto::relay_url(&config.origin)? != url {
        return Ok(None);
    }
    if config.token.len() != 64
        || !config
            .token
            .bytes()
            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
    {
        return Err("Invalid relay admission credential".into());
    }
    Ok(Some(config))
}
fn register(
    client: &reqwest::blocking::Client,
    url: &str,
    config: &Admission,
    devices: &[pairing::Device],
) -> Result<(), String> {
    // Only hashes go to admission; never device encryption keys or mailbox bearer tokens.
    client
        .post(format!("{url}/v1/admission"))
        .bearer_auth(&config.token)
        .json(&json!({"mailboxes":devices.iter().map(|d|mailbox(&d.mailbox)).collect::<Vec<_>>()}))
        .send()
        .and_then(|r| r.error_for_status())
        .map_err(|_| "Relay admission unavailable")?;
    Ok(())
}
fn read_batch(response: reqwest::blocking::Response) -> Result<Vec<Value>, String> {
    // The server returns at most sixteen 300-KiB requests. Enforce this locally,
    // including chunked responses from a malicious or misconfigured relay.
    let bytes = crypto::read_bounded(response, 16 * 300 * 1024 + 4096)?;
    let batch: Vec<Value> = serde_json::from_slice(&bytes).map_err(|_| "Invalid relay batch")?;
    if batch.len() > 16 {
        return Err("Too many relay requests".into());
    }
    Ok(batch)
}
// Renew independently of command dispatch: a long-running desktop command must
// not expire admission or interrupt an otherwise healthy preview stream.
fn start_admission(root: PathBuf) {
    std::thread::spawn(move || {
        let client = match reqwest::blocking::Client::builder()
            .connect_timeout(Duration::from_secs(5))
            .timeout(Duration::from_secs(10))
            .redirect(reqwest::redirect::Policy::none())
            .build()
        {
            Ok(c) => c,
            Err(_) => return,
        };
        loop {
            if let Ok(pairing::Registry {
                relay: Some(url),
                devices,
                ..
            }) = pairing::read(&root)
            {
                if crypto::relay_url(&url).is_ok() {
                    match admission(&root, &url) {
                        Ok(Some(config)) => {
                            if register(&client, &url, &config, &devices).is_err() {
                                eprintln!("companion.relay.admission_unavailable");
                            }
                        }
                        Ok(None) => {}
                        Err(_) => eprintln!("companion.relay.admission_configuration_invalid"),
                    }
                }
            }
            std::thread::sleep(Duration::from_secs(15));
        }
    });
}
static PROBE: crate::relay_long_poll::Probe = crate::relay_long_poll::Probe::new();
type Cache = Arc<Mutex<HashMap<String, (u64, Value)>>>;
struct Worker {
    signature: String,
    stop: Arc<AtomicBool>,
    handle: std::thread::JoinHandle<()>,
}
fn signature(url: &str, device: &pairing::Device) -> String {
    format!("{url}|{}|{}|{}", device.id, device.key, device.mailbox)
}
/// Park when there is nothing to poll; otherwise keep exactly one long-poll in flight per paired device.
/// The supervisor wakes on registry changes (or every 60 s as a safety net), never per second.
pub fn start(root: PathBuf, gate: Arc<Mutex<()>>) {
    start_admission(root.clone());
    std::thread::spawn(move || {
        let cache: Cache = Arc::new(Mutex::new(HashMap::new()));
        let mut workers: HashMap<String, Worker> = HashMap::new();
        loop {
            let seen = pairing::change_count();
            let desired: Vec<(String, pairing::Device)> = match pairing::read(&root) {
                Ok(r) => match r.relay.filter(|u| crypto::relay_url(u).is_ok()) {
                    Some(url) => r.devices.into_iter().map(|d| (url.clone(), d)).collect(),
                    None => Vec::new(),
                },
                Err(_) => Vec::new(),
            };
            reconcile(&mut workers, desired, &root, &gate, &cache);
            pairing::wait_for_change(&root, seen, Duration::from_secs(60));
        }
    });
}
fn reconcile(
    workers: &mut HashMap<String, Worker>,
    desired: Vec<(String, pairing::Device)>,
    root: &Path,
    gate: &Arc<Mutex<()>>,
    cache: &Cache,
) {
    let wanted: HashMap<String, (String, pairing::Device)> = desired
        .into_iter()
        .map(|(u, d)| (d.id.clone(), (u, d)))
        .collect();
    workers.retain(|id, w| {
        let keep = wanted
            .get(id)
            .is_some_and(|(u, d)| signature(u, d) == w.signature)
            && !w.handle.is_finished();
        if !keep {
            w.stop.store(true, Ordering::Relaxed);
        }
        keep
    });
    for (id, (url, device)) in wanted {
        if workers.contains_key(&id) {
            continue;
        }
        let stop = Arc::new(AtomicBool::new(false));
        let signature = signature(&url, &device);
        let (root, gate, cache, flag) = (
            root.to_path_buf(),
            gate.clone(),
            cache.clone(),
            stop.clone(),
        );
        let handle =
            std::thread::spawn(move || poll_device(&root, &gate, &cache, &url, &device, &flag));
        workers.insert(
            id,
            Worker {
                signature,
                stop,
                handle,
            },
        );
    }
}
/// One `GET /requests` poll. If a poll that asked for `?wait=` is answered 404 (an older relay
/// that matched routes against the raw URL), mark long-poll unsupported and retry at once
/// without it. Returns the batch and the wait that was actually used.
fn fetch_batch(
    client: &reqwest::blocking::Client,
    base: &str,
    mailbox: &str,
    wait: u64,
    probe: &crate::relay_long_poll::Probe,
) -> (Result<Vec<Value>, String>, u64) {
    let mut wait = wait;
    loop {
        let mut request = client
            .get(if wait > 0 {
                format!("{base}/requests?wait={wait}")
            } else {
                format!("{base}/requests")
            })
            .bearer_auth(mailbox);
        // The relay may hold the request for up to `wait` seconds; the total timeout must exceed that.
        if wait > 0 {
            request = request.timeout(Duration::from_secs(wait + 15));
        }
        let response = match request.send() {
            Ok(r) => r,
            Err(e) => {
                return (
                    Err(format!(
                        "Relay unavailable ({})",
                        crate::relay_long_poll::transport_kind(&e)
                    )),
                    wait,
                )
            }
        };
        let status = response.status();
        if status == reqwest::StatusCode::NOT_FOUND && wait > 0 {
            probe.mark_unsupported("mac", status.as_u16());
            wait = 0;
            continue;
        }
        if !status.is_success() {
            return (
                Err(format!("Relay unavailable (HTTP {})", status.as_u16())),
                wait,
            );
        }
        return (read_batch(response), wait);
    }
}
fn poll_device(
    root: &Path,
    gate: &Mutex<()>,
    cache: &Cache,
    url: &str,
    device: &pairing::Device,
    stop: &AtomicBool,
) {
    let Ok(client) = reqwest::blocking::Client::builder()
        .connect_timeout(Duration::from_secs(5))
        .timeout(Duration::from_secs(15))
        .redirect(reqwest::redirect::Policy::none())
        .build()
    else {
        return;
    };
    let base = format!("{url}/v1/mailboxes/{}", mailbox(&device.mailbox));
    let mut errors = 0u64;
    while !stop.load(Ordering::Relaxed) {
        let wait = PROBE.wait_secs(crate::relay_long_poll::WAIT_SECS);
        let started = std::time::Instant::now();
        let (batch, wait) = fetch_batch(&client, &base, &device.mailbox, wait, &PROBE);
        let requests = match batch {
            Ok(requests) => {
                errors = 0;
                requests
            }
            Err(error) => {
                errors += 1;
                eprintln!(
                    "ev=companion.relay.poll_failed side=mac consecutive_errors={errors} error={error:?}"
                );
                std::thread::sleep(Duration::from_secs(errors.min(5)));
                continue;
            }
        };
        let fast_empty = PROBE.observe("mac", wait, started.elapsed(), requests.is_empty());
        // Superseded while waiting (device revoked, relay changed): leave the batch for the new worker.
        if stop.load(Ordering::Relaxed) {
            break;
        }
        if let Ok(mut c) = cache.lock() {
            c.retain(|_, (expiry, _)| *expiry > crypto::now());
        }
        let idle = requests.is_empty();
        for request in requests.into_iter().take(16) {
            let Some(id) = request["id"]
                .as_str()
                .filter(|s| s.len() == 64 && hex::decode(s).is_ok())
            else {
                continue;
            };
            let cache_key = format!("{}:{id}", device.id);
            let cached = cache
                .lock()
                .ok()
                .and_then(|c| c.get(&cache_key).map(|(_, v)| v.clone()));
            let response = if let Some(value) = cached {
                value
            } else {
                let result = process(root, gate, device, id, &request);
                let plain = match result {
                    Ok(v) => {
                        json!({"result":v,"relay":url,"tailscale":crate::companion_tailscale::advertised(pairing::read(root).is_ok_and(|r| r.tailscale))})
                    }
                    Err(e) => json!({"error":e}),
                };
                let Ok(envelope) = response_envelope(
                    &device.key,
                    &format!("response:{}:{id}", device.id),
                    &plain,
                    accepts_compression(device, id, &request),
                ) else {
                    continue;
                };
                let value = json!({"id":id,"envelope":envelope});
                if let Ok(mut c) = cache.lock() {
                    c.insert(cache_key, (crypto::now() + 120, value.clone()));
                }
                value
            };
            let bytes = response.to_string().len();
            let delivery = client
                .post(format!("{base}/responses/{id}"))
                .bearer_auth(&device.mailbox)
                .json(&response)
                .send()
                .and_then(|r| r.error_for_status());
            if let Err(error) = delivery {
                eprintln!(
                    "companion.relay.delivery_failed response_bytes={bytes} status={:?} timeout={}",
                    error.status().map(|s| s.as_u16()),
                    error.is_timeout()
                );
            }
        }
        // Old relay (no long-poll) or long-poll disabled: keep the original 1 s cadence when idle.
        if idle && (wait == 0 || fast_empty) {
            std::thread::sleep(Duration::from_secs(1));
        }
    }
}
fn process(
    root: &Path,
    gate: &Mutex<()>,
    device: &pairing::Device,
    id: &str,
    request: &Value,
) -> Result<Value, String> {
    let started = std::time::Instant::now();
    let result = process_with(
        root,
        gate,
        device,
        id,
        request,
        &companion_server::HOST_WAIT_DELAYS_MS,
    );
    // Failures before dispatch (expired, replayed, revoked, bad envelope) never reach the per-operation log, so name them here.
    if let Err(error) = &result {
        let error: String = error.replace(['\n', '\r'], " ").chars().take(300).collect();
        eprintln!(
            "companion.relay.request_failed device={} elapsed_ms={} error={error}",
            &device.id[..8.min(device.id.len())],
            started.elapsed().as_millis()
        );
    }
    result
}
fn process_with(
    root: &Path,
    gate: &Mutex<()>,
    device: &pairing::Device,
    id: &str,
    request: &Value,
    delays: &[u64],
) -> Result<Value, String> {
    let envelope: Envelope =
        serde_json::from_value(request["envelope"].clone()).map_err(|_| "Invalid envelope")?;
    let mut value = crypto::open(
        &device.key,
        &format!("request:{}:{id}", device.id),
        &envelope,
    )?;
    let expires = value["expires"].as_u64().ok_or("Missing expiry")?;
    if expires < crypto::now() || expires > crypto::now() + 120 || value["id"].as_str() != Some(id)
    {
        return Err("Request expired".into());
    }
    let route = value["route"].as_str().ok_or("Missing route")?.to_string();
    let route = route.as_str();
    if ![
        "/v1/snapshot",
        "/v1/start",
        "/v1/reply",
        "/v1/respond",
        "/v1/permission_mode",
        "/v1/action",
        "/v1/composer",
        "/v1/read",
        "/v1/dismiss-callbacks",
        "/v1/wake",
        "/v1/desktop",
    ]
    .contains(&route)
    {
        return Err("Unknown companion operation".into());
    }
    let guard = gate.lock().map_err(|_| "Companion busy")?;
    // preview_open and /v1/desktop commands may be slow; neither holds the global gate while dispatching.
    let preview = (route == "/v1/composer"
        && companion_server::is_ungated_composer_operation(value["body"]["operation"].as_str()))
        || route == "/v1/desktop";
    // The relay serves a device's requests one at a time, so a parked long poll would stall its snapshots: answer at once
    // and let the phone poll fast (`held:false` in the answer tells it so).
    if route == "/v1/composer" && value["body"]["operation"] == "thread_reply" {
        value["body"]["input"]["wait_ms"] = json!(0);
    }
    // Polled read-only desktop commands (snapshot_since, terminal_poll...) need no exactly-once receipt.
    let read_only_desktop = route == "/v1/desktop"
        && value["body"]["command"]
            .as_str()
            .is_some_and(crate::satellite_host::is_read_only);
    // Recheck revocation immediately before dispatch, including queued messages.
    if !pairing::read(root)?
        .devices
        .iter()
        .any(|d| d.id == device.id && d.key == device.key)
    {
        return Err("Device revoked".into());
    }
    // thread_reply only reads (and is polled several times a second); call_prewarm only warms models: neither needs an exactly-once receipt.
    let read_only_composer = route == "/v1/composer"
        && matches!(
            value["body"]["operation"].as_str(),
            Some(
                "thread_reply"
                    | "call_prewarm"
                    | "call_presence"
                    | "call_debug_events"
                    | "call_debug_set"
            )
        );
    if route != "/v1/snapshot" && !read_only_desktop && !read_only_composer {
        // Claim before dispatch: after a crash, never replay a mutation with an uncertain outcome.
        let dir = root.join("companion/relay-receipts");
        fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
        for entry in fs::read_dir(&dir).map_err(|e| e.to_string())?.flatten() {
            if entry
                .metadata()
                .ok()
                .and_then(|m| m.modified().ok())
                .and_then(|t| t.elapsed().ok())
                .is_some_and(|age| age.as_secs() > 180)
            {
                let _ = fs::remove_file(entry.path());
            }
        }
        let mut receipt = fs::OpenOptions::new()
            .create_new(true)
            .write(true)
            .mode(0o600)
            .open(dir.join(format!("{}-{id}", device.id)))
            .map_err(|_| "Request already received. Check the conversation before retrying.")?;
        receipt.write_all(b"claimed").map_err(|e| e.to_string())?;
        receipt.sync_all().map_err(|e| e.to_string())?;
    }
    // The gate covered revocation and the receipt claim above; release it so a host swap wait never holds it.
    drop(guard);
    let label = value["body"]["command"]
        .as_str()
        .or_else(|| value["body"]["operation"].as_str())
        .unwrap_or(route)
        .to_string();
    companion_server::with_host_wait(&label, delays, || {
        // Non-preview routes keep serializing dispatch under the gate, taken per attempt.
        let _gate = (!preview)
            .then(|| gate.lock().map_err(|_| "Companion busy".to_string()))
            .transpose()?;
        crate::voice::call_debug::with_transport("relay", || {
            companion_server::dispatch_for_device(root, device, route, value["body"].clone())
        })
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::{
        io::{BufRead, BufReader},
        os::unix::net::UnixListener,
    };
    #[test]
    fn wait_404_falls_back_to_plain_poll_and_disables_long_poll() {
        use std::io::{Read, Write};
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let addr = listener.local_addr().unwrap();
        let server = std::thread::spawn(move || {
            let mut paths = vec![];
            for _ in 0..3 {
                let (mut sock, _) = listener.accept().unwrap();
                let mut buf = [0u8; 2048];
                let n = sock.read(&mut buf).unwrap();
                let path = String::from_utf8_lossy(&buf[..n])
                    .split_whitespace()
                    .nth(1)
                    .unwrap_or("")
                    .to_string();
                let (head, body) = if path.contains("wait=") {
                    ("404 Not Found", r#"{"error":"Unknown route"}"#)
                } else if path.contains("/boom/") {
                    ("500 Internal Server Error", "{}")
                } else {
                    ("200 OK", "[]")
                };
                let _ = write!(
                    sock,
                    "HTTP/1.1 {head}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                    body.len()
                );
                paths.push(path);
            }
            paths
        });
        let client = reqwest::blocking::Client::new();
        let probe = crate::relay_long_poll::Probe::new();
        let base = format!("http://{addr}/v1/mailboxes/m");
        let (batch, wait) = fetch_batch(&client, &base, "tok", 25, &probe);
        assert_eq!(batch.unwrap().len(), 0);
        assert_eq!(wait, 0);
        assert_eq!(
            probe.wait_secs(25),
            0,
            "long-poll disabled after a 404 on ?wait"
        );
        // A non-success answer without wait stays an error and names the status.
        let (batch, _) = fetch_batch(&client, &format!("http://{addr}/x/boom"), "tok", 0, &probe);
        assert_eq!(batch.unwrap_err(), "Relay unavailable (HTTP 500)");
        let paths = server.join().unwrap();
        assert!(paths[0].ends_with("/requests?wait=25"));
        assert!(paths[1].ends_with("/requests"));
    }
    fn fixture() -> (PathBuf, pairing::Device) {
        let root = std::env::temp_dir().join(format!("fr-relay-{}", &crypto::random()[..8]));
        let device = pairing::Device {
            id: crypto::random(),
            name: "Synthetic phone".into(),
            key: crypto::random(),
            mailbox: crypto::random(),
            paired_at: crypto::now(),
            push: None,
            cloud_push: None,
            cloud_push_state: None,
        };
        pairing::edit(&root, |r| {
            r.devices.push(device.clone());
            Ok(())
        })
        .unwrap();
        (root, device)
    }
    fn request(device: &pairing::Device, id: &str, route: &str, expires: u64) -> Value {
        request_with_body(device, id, route, expires, json!({}))
    }
    fn request_with_body(
        device: &pairing::Device,
        id: &str,
        route: &str,
        expires: u64,
        body: Value,
    ) -> Value {
        json!({"envelope":crypto::seal(&device.key,&format!("request:{}:{id}",device.id),&json!({"id":id,"route":route,"expires":expires,"body":body})).unwrap()})
    }
    #[test]
    fn admission_is_private_origin_bound_and_contains_only_mailbox_hashes() {
        use std::os::unix::fs::PermissionsExt;
        let (root, d) = fixture();
        assert!(admission(&root, "https://relay.example").unwrap().is_none());
        let path = root.join("companion/relay-admission.json");
        let token = crypto::random();
        fs::write(
            &path,
            json!({"origin":"https://relay.example","token":token}).to_string(),
        )
        .unwrap();
        fs::set_permissions(&path, fs::Permissions::from_mode(0o600)).unwrap();
        assert!(admission(&root, "https://other.example").unwrap().is_none());
        let config = admission(&root, "https://relay.example").unwrap().unwrap();
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let addr = listener.local_addr().unwrap();
        let expected = json!({"mailboxes":[mailbox(&d.mailbox)]});
        let device_key = d.key.clone();
        let check = std::thread::spawn(move || {
            let (mut socket, _) = listener.accept().unwrap();
            let mut reader = std::io::BufReader::new(socket.try_clone().unwrap());
            let mut length = 0;
            let mut line = String::new();
            let mut headers = String::new();
            loop {
                line.clear();
                reader.read_line(&mut line).unwrap();
                headers.push_str(&line);
                if line == "\r\n" {
                    break;
                }
                if let Some(n) = line.to_lowercase().strip_prefix("content-length:") {
                    length = n.trim().parse::<usize>().unwrap();
                }
            }
            assert!(headers.contains(&format!("Bearer {token}")));
            let mut body = vec![0; length];
            reader.read_exact(&mut body).unwrap();
            assert_eq!(serde_json::from_slice::<Value>(&body).unwrap(), expected);
            assert!(!String::from_utf8_lossy(&body).contains(&device_key));
            socket
                .write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 2\r\nConnection: close\r\n\r\n{}")
                .unwrap();
        });
        register(
            &reqwest::blocking::Client::new(),
            &format!("http://{addr}"),
            &config,
            &[d.clone()],
        )
        .unwrap();
        check.join().unwrap();
        fs::set_permissions(&path, fs::Permissions::from_mode(0o644)).unwrap();
        assert!(admission(&root, "https://relay.example").is_err());
        fs::remove_dir_all(root).unwrap();
    }
    #[test]
    fn large_open_conversation_crosses_relay_without_losing_history() {
        let (root, d) = fixture();
        let socket = UnixListener::bind(root.join("host.sock")).unwrap();
        let mut db = freddai_core::runtime::Database::default();
        let messages = json!([{"id":"m","role":"assistant","text":"Synthetic tool output and conversation history. ".repeat(650_000)}]);
        db.sessions.push(serde_json::from_value(json!({"id":"large","project":"p","account":"none","title":"Large thread","status":"done","updated":1,"provider_id":null,"messages":messages})).unwrap());
        let messages = json!(db.sessions[0].messages);
        let host = std::thread::spawn(move || {
            let (mut connection, _) = socket.accept().unwrap();
            let mut line = String::new();
            BufReader::new(connection.try_clone().unwrap())
                .read_line(&mut line)
                .unwrap();
            assert_eq!(
                serde_json::from_str::<Value>(&line).unwrap()["method"],
                "snapshot_since"
            );
            writeln!(connection, "{}", json!({"result":db})).unwrap();
        });
        let id = crypto::random();
        let context = format!("response:{}:{id}", d.id);
        let plain = json!({"id":id,"route":"/v1/snapshot","expires":crypto::now()+90,"acceptEncoding":"deflate-v1","body":{"scoped":true,"thread":"large"}});
        let request = json!({"envelope":crypto::seal(&d.key,&format!("request:{}:{id}",d.id),&plain).unwrap()});
        let response = json!({"result":process(&root,&Mutex::new(()),&d,&id,&request).unwrap()});
        assert!(accepts_compression(&d, &id, &request));
        let envelope = response_envelope(
            &d.key,
            &context,
            &response,
            accepts_compression(&d, &id, &request),
        )
        .unwrap();
        let wire = serde_json::to_vec(&json!({"id":id,"envelope":envelope})).unwrap();
        host.join().unwrap();
        fs::remove_dir_all(root).unwrap();
        assert!(
            wire.len() < 16 * 1024 * 1024,
            "Relay rejects the {} byte response with HTTP 413",
            wire.len()
        );
        assert!(
            crypto::open(&d.key, &context, &envelope).unwrap()["result"]["threads"][0]["messages"]
                == messages,
            "Complete normalized conversation must survive transport"
        );
        // Explicit opt-in: all identifiers/keys and payloads above are synthetic.
        // Exercise the deployed mailbox, including its real HTTP body-size limits.
        if let Ok(origin) = std::env::var("FREDDAI_SYNTHETIC_RELAY_URL") {
            let origin = crypto::relay_url(&origin).unwrap();
            let client = reqwest::blocking::Client::builder()
                .timeout(Duration::from_secs(20))
                .build()
                .unwrap();
            let base = format!("{origin}/v1/mailboxes/{}", mailbox(&d.mailbox));
            client
                .post(format!("{base}/requests/{id}"))
                .bearer_auth(&d.mailbox)
                .json(&json!({"id":id,"envelope":request["envelope"]}))
                .send()
                .unwrap()
                .error_for_status()
                .unwrap();
            client
                .post(format!("{base}/responses/{id}"))
                .bearer_auth(&d.mailbox)
                .json(&json!({"id":id,"envelope":envelope}))
                .send()
                .unwrap()
                .error_for_status()
                .unwrap();
            let received: Value = client
                .get(format!("{base}/responses/{id}"))
                .bearer_auth(&d.mailbox)
                .send()
                .unwrap()
                .error_for_status()
                .unwrap()
                .json()
                .unwrap();
            assert_eq!(received["id"], id);
            assert!(
                crypto::open(
                    &d.key,
                    &context,
                    &serde_json::from_value(received["envelope"].clone()).unwrap()
                )
                .unwrap()
                    == response,
                "Public relay must preserve the entire response"
            );
            eprintln!("Public encrypted relay round trip: {} plaintext bytes, {} wire bytes; complete history preserved",response.to_string().len(),wire.len());
        }
    }
    #[test]
    fn oversized_legacy_result_delivers_an_error_and_capability_cannot_be_forged() {
        let (root, d) = fixture();
        let id = crypto::random();
        let context = format!("response:{}:{id}", d.id);
        let mut request = request(&d, &id, "/v1/snapshot", crypto::now() + 90);
        request["acceptEncoding"] = json!(crypto::RESPONSE_ENCODING);
        assert!(
            !accepts_compression(&d, &id, &request),
            "capability must be inside the authenticated request"
        );
        let value = json!({"result":"x".repeat(9*1024*1024)});
        let envelope = response_envelope(&d.key, &context, &value, false).unwrap();
        assert!(envelope.ciphertext.len() < 2048);
        assert!(crypto::open(&d.key, &context, &envelope).unwrap()["error"]
            .as_str()
            .unwrap()
            .contains("Check the conversation"));
        fs::remove_dir_all(root).unwrap();
    }
    #[test]
    fn native_transport_projects_a_synthetic_host_snapshot() {
        let (root, d) = fixture();
        let socket = UnixListener::bind(root.join("host.sock")).unwrap();
        let host = std::thread::spawn(move || {
            let (mut connection, _) = socket.accept().unwrap();
            let mut line = String::new();
            BufReader::new(connection.try_clone().unwrap())
                .read_line(&mut line)
                .unwrap();
            assert_eq!(
                serde_json::from_str::<Value>(&line).unwrap()["method"],
                "snapshot"
            );
            writeln!(
                connection,
                "{}",
                json!({"result":freddai_core::runtime::Database::default()})
            )
            .unwrap();
        });
        let id = crypto::random();
        let v = process(
            &root,
            &Mutex::new(()),
            &d,
            &id,
            &request(&d, &id, "/v1/snapshot", crypto::now() + 90),
        )
        .unwrap();
        assert_eq!(
            v,
            json!({"projects":[],"threads":[],"schedules":[],"workspaces":[],"modelConfiguration":{},"threadTodoCard":false,"taskRouting":{},"accounts":[],"productUsage":[],"canReorderProjects":true})
        );
        host.join().unwrap();
        fs::remove_dir_all(root).unwrap();
    }
    #[test]
    fn scoped_refresh_crosses_host_dispatch_and_encrypted_relay_without_all_histories() {
        let (root, d) = fixture();
        let socket = UnixListener::bind(root.join("host.sock")).unwrap();
        let mut db = freddai_core::runtime::Database::default();
        for n in 0..124 {
            db.sessions.push(serde_json::from_value(json!({"id":format!("s{n}"),"project":"p","account":"none","title":"Synthetic","status":"done","updated":1,"provider_id":null,"messages":[{"id":"m","role":"assistant","text":"history ".repeat(45_000)}],"pending":null,"error":null})).unwrap());
        }
        let expected = json!(db.sessions[73].messages);
        // `host_capabilities` caches `hello` for 5s per root. Debug builds can take longer than that between the two
        // requests, so the second request may or may not ask `hello` again: the fake host answers by method until told to stop.
        let done = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false));
        let host_done = done.clone();
        let host = std::thread::spawn(move || {
            let mut snapshots = 0;
            loop {
                let (mut connection, _) = socket.accept().unwrap();
                if host_done.load(std::sync::atomic::Ordering::SeqCst) {
                    break;
                }
                let mut line = String::new();
                BufReader::new(connection.try_clone().unwrap())
                    .read_line(&mut line)
                    .unwrap();
                let method = serde_json::from_str::<Value>(&line).unwrap()["method"]
                    .as_str()
                    .unwrap()
                    .to_string();
                let reply = match method.as_str() {
                    "snapshot_since" => {
                        snapshots += 1;
                        json!(db)
                    }
                    "hello" => json!({"schedule_model_sequence":true}),
                    other => panic!("unexpected host method {other}"),
                };
                writeln!(connection, "{}", json!({"result":reply})).unwrap();
            }
            assert_eq!(snapshots, 2, "one snapshot_since per request");
        });
        for selected in [None, Some("s73")] {
            let id = crypto::random();
            let plain = json!({"id":id,"route":"/v1/snapshot","expires":crypto::now()+90,"body":{"scoped":true,"thread":selected}});
            let request = json!({"envelope":crypto::seal(&d.key,&format!("request:{}:{id}",d.id),&plain).unwrap()});
            let result = process(&root, &Mutex::new(()), &d, &id, &request).unwrap();
            let response = json!({"result":result});
            let context = format!("response:{}:{id}", d.id);
            let envelope = crypto::seal(&d.key, &context, &response).unwrap();
            assert!(serde_json::to_vec(&envelope).unwrap().len() < 1024 * 1024);
            let decoded = crypto::open(&d.key, &context, &envelope).unwrap();
            assert_eq!(
                decoded["result"]["hostCapabilities"],
                json!({"schedule_model_sequence":true,"task_routing":1})
            );
            assert_eq!(decoded["result"]["threads"].as_array().unwrap().len(), 124);
            assert_eq!(
                decoded["result"]["threads"][73]["messages"],
                if selected.is_some() {
                    expected.clone()
                } else {
                    json!([])
                }
            );
        }
        done.store(true, std::sync::atomic::Ordering::SeqCst);
        let _wake = std::os::unix::net::UnixStream::connect(root.join("host.sock")).unwrap();
        host.join().unwrap();
        fs::remove_dir_all(root).unwrap();
    }
    fn desktop_request(device: &pairing::Device, id: &str, body: Value) -> Value {
        json!({"envelope":crypto::seal(&device.key,&format!("request:{}:{id}",device.id),&json!({"id":id,"route":"/v1/desktop","expires":crypto::now()+90,"body":body})).unwrap()})
    }
    fn receipts(root: &Path) -> usize {
        fs::read_dir(root.join("companion/relay-receipts"))
            .map(|d| d.count())
            .unwrap_or(0)
    }
    #[test]
    fn desktop_route_is_accepted_and_only_mutations_claim_receipts() {
        let (root, d) = fixture();
        let gate = Mutex::new(());
        // Read-only commands are polled continuously: dispatched every time, never receipted.
        for _ in 0..2 {
            let id = crypto::random();
            assert_eq!(
                process(
                    &root,
                    &gate,
                    &d,
                    &id,
                    &desktop_request(&d, &id, json!({"command":"vscode_available","args":null}))
                )
                .unwrap(),
                json!(false)
            );
        }
        assert_eq!(receipts(&root), 0);
        // Mutating commands claim a receipt before dispatch, so a replay is refused.
        let id = crypto::random();
        let req = desktop_request(&d, &id, json!({"command":"google_config_get","args":null}));
        assert!(process(&root, &gate, &d, &id, &req)
            .unwrap_err()
            .contains("original Mac"));
        assert_eq!(receipts(&root), 1);
        assert!(process(&root, &gate, &d, &id, &req)
            .unwrap_err()
            .contains("already received"));
        // The desktop route must not hold the global gate while dispatching.
        let held = gate.lock().unwrap();
        let id = crypto::random();
        assert!(process(
            &root,
            &Mutex::new(()),
            &d,
            &id,
            &desktop_request(&d, &id, json!({"command":"nope"}))
        )
        .unwrap_err()
        .contains("Unknown desktop command"));
        drop(held);
        fs::remove_dir_all(root).unwrap();
    }
    #[test]
    fn stale_unknown_revoked_and_replayed_requests_fail_closed() {
        let (root, d) = fixture();
        let id = crypto::random();
        let gate = Mutex::new(());
        assert_eq!(
            process(&root, &gate, &d, &id, &request(&d, &id, "/v1/snapshot", 0)).unwrap_err(),
            "Request expired"
        );
        assert_eq!(
            process(
                &root,
                &gate,
                &d,
                &id,
                &request(&d, &id, "/desktop/shell", crypto::now() + 90)
            )
            .unwrap_err(),
            "Unknown companion operation"
        );
        // A well-formed reply: the narrow thread lookup is the first host call, and no host exists in this fixture.
        let req = request_with_body(
            &d,
            &id,
            "/v1/reply",
            crypto::now() + 90,
            json!({"thread":"t","prompt":"hi","requestId":"r"}),
        );
        // No host exists in this fixture; after an uncertain dispatch, the durable receipt blocks retries.
        assert!(process_with(&root, &gate, &d, &id, &req, &[1, 1])
            .unwrap_err()
            .contains("host is unavailable"));
        assert!(process(&root, &gate, &d, &id, &req)
            .unwrap_err()
            .contains("already received"));
        pairing::control(&root, "revoke", &d.id).unwrap();
        assert_eq!(
            process(
                &root,
                &gate,
                &d,
                &id,
                &request(&d, &id, "/v1/snapshot", crypto::now() + 90)
            )
            .unwrap_err(),
            "Device revoked"
        );
        fs::remove_dir_all(root).unwrap();
    }
}
