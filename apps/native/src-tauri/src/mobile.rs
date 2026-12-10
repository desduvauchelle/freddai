#![cfg_attr(target_os = "macos", allow(dead_code))] // macOS only borrows the pairing/transport half (satellite_desktop); the phone runtime is unused there.
use crate::client_diag::{decode, error_chain, host_of, log_client_error, parse_body, INVALID};
use crate::companion_crypto::{self as crypto, Envelope};
use crate::companion_enrollment::Provision;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::{
    sync::{
        atomic::{AtomicBool, Ordering},
        Mutex,
    },
    time::{Duration, Instant},
};
use tauri::State;
#[derive(Clone)]
struct Connection {
    provision: Provision,
    local: reqwest::Client,
}
#[derive(Clone, Serialize, Deserialize)]
pub(crate) struct Device {
    id: String,
    key: String,
    mailbox: String,
}
#[derive(Clone, Serialize, Deserialize)]
pub(crate) struct Credential {
    #[serde(default)]
    provision: Option<Provision>,
    device: Device,
    relay: Option<String>,
    #[serde(default)]
    wake: Option<crate::wake::WakeInfo>,
}
struct Pending {
    id: String,
    claim: String,
    connection: Connection,
}
pub(crate) struct Companion {
    #[cfg(target_os = "android")]
    app: tauri::AppHandle,
    internet: reqwest::Client,
    connection: Mutex<Option<Connection>>,
    credential: Mutex<Option<Credential>>,
    pending: Mutex<Option<Pending>>,
    storage_error: Option<String>,
    relay_active: AtomicBool,
}
#[cfg(any(target_os = "ios", target_os = "macos"))]
#[cfg(target_os = "ios")]
const SERVICE: &str = "com.freddai.companion.pairing.v1";
#[cfg(target_os = "macos")]
const SERVICE: &str = "com.freddai.desktop.satellite.pairing.v1";
fn save(h: &Companion, c: Credential) -> Result<(), String> {
    let data = serde_json::to_vec(&c).map_err(|e| e.to_string())?;
    #[cfg(any(target_os = "ios", target_os = "macos"))]
    security_framework::passwords::set_generic_password(SERVICE, "device", &data)
        .map_err(|_| "Cannot save paired device in Keychain")?;
    #[cfg(target_os = "android")]
    tauri_plugin_native_shell::write_credential(
        &h.app,
        std::str::from_utf8(&data).map_err(|_| "Invalid credential encoding")?,
    )?;
    *h.credential.lock().map_err(|_| "Device storage busy")? = Some(c);
    Ok(())
}
pub(crate) fn credential(h: &Companion) -> Result<Credential, String> {
    if let Some(error) = &h.storage_error {
        return Err(error.clone());
    }
    h.credential
        .lock()
        .map_err(|_| "Device storage busy")?
        .clone()
        .ok_or_else(|| "Pair this phone in Freddai settings on your Mac.".into())
}
#[tauri::command]
fn platform() -> &'static str {
    std::env::consts::OS
}
#[tauri::command]
pub(crate) fn companion_pairing_status(h: State<'_, Companion>) -> Result<bool, String> {
    if let Some(error) = &h.storage_error {
        return Err(error.clone());
    }
    Ok(h.credential
        .lock()
        .map_err(|_| "Device storage busy")?
        .is_some())
}
async fn pairing_call(connection: &Connection, route: &str, body: Value) -> Result<Value, String> {
    let started = Instant::now();
    let response=connection.local.post(format!("{}{route}",connection.provision.endpoint)).json(&body).send().await
        .map_err(|e|{log_client_error(route,"direct",&host_of(&connection.provision.endpoint),None,"",None,None,started,&error_chain(&e),"");"Cannot reach your Mac. Pair while both devices are on the same local network with Freddai open."})?;
    decode(
        read_json(
            response,
            route,
            &host_of(&connection.provision.endpoint),
            started,
            8,
        )
        .await?,
    )
}
#[tauri::command]
pub(crate) async fn companion_pair(
    h: State<'_, Companion>,
    code: String,
    name: String,
    setup: Option<String>,
) -> Result<(), String> {
    let provision = match setup.filter(|s| !s.trim().is_empty()) {
        Some(text) => Provision::parse(&text)?,
        None => saved_provision(&h)?.ok_or("Paste the Mac setup from Freddai settings")?,
    };
    let connection = Connection {
        local: provision.client()?,
        provision,
    };
    if code.len() != 6 || !code.bytes().all(|b| b.is_ascii_digit()) {
        return Err("Enter the six-digit code displayed on your Mac".into());
    }
    let claim = crypto::random();
    let response = pairing_call(
        &connection,
        "/v1/pair/request",
        json!({"code":code,"claim":claim,"name":name}),
    )
    .await?;
    let id = response["id"]
        .as_str()
        .ok_or("Invalid pairing request")?
        .to_string();
    *h.pending.lock().map_err(|_| "Pairing busy")? = Some(Pending {
        id,
        claim,
        connection,
    });
    Ok(())
}
#[tauri::command]
pub(crate) async fn companion_pair_claim(h: State<'_, Companion>) -> Result<bool, String> {
    let (body, connection) = {
        let p = h.pending.lock().map_err(|_| "Pairing busy")?;
        let p = p.as_ref().ok_or("Enter a new code from your Mac")?;
        (json!({"id":p.id,"claim":p.claim}), p.connection.clone())
    };
    let result = pairing_call(&connection, "/v1/pair/claim", body).await?;
    if result["waiting"] == true {
        return Ok(false);
    }
    let mut c: Credential =
        serde_json::from_value(result).map_err(|_| "Invalid pairing credentials")?;
    if c.device.key.len() != 64 || c.device.mailbox.len() != 64 || c.device.id.len() != 64 {
        return Err("Invalid pairing credentials".into());
    }
    if let Some(url) = &c.relay {
        crypto::relay_url(url)?;
    }
    c.provision = Some(connection.provision);
    save(&h, c)?;
    *h.pending.lock().map_err(|_| "Pairing busy")? = None;
    Ok(true)
}
/// Reads the whole body first (so it can be reported), then parses it. Every failure is logged as `companion.client.error`.
async fn read_json(
    response: reqwest::Response,
    op: &str,
    host: &str,
    started: Instant,
    limit_secs: u64,
) -> Result<Value, String> {
    let status = response.status().as_u16();
    let ct = response
        .headers()
        .get(reqwest::header::CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .unwrap_or("")
        .to_string();
    let declared = response.content_length();
    let bytes = match response.bytes().await {
        Ok(b) => b,
        Err(e) => {
            let message = if e.is_timeout() {
                format!("{INVALID}: response timed out after {limit_secs}s")
            } else {
                format!("{INVALID}: body cut off (read failed)")
            };
            log_client_error(
                op,
                "direct",
                host,
                Some(status),
                &ct,
                declared,
                None,
                started,
                &error_chain(&e),
                "",
            );
            return Err(message);
        }
    };
    parse_body(status, &ct, declared, &bytes).map_err(|(message, detail)| {
        log_client_error(
            op,
            "direct",
            host,
            Some(status),
            &ct,
            declared,
            Some(bytes.len()),
            started,
            &format!("{message}; {detail}"),
            &String::from_utf8_lossy(&bytes),
        );
        message
    })
}
async fn remember_relay(h: &Companion, mut c: Credential, value: &Value) -> Result<Value, String> {
    if value.get("relay").is_some() {
        let relay = value["relay"].as_str().map(crypto::relay_url).transpose()?;
        if c.relay != relay {
            c.relay = relay;
            save(h, c)?;
        }
    }
    decode(value.clone())
}
async fn remote(
    h: &Companion,
    c: &Credential,
    route: &str,
    body: Value,
    polls: u32,
) -> Result<Value, String> {
    let started = Instant::now();
    let result = remote_inner(h, c, route, body, polls).await;
    if let Err(e) = &result {
        log_client_error(
            route,
            "relay",
            &c.relay
                .as_deref()
                .map(host_of)
                .unwrap_or_else(|| "none".into()),
            None,
            "",
            None,
            None,
            started,
            e,
            "",
        );
    }
    result
}
static RELAY_PROBE: crate::relay_long_poll::Probe = crate::relay_long_poll::Probe::new();
async fn remote_inner(
    h: &Companion,
    c: &Credential,
    route: &str,
    body: Value,
    polls: u32,
) -> Result<Value, String> {
    use sha2::{Digest, Sha256};
    let url = crypto::relay_url(c.relay.as_deref().ok_or(
        "Mac unreachable. Configure a relay in Mac settings for access outside your local network.",
    )?)?;
    let id = crypto::random();
    let mailbox = hex::encode(Sha256::digest(c.device.mailbox.as_bytes()));
    let base = format!("{url}/v1/mailboxes/{mailbox}");
    let request = json!({"id":id,"route":route,"body":body,"expires":crypto::now()+90,"acceptEncoding":crypto::RESPONSE_ENCODING});
    let envelope = crypto::seal(
        &c.device.key,
        &format!("request:{}:{id}", c.device.id),
        &request,
    )?;
    h.internet
        .post(format!("{base}/requests/{id}"))
        .bearer_auth(&c.device.mailbox)
        .json(&json!({"id":id,"envelope":envelope}))
        .send()
        .await
        .and_then(|r| r.error_for_status())
        .map_err(|_| "Relay unavailable. Check your internet connection.")?;
    // `polls` is the budget in seconds. Each poll asks the relay to hold the request (long-poll);
    // an old relay answers 202 immediately and we keep the previous 1 s cadence.
    let deadline = Instant::now() + Duration::from_secs(polls as u64);
    while let Some(left) = deadline
        .checked_duration_since(Instant::now())
        .filter(|d| !d.is_zero())
    {
        let wait =
            RELAY_PROBE.wait_secs(left.as_secs().clamp(1, crate::relay_long_poll::WAIT_SECS));
        let started = Instant::now();
        let mut request = h
            .internet
            .get(if wait > 0 {
                format!("{base}/responses/{id}?wait={wait}")
            } else {
                format!("{base}/responses/{id}")
            })
            .bearer_auth(&c.device.mailbox);
        if wait > 0 {
            request = request.timeout(Duration::from_secs(wait + 15));
        }
        let response = request
            .send()
            .await
            .map_err(|_| "Connection interrupted. Check the conversation before retrying.")?;
        if response.status() == reqwest::StatusCode::OK {
            let value: Value = crypto::read_relay_response(response).await?;
            if value["id"].as_str() != Some(&id) {
                return Err("Invalid relay response".into());
            }
            let envelope: Envelope = serde_json::from_value(value["envelope"].clone())
                .map_err(|_| "Invalid relay response")?;
            let plain = crypto::open(
                &c.device.key,
                &format!("response:{}:{id}", c.device.id),
                &envelope,
            )?;
            return remember_relay(h, c.clone(), &plain).await;
        }
        if response.status() != reqwest::StatusCode::ACCEPTED {
            return Err("Relay unavailable".into());
        }
        if wait < 4 || RELAY_PROBE.observe("phone", wait, started.elapsed(), true) {
            tokio::time::sleep(Duration::from_secs(1)).await;
        }
    }
    Err("Your Mac did not respond through the relay in time. The connection may be interrupted. Keep Freddai running on your Mac; reconnection is automatic.".into())
}
pub(crate) async fn call(h: &Companion, route: &str, body: Value) -> Result<Value, String> {
    call_slow(h, route, body, None, 40).await
}
/// Like `call`, with a longer local-network timeout and more relay polls for operations the Mac takes seconds to answer (dictation).
pub(crate) async fn call_slow(
    h: &Companion,
    route: &str,
    body: Value,
    local_timeout: Option<Duration>,
    polls: u32,
) -> Result<Value, String> {
    let c = credential(h)?;
    if route != "/v1/snapshot" && h.relay_active.load(Ordering::Relaxed) {
        return remote(h, &c, route, body, polls).await;
    }
    let provision = c
        .provision
        .clone()
        .or(legacy_provision())
        .ok_or("Pair this phone again using Mac setup")?;
    let connection = {
        let mut cached = h.connection.lock().map_err(|_| "Mac connection busy")?;
        if cached.as_ref().is_none_or(|c| c.provision != provision) {
            *cached = Some(Connection {
                local: provision.client()?,
                provision,
            });
        }
        cached.as_ref().ok_or("Mac connection unavailable")?.clone()
    };
    let mut request = connection
        .local
        .post(format!("{}{route}", connection.provision.endpoint))
        .bearer_auth(&c.device.key)
        .json(&body);
    if let Some(t) = local_timeout {
        request = request.timeout(t);
    }
    let started = Instant::now();
    let host = host_of(&connection.provision.endpoint);
    let limit = local_timeout.map(|t| t.as_secs()).unwrap_or(8);
    let response = request.send().await;
    match response {
        Ok(response) => {
            let status = response.status().as_u16();
            let ct = response
                .headers()
                .get(reqwest::header::CONTENT_TYPE)
                .and_then(|v| v.to_str().ok())
                .unwrap_or("")
                .to_string();
            let result = match read_json(response, route, &host, started, limit).await {
                Ok(value) => remember_relay(h, c.clone(), &value).await,
                Err(error) => Err(error),
            };
            if let Err(error) = &result {
                if crate::client_diag::retry_snapshot_via_relay(route, c.relay.is_some(), error) {
                    log_client_error(
                        route,
                        "direct",
                        &host,
                        Some(status),
                        &ct,
                        None,
                        None,
                        started,
                        &format!("snapshot recovery via relay: {error}"),
                        "",
                    );
                    let recovered = remote(h, &c, route, body, polls).await;
                    if recovered.is_ok() {
                        h.relay_active.store(true, Ordering::Relaxed);
                        eprintln!(
                            "companion.client.recovered transport=relay op={route} elapsed_ms={}",
                            started.elapsed().as_millis()
                        );
                    }
                    return recovered;
                }
            } else {
                h.relay_active.store(false, Ordering::Relaxed);
            }
            result
        }
        Err(error) if error.is_connect() || route == "/v1/snapshot" => {
            log_client_error(
                route,
                "direct",
                &host,
                None,
                "",
                None,
                None,
                started,
                &format!("falling back to relay: {}", error_chain(&error)),
                "",
            );
            h.relay_active.store(true, Ordering::Relaxed);
            remote(h, &c, route, body, polls).await
        }
        Err(error) => {
            log_client_error(
                route,
                "direct",
                &host,
                None,
                "",
                None,
                None,
                started,
                &error_chain(&error),
                "",
            );
            Err(
                "Connection interrupted. Check the conversation before retrying your message."
                    .into(),
            )
        }
    }
}
#[tauri::command]
pub(crate) async fn companion_snapshot(
    h: State<'_, Companion>,
    thread: Option<String>,
) -> Result<Value, String> {
    // A bounded read-only refresh: relay polling must not leave initial sync spinning for minutes.
    tokio::time::timeout(
        Duration::from_secs(20),
        call(
            &h,
            "/v1/snapshot",
            json!({"scoped":true,"paged":true,"thread":thread}),
        ),
    )
    .await
    .map_err(|_| "Connection check timed out. Retrying your Mac connection.".to_string())?
}
#[tauri::command]
async fn companion_start(
    h: State<'_, Companion>,
    project: String,
    prompt: String,
    request_id: String,
    options: Option<Value>,
    assistant: Option<String>,
) -> Result<Value, String> {
    call_slow(&h,"/v1/start",json!({"project":project,"assistant":assistant,"prompt":prompt,"requestId":request_id,"options":options}),Some(Duration::from_secs(20)),20).await
}
#[tauri::command]
async fn companion_reply(
    h: State<'_, Companion>,
    thread: String,
    prompt: String,
    request_id: String,
    options: Option<Value>,
) -> Result<Value, String> {
    call_slow(
        &h,
        "/v1/reply",
        json!({"thread":thread,"prompt":prompt,"requestId":request_id,"options":options}),
        Some(Duration::from_secs(20)),
        20,
    )
    .await
}
#[tauri::command]
pub(crate) async fn companion_composer(
    h: State<'_, Companion>,
    operation: String,
    input: Value,
) -> Result<Value, String> {
    crate::companion_operations::validate(&operation)?;
    if operation == "transcribe" {
        return call_slow(
            &h,
            "/v1/composer",
            json!({"operation":operation,"input":input}),
            Some(Duration::from_secs(150)),
            150,
        )
        .await;
    }
    // Host speech synthesis: a cold start loads the model (up to 60 s) before generating, so allow 90 s on the LAN and 90 relay polls.
    if operation == "local_speech" {
        return call_slow(
            &h,
            "/v1/composer",
            json!({"operation":operation,"input":input}),
            Some(Duration::from_secs(90)),
            90,
        )
        .await;
    }
    // The Mac's incremental mail sync takes up to 40 seconds.
    if operation == "scout_sync_now" {
        return call_slow(
            &h,
            "/v1/composer",
            json!({"operation":operation,"input":input}),
            Some(Duration::from_secs(70)),
            70,
        )
        .await;
    }
    call(
        &h,
        "/v1/composer",
        json!({"operation":operation,"input":input}),
    )
    .await
}
const UPLOAD_LIMIT: u64 = 25 * 1024 * 1024;
/// Uploads a file the native composer copied into `<tmp>/freddai-attachments`, using the same begin/chunk/finish flow as the web picker.
/// Only the path crosses the WebView bridge; the bytes are read here so large photos never pass through JS.
#[tauri::command]
pub(crate) async fn companion_upload_path(
    h: State<'_, Companion>,
    path: String,
    name: String,
    mime: Option<String>,
    progress: tauri::ipc::Channel<u32>,
) -> Result<Value, String> {
    let _ = mime; // The Mac derives the MIME type from the finished upload.
    #[cfg(any(target_os = "ios", target_os = "macos"))]
    let cache = std::env::temp_dir();
    #[cfg(target_os = "android")]
    let cache = {
        use tauri::Manager;
        h.app
            .path()
            .app_cache_dir()
            .map_err(|_| "Cannot locate attachment folder")?
    };
    let root = std::fs::canonicalize(cache.join("freddai-attachments"))
        .map_err(|_| "Attachment is no longer available. Remove it and attach it again.")?;
    let file = std::fs::canonicalize(&path)
        .map_err(|_| "Attachment is no longer available. Remove it and attach it again.")?;
    if !file.starts_with(&root) {
        return Err("Attachment must come from the Freddai attachment folder.".into());
    }
    upload_with_progress(&h, &file, &name, Some(&progress)).await
}
/// Uploads any readable local file (<=25 MB) through the begin/chunk/finish flow; the Mac imports it as an attachment.
pub(crate) async fn upload_file(
    h: &Companion,
    file: &std::path::Path,
    name: &str,
) -> Result<Value, String> {
    upload_with_progress(h, file, name, None).await
}
async fn upload_with_progress(
    h: &Companion,
    file: &std::path::Path,
    name: &str,
    progress: Option<&tauri::ipc::Channel<u32>>,
) -> Result<Value, String> {
    let size = std::fs::metadata(file)
        .map_err(|_| "Cannot read attachment")?
        .len();
    if size > UPLOAD_LIMIT {
        return Err("Each attachment must be 25 MB or smaller".into());
    }
    let bytes = tokio::fs::read(file)
        .await
        .map_err(|_| "Cannot read attachment")?;
    let upload = |input: Value| {
        call(
            h,
            "/v1/composer",
            json!({"operation":"upload","input":input}),
        )
    };
    let session = upload(json!({"action":"begin","name":name,"negotiate":true})).await?;
    let id = session.get("id").unwrap_or(&session);
    let chunk_size = session["chunkBytes"]
        .as_u64()
        .unwrap_or(24 * 1024)
        .clamp(1, 64 * 1024) as usize;
    for (index, chunk) in bytes.chunks(chunk_size).enumerate() {
        upload(
            json!({"action":"chunk","id":id,"offset":index*chunk_size,"data":hex::encode(chunk)}),
        )
        .await?;
        if let Some(channel) = progress {
            let _ = channel.send((((index * chunk_size + chunk.len()) as u64 * 100) / size) as u32);
        }
    }
    upload(json!({"action":"finish","id":id,"size":bytes.len()})).await
}
const DICTATION_LIMIT: u64 = 10 * 1024 * 1024;
/// Uploads a dictation recording from `<tmp>/freddai-attachments` and has the Mac transcribe it. The recording is always deleted afterwards.
/// Same chunk flow as `companion_upload_path`, but ends with `transcribe` instead of `finish`.
#[tauri::command]
async fn companion_transcribe_path(
    h: State<'_, Companion>,
    path: String,
    progress: tauri::ipc::Channel<u32>,
) -> Result<Value, String> {
    #[cfg(any(target_os = "ios", target_os = "macos"))]
    let cache = std::env::temp_dir();
    #[cfg(target_os = "android")]
    let cache = {
        use tauri::Manager;
        h.app
            .path()
            .app_cache_dir()
            .map_err(|_| "Cannot locate recording folder")?
    };
    let root = std::fs::canonicalize(cache.join("freddai-attachments"))
        .map_err(|_| "The recording is no longer available.")?;
    let file = std::fs::canonicalize(&path).map_err(|_| "The recording is no longer available.")?;
    if !file.starts_with(&root) || file == root {
        return Err("Recording must come from the Freddai attachment folder.".into());
    }
    let result = transcribe_file_upload(&h, &file, &progress).await;
    // Remove the recording's own folder (it is created per recording), never the shared root.
    if let Some(dir) = file.parent().filter(|d| *d != root.as_path()) {
        let _ = std::fs::remove_dir_all(dir);
    } else {
        let _ = std::fs::remove_file(&file);
    }
    result
}
async fn transcribe_file_upload(
    h: &Companion,
    file: &std::path::Path,
    progress: &tauri::ipc::Channel<u32>,
) -> Result<Value, String> {
    let size = std::fs::metadata(file)
        .map_err(|_| "Cannot read the recording")?
        .len();
    if size == 0 {
        return Err("The recording is empty".into());
    }
    if size > DICTATION_LIMIT {
        return Err("The recording is too large (10 MB limit)".into());
    }
    let bytes = tokio::fs::read(file)
        .await
        .map_err(|_| "Cannot read the recording")?;
    let name = file
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or("dictation.m4a");
    let upload = |input: Value| {
        call(
            h,
            "/v1/composer",
            json!({"operation":"upload","input":input}),
        )
    };
    let session = upload(json!({"action":"begin","name":name,"negotiate":true})).await?;
    let id = session.get("id").unwrap_or(&session);
    let chunk_size = session["chunkBytes"]
        .as_u64()
        .unwrap_or(24 * 1024)
        .clamp(1, 64 * 1024) as usize;
    for (index, chunk) in bytes.chunks(chunk_size).enumerate() {
        upload(
            json!({"action":"chunk","id":id,"offset":index*chunk_size,"data":hex::encode(chunk)}),
        )
        .await?;
        let _ = progress.send((((index * chunk_size + chunk.len()) as u64 * 100) / size) as u32);
    }
    call_slow(
        h,
        "/v1/composer",
        json!({"operation":"transcribe","input":{"id":id,"size":bytes.len()}}),
        Some(Duration::from_secs(150)),
        150,
    )
    .await
}
const SHOW_AND_TELL_LIMIT: u64 = 400 * 1024 * 1024;
/// Raw bytes per `show_and_tell_chunk`. Direct LAN requests allow up to 256 KiB raw; the relay caps hex-encoded ciphertext at 300 KiB, so it gets smaller chunks.
const SHOW_AND_TELL_CHUNK_DIRECT: usize = 192 * 1024;
const SHOW_AND_TELL_CHUNK_RELAY: usize = 80 * 1024;
/// Folders that hold show-and-tell videos. iOS writes them to Application Support (the OS purges tmp and Caches on its own, which would lose an
/// undelivered walk); the tmp folder is still accepted for recordings made before that move. Android has no recorder, so its cache folder is only a stub.
fn show_and_tell_video_dirs(app: &tauri::AppHandle) -> Vec<std::path::PathBuf> {
    #[cfg(any(target_os = "ios", target_os = "macos"))]
    {
        let _ = app;
        // `freddai-bugwalk` is the folder name before the feature was renamed: recordings saved there by an older app version still wait to be delivered or swept.
        let mut dirs = vec![
            std::env::temp_dir().join("freddai-showandtell"),
            std::env::temp_dir().join("freddai-bugwalk"),
        ];
        if let Ok(home) = std::env::var("HOME") {
            dirs.push(
                std::path::PathBuf::from(&home)
                    .join("Library/Application Support/freddai-showandtell"),
            );
            dirs.push(
                std::path::PathBuf::from(home).join("Library/Application Support/freddai-bugwalk"),
            );
        }
        dirs
    }
    #[cfg(target_os = "android")]
    {
        use tauri::Manager;
        app.path()
            .app_cache_dir()
            .map(|d| vec![d.join("freddai-showandtell"), d.join("freddai-bugwalk")])
            .unwrap_or_default()
    }
}
/// Canonical form of `path` when it lies inside one of the show-and-tell video folders.
fn show_and_tell_video_file(app: &tauri::AppHandle, path: &str) -> Option<std::path::PathBuf> {
    let file = std::fs::canonicalize(path).ok()?;
    show_and_tell_video_dirs(app)
        .iter()
        .filter_map(|d| std::fs::canonicalize(d).ok())
        .any(|root| file.starts_with(&root) && file != root)
        .then_some(file)
}
/// Deletes one show-and-tell video (after the Mac acknowledged it, or the user discarded it). A missing file is fine.
#[tauri::command]
pub(crate) fn companion_show_and_tell_delete(
    app: tauri::AppHandle,
    path: String,
) -> Result<(), String> {
    let Some(file) = show_and_tell_video_file(&app, &path) else {
        eprintln!("companion.show_and_tell.delete_skipped path={path} reason=missing_or_outside_video_folder");
        return Ok(());
    };
    std::fs::remove_file(&file).map_err(|e| format!("Cannot delete the screen recording: {e}"))?;
    eprintln!(
        "companion.show_and_tell.file_deleted path={}",
        file.display()
    );
    Ok(())
}
/// Deletes show-and-tell files older than 24 h, except the paths in `keep` (videos still waiting to be delivered). Returns how many were deleted.
#[tauri::command]
pub(crate) fn companion_show_and_tell_cleanup(
    app: tauri::AppHandle,
    keep: Vec<String>,
) -> Result<u32, String> {
    let keep: Vec<std::path::PathBuf> = keep
        .iter()
        .filter_map(|p| std::fs::canonicalize(p).ok())
        .collect();
    let cutoff = std::time::SystemTime::now() - Duration::from_secs(24 * 3600);
    let mut deleted = 0;
    for dir in show_and_tell_video_dirs(&app) {
        let Ok(entries) = std::fs::read_dir(&dir) else {
            continue;
        };
        for entry in entries.flatten() {
            let path = entry.path();
            if std::fs::canonicalize(&path).is_ok_and(|p| keep.contains(&p)) {
                continue;
            }
            if !entry
                .metadata()
                .and_then(|m| m.modified())
                .is_ok_and(|t| t < cutoff)
            {
                continue;
            }
            match std::fs::remove_file(&path) {
                Ok(()) => deleted += 1,
                Err(e) => eprintln!(
                    "companion.show_and_tell.cleanup_delete_failed path={} error={e}",
                    path.display()
                ),
            }
        }
    }
    eprintln!(
        "companion.show_and_tell.cleanup deleted={deleted} kept={}",
        keep.len()
    );
    Ok(deleted)
}
/// Streams a screen recording the native layer wrote to the show-and-tell video folder to the Mac (begin -> chunk... -> finish).
/// With `upload_id` + `offset` (the byte count the Mac reported through `show_and_tell_upload_status`) it resumes that upload instead of beginning a new one.
/// The file is read chunk by chunk, never whole. Progress is emitted as `show-and-tell://upload` `{sent,total,uploadId}`.
#[tauri::command]
pub(crate) async fn companion_show_and_tell_send(
    app: tauri::AppHandle,
    h: State<'_, Companion>,
    path: String,
    name: String,
    device: String,
    opts: Value,
    upload_id: Option<String>,
    offset: Option<u64>,
) -> Result<Value, String> {
    use base64::Engine;
    use tauri::Emitter;
    use tokio::io::{AsyncReadExt, AsyncSeekExt};
    let gone = "The screen recording is no longer available. Record or choose it again.";
    let file = std::fs::canonicalize(&path).map_err(|_| gone)?;
    #[cfg(any(target_os = "ios", target_os = "macos"))]
    let attachments = std::fs::canonicalize(std::env::temp_dir().join("freddai-attachments")).ok();
    #[cfg(target_os = "android")]
    let attachments = {
        use tauri::Manager;
        app.path()
            .app_cache_dir()
            .ok()
            .and_then(|d| std::fs::canonicalize(d.join("freddai-attachments")).ok())
    };
    let allowed = show_and_tell_video_file(&app, &path).is_some()
        || attachments.is_some_and(|root| file.starts_with(&root) && file != root);
    if !allowed {
        return Err("Screen recording must come from the Freddai recording folder.".into());
    }
    let total = std::fs::metadata(&file)
        .map_err(|_| "Cannot read the screen recording")?
        .len();
    if total == 0 {
        return Err("The screen recording is empty".into());
    }
    if total > SHOW_AND_TELL_LIMIT {
        return Err("Screen recording is too large (max 400 MB)".into());
    }
    let device = if device.trim().is_empty() {
        "iPhone".to_string()
    } else {
        device
    };
    let op = |operation: &'static str, input: Value| {
        call(
            &h,
            "/v1/composer",
            json!({"operation":operation,"input":input}),
        )
    };
    let progress = |sent: u64, id: &Value| {
        let _ = app.emit(
            "show-and-tell://upload",
            json!({"sent":sent,"total":total,"uploadId":id}),
        );
    };
    let chunk_size = || {
        if h.relay_active.load(Ordering::Relaxed) {
            SHOW_AND_TELL_CHUNK_RELAY
        } else {
            SHOW_AND_TELL_CHUNK_DIRECT
        }
    };
    show_and_tell_upload(
        &file, total, &name, &device, &opts, upload_id, offset, chunk_size, op, progress,
    )
    .await
}
/// The transport-independent upload loop behind `companion_show_and_tell_send`. `op` sends one composer operation and returns its JSON reply;
/// `chunk_size` is asked before every chunk because the transport can flip to the relay mid-upload; `progress(sent,id)` reports acknowledged bytes.
async fn show_and_tell_upload<F, Fut>(
    file: &std::path::Path,
    total: u64,
    name: &str,
    device: &str,
    opts: &Value,
    upload_id: Option<String>,
    offset: Option<u64>,
    chunk_size: impl Fn() -> usize,
    op: F,
    progress: impl Fn(u64, &Value),
) -> Result<Value, String>
where
    F: Fn(&'static str, Value) -> Fut,
    Fut: std::future::Future<Output = Result<Value, String>>,
{
    use base64::Engine;
    use tokio::io::{AsyncReadExt, AsyncSeekExt};
    let gone = "The screen recording is no longer available. Record or choose it again.";
    let mut offset: u64 = offset.unwrap_or(0);
    if offset > total {
        return Err("The Mac holds more of this recording than the file on this phone. Start the upload again.".into());
    }
    let id: Value = match &upload_id {
        Some(id) => json!(id),
        None => {
            offset = 0;
            op(
                "show_and_tell_begin",
                json!({"name":name,"device":device,"opts":opts}),
            )
            .await?
            .get("id")
            .cloned()
            .ok_or("The Mac did not accept the screen recording")?
        }
    };
    progress(offset, &id);
    eprintln!(
        "companion.show_and_tell.upload_started resumed={} offset={offset} total={total}",
        upload_id.is_some()
    );
    let mut reader = tokio::fs::File::open(file).await.map_err(|_| gone)?;
    if offset > 0 {
        reader
            .seek(std::io::SeekFrom::Start(offset))
            .await
            .map_err(|_| "Cannot read the screen recording")?;
    }
    let mut buffer = vec![0u8; SHOW_AND_TELL_CHUNK_DIRECT.max(SHOW_AND_TELL_CHUNK_RELAY)];
    // A walk whose bytes are all on the Mac only needs `finish` (idempotent on the Mac).
    while offset < total {
        let want = std::cmp::min(chunk_size() as u64, total - offset) as usize;
        reader
            .read_exact(&mut buffer[..want])
            .await
            .map_err(|_| "Cannot read the screen recording")?;
        let data = base64::engine::general_purpose::STANDARD.encode(&buffer[..want]);
        let input = json!({"id":id,"offset":offset,"data":data});
        // The Mac treats an exact retry of the last chunk as idempotent, so one retry is safe.
        if let Err(first) = op("show_and_tell_chunk", input.clone()).await {
            eprintln!("companion.show_and_tell.chunk_retry offset={offset} error={first}");
            op("show_and_tell_chunk", input).await?;
        }
        offset += want as u64;
        progress(offset, &id);
    }
    let mut done = op("show_and_tell_finish", json!({"id":id,"size":total})).await?;
    if let Some(map) = done.as_object_mut() {
        map.insert("uploadId".into(), id.clone());
    }
    Ok(done)
}
/// How many bytes of upload `id` the Mac holds: `{id, known, received, finished}`.
#[tauri::command]
pub(crate) async fn companion_show_and_tell_upload_status(
    h: State<'_, Companion>,
    id: String,
) -> Result<Value, String> {
    call(
        &h,
        "/v1/composer",
        json!({"operation":"show_and_tell_upload_status","input":{"id":id}}),
    )
    .await
}
#[tauri::command]
pub(crate) async fn companion_show_and_tell_status(
    h: State<'_, Companion>,
    id: String,
) -> Result<Value, String> {
    call(
        &h,
        "/v1/composer",
        json!({"operation":"show_and_tell_status","input":{"id":id}}),
    )
    .await
}
/// Opens a Mac `localhost:<port>` page through the preview tunnel (docs/preview-tunnel.md). Errors are named `preview_*` strings.
#[tauri::command]
pub(crate) async fn preview_open(
    app: tauri::AppHandle,
    h: State<'_, Companion>,
    thread_id: String,
    url: String,
    start: Option<bool>,
) -> Result<Value, String> {
    let auth = || {
        let c = credential(&h)?;
        Ok(crate::preview_device::TunnelAuth {
            relay: c.relay.clone(),
            token: c.device.mailbox.clone(),
            key: c.device.key.clone(),
        })
    };
    let start = start.unwrap_or(false);
    let rpc = |mut input: Value| {
        input["start"] = json!(start);
        call(
            &h,
            "/v1/composer",
            json!({"operation":"preview_open","input":input}),
        )
    };
    crate::preview_device::open(app, thread_id, url, auth, rpc).await
}
#[tauri::command]
async fn companion_action(
    h: State<'_, Companion>,
    thread: String,
    action: String,
) -> Result<Value, String> {
    call_slow(
        &h,
        "/v1/action",
        json!({"thread":thread,"action":action}),
        Some(Duration::from_secs(20)),
        20,
    )
    .await
}
#[tauri::command]
async fn companion_mark_read(
    h: State<'_, Companion>,
    thread: String,
    at: u64,
) -> Result<Value, String> {
    call(&h, "/v1/read", json!({"thread":thread,"at":at})).await
}
#[tauri::command]
async fn companion_merge_read(h: State<'_, Companion>, cursors: Value) -> Result<Value, String> {
    call(&h, "/v1/read", json!({"cursors":cursors})).await
}
#[tauri::command]
async fn companion_set_permission_mode(
    h: State<'_, Companion>,
    thread: String,
    mode: String,
) -> Result<Value, String> {
    call_slow(
        &h,
        "/v1/permission_mode",
        json!({"thread":thread,"mode":mode}),
        Some(Duration::from_secs(20)),
        20,
    )
    .await
}
#[tauri::command]
async fn companion_respond(
    h: State<'_, Companion>,
    thread: String,
    request_id: String,
    allow: bool,
    answers: Value,
    scope: Option<String>,
) -> Result<Value, String> {
    call_slow(&h,"/v1/respond",json!({"thread":thread,"requestId":request_id,"allow":allow,"answers":answers,"scope":scope}),Some(Duration::from_secs(20)),20).await
}
/// Asks the Mac for its hardware MAC/broadcast details and keeps them (with the credential) for Wake Mac.
#[tauri::command]
pub(crate) async fn companion_wake_refresh(
    h: State<'_, Companion>,
) -> Result<crate::wake::WakeInfo, String> {
    let info = crate::wake::parse_wake_info(&call(&h, "/v1/wake", json!({})).await?)?;
    let mut c = credential(&h)?;
    if c.wake.as_ref() != Some(&info) {
        c.wake = Some(info.clone());
        save(&h, c)?;
    }
    Ok(info)
}
#[tauri::command]
pub(crate) fn companion_wake_info(
    h: State<'_, Companion>,
) -> Result<Option<crate::wake::WakeInfo>, String> {
    Ok(credential(&h)?.wake)
}
/// Sends Wake-on-LAN magic packets on the local network. Returns how many datagrams were sent.
#[tauri::command]
pub(crate) fn companion_wake(h: State<'_, Companion>) -> Result<usize, String> {
    let info=credential(&h)?.wake.ok_or("No wake details saved for your Mac yet. Connect to it once on its Wi-Fi or Ethernet network.")?;
    crate::wake::send(&info)
}
fn legacy_provision() -> Option<Provision> {
    #[cfg(target_os = "ios")]
    {
        serde_json::from_str(include_str!(concat!(
            env!("OUT_DIR"),
            "/companion-provision.json"
        )))
        .ok()
    }
    #[cfg(any(target_os = "android", target_os = "macos"))]
    {
        None
    }
}
fn saved_provision(h: &Companion) -> Result<Option<Provision>, String> {
    Ok(h.credential
        .lock()
        .map_err(|_| "Device storage busy")?
        .as_ref()
        .and_then(|c| c.provision.clone())
        .or(legacy_provision()))
}
/// Builds the pairing/transport state. Shared by the phone runtime and the satellite Mac runtime.
pub(crate) fn build_companion(app: &tauri::AppHandle) -> Companion {
    let internet = reqwest::Client::builder()
        .connect_timeout(Duration::from_secs(5))
        .timeout(Duration::from_secs(15))
        .redirect(reqwest::redirect::Policy::none())
        .build()
        .expect("Cannot create relay client");
    #[cfg(any(target_os = "ios", target_os = "macos"))]
    let (credential, storage_error) =
        match security_framework::passwords::get_generic_password(SERVICE, "device") {
            Ok(data) => match serde_json::from_slice(&data) {
                Ok(c) => (Some(c), None),
                Err(_) => (None, Some("Cannot read saved pairing credentials".into())),
            },
            Err(e) if e.code() == -25300 => (None, None),
            Err(_) => (
                None,
                Some("Unlock your iPhone to read its pairing credentials".into()),
            ),
        };
    #[cfg(target_os = "android")]
    let (credential, storage_error) = match tauri_plugin_native_shell::read_credential(app) {
        Ok(Some(data)) => match serde_json::from_str(&data) {
            Ok(c) => (Some(c), None),
            Err(_) => (None, Some("Cannot read saved pairing credentials".into())),
        },
        Ok(None) => (None, None),
        Err(error) => (None, Some(error)),
    };
    #[cfg(not(target_os = "android"))]
    let _ = app;
    Companion {
        #[cfg(target_os = "android")]
        app: app.clone(),
        internet,
        connection: Mutex::new(None),
        credential: Mutex::new(credential),
        pending: Mutex::new(None),
        storage_error,
        relay_active: AtomicBool::new(false),
    }
}
pub fn run(context: tauri::Context<tauri::Wry>) {
    let builder = tauri::Builder::default().plugin(tauri_plugin_opener::init());
    #[cfg(any(target_os = "ios", target_os = "android"))]
    let builder = builder.plugin(tauri_plugin_native_shell::init());
    #[cfg(target_os = "macos")]
    let builder = builder
        .plugin(tauri_plugin_updater::Builder::new().build())
        .plugin(tauri_plugin_notification::init());
    builder.register_uri_scheme_protocol(crate::board_frame::SCHEME, |_, request| crate::board_frame::protocol(request.method().as_str(), request.uri().path()))
        .setup(|app| {
        use tauri::Manager;
        let companion=build_companion(app.handle());
        app.manage(companion);
        // Links tapped in the native Preview web view (iOS) arrive here, not through the OS open-URL path.
        #[cfg(target_os = "ios")]
        {
            let handle = app.handle().clone();
            if let Err(e) = tauri_plugin_native_shell::on_deep_link(app.handle(), move |url| crate::deep_link::handle(&handle, &url)) {
                eprintln!("{}", serde_json::json!({"event": "deep_link.preview_listener_failed", "detail": {"error": e}}));
            }
        }
        #[cfg(target_os = "macos")]
        {
            let config=app.config().app.windows.first().cloned().ok_or("Missing window configuration")?;
            let window=tauri::WebviewWindowBuilder::from_config(app.handle(), &config)?.build()?;
            window.show()?;
            crate::updater::start(app.handle());
            crate::updater::install_menu(app)?;
        }
        Ok(())
    })
        .invoke_handler(tauri::generate_handler![
            crate::board_frame::board_frame_put, crate::board_frame::board_frame_drop,
            #[cfg(target_os = "macos")] crate::satellite::satellite_mode,
            #[cfg(target_os = "macos")] crate::satellite::satellite_set_mode,
            #[cfg(target_os = "macos")] crate::updater::updater_state,
            #[cfg(target_os = "macos")] crate::updater::check_for_updates,
            #[cfg(target_os = "macos")] crate::updater::install_update,
            #[cfg(target_os = "macos")] crate::updater::restart_app,
            #[cfg(target_os = "macos")] crate::updater::open_release_page,
            crate::deep_link::deep_link_take,platform,companion_wake_refresh,companion_wake_info,companion_wake,companion_pairing_status,companion_pair,companion_pair_claim,companion_snapshot,companion_start,companion_reply,companion_composer,companion_upload_path,companion_transcribe_path,companion_show_and_tell_send,companion_show_and_tell_status,companion_show_and_tell_upload_status,companion_show_and_tell_delete,companion_show_and_tell_cleanup,companion_respond,companion_set_permission_mode,preview_open,companion_action,companion_mark_read,companion_merge_read])
        .build(context).expect("Cannot build mobile companion")
        .run(|app, event| {
            // iOS delivers custom-scheme URLs (cold start and warm) as RunEvent::Opened.
            #[cfg(target_os = "ios")]
            if let tauri::RunEvent::Opened { urls } = &event { crate::deep_link::on_opened(app, urls); }
            #[cfg(not(target_os = "ios"))]
            let _ = (app, event);
        });
}
/// Drives the real phone upload loop (`show_and_tell_upload`) against the real host handlers (`companion_server::dispatch`) in-process.
/// Each op goes through the wire JSON encoding and the companion allow-list. Not covered: TLS/relay envelope, the Tauri command wrapper, iOS file paths.
#[cfg(all(test, target_os = "macos"))]
mod show_and_tell_upload_tests {
    use super::*;
    use std::{
        cell::{Cell, RefCell},
        path::{Path, PathBuf},
    };
    #[derive(Clone, Copy, PartialEq, Debug)]
    enum Fault {
        None,
        /** every chunk attempt from #n on never reaches the Mac (the phone's one retry fails too) */
        DropChunk(usize),
        /** every chunk attempt from #n on is stored by the Mac but its reply is lost */
        LoseAck(usize),
        /** finish runs on the Mac but the reply is lost */
        LoseFinishAck,
    }
    struct Link {
        root: PathBuf,
        fault: Cell<Fault>,
        chunks: Cell<usize>,
        log: RefCell<Vec<String>>,
    }
    impl Link {
        fn new() -> Link {
            Link {
                root: std::env::temp_dir()
                    .join(format!("fr-bwu-{}", crate::companion_crypto::random())),
                fault: Cell::new(Fault::None),
                chunks: Cell::new(0),
                log: RefCell::new(vec![]),
            }
        }
        /// One op over the "wire": allow-list check, JSON string out, host dispatch, JSON string back.
        fn send(&self, operation: &'static str, input: Value) -> Result<Value, String> {
            crate::companion_operations::validate(operation)?;
            let wire =
                serde_json::to_string(&json!({"operation":operation,"input":input})).unwrap();
            let body: Value = serde_json::from_str(&wire).unwrap();
            let is_chunk = operation == "show_and_tell_chunk";
            let n = self.chunks.get();
            if is_chunk {
                self.chunks.set(n + 1);
            }
            self.log
                .borrow_mut()
                .push(format!("{operation}@{}", input["offset"]));
            if is_chunk && matches!(self.fault.get(),Fault::DropChunk(k) if n>=k) {
                return Err("transport: connection reset".into());
            }
            let reply = crate::companion_server::dispatch(&self.root, "/v1/composer", body)?;
            if is_chunk && matches!(self.fault.get(),Fault::LoseAck(k) if n>=k) {
                return Err("transport: timed out".into());
            }
            if operation == "show_and_tell_finish" && self.fault.get() == Fault::LoseFinishAck {
                return Err("transport: timed out".into());
            }
            Ok(serde_json::from_str(&serde_json::to_string(&reply).unwrap()).unwrap())
        }
        fn status(&self, id: &str) -> Value {
            self.send("show_and_tell_upload_status", json!({"id":id}))
                .unwrap()
        }
        fn walks(&self) -> Vec<PathBuf> {
            std::fs::read_dir(crate::show_and_tell::walks_root(&self.root))
                .map(|d| d.flatten().map(|e| e.path()).collect())
                .unwrap_or_default()
        }
    }
    impl Drop for Link {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.root);
        }
    }
    fn opts() -> Value {
        json!({"project":"p1","permission_mode":"ask","split":"single","reply_to_thread":"t1"})
    }
    fn source(link: &Link, len: usize) -> (PathBuf, Vec<u8>) {
        let mut x: u64 = 0x9E3779B97F4A7C15;
        let bytes: Vec<u8> = (0..len)
            .map(|_| {
                x ^= x << 13;
                x ^= x >> 7;
                x ^= x << 17;
                (x >> 24) as u8
            })
            .collect();
        std::fs::create_dir_all(&link.root).unwrap();
        let p = link.root.join("source.mov");
        std::fs::write(&p, &bytes).unwrap();
        (p, bytes)
    }
    async fn upload(
        link: &Link,
        file: &Path,
        total: usize,
        size: usize,
        id: Option<&str>,
        offset: Option<u64>,
    ) -> Result<Value, String> {
        show_and_tell_upload(
            file,
            total as u64,
            "rec.mov",
            "Test iPhone",
            &opts(),
            id.map(String::from),
            offset,
            || size,
            |o, i| std::future::ready(link.send(o, i)),
            |_, _| {},
        )
        .await
    }
    fn assert_walk_stored(link: &Link, done: &Value, bytes: &[u8]) {
        assert_eq!(done["phase"], "stopped");
        let walks = link.walks();
        assert_eq!(walks.len(), 1, "exactly one walk, got {walks:?}");
        let dir = &walks[0];
        assert!(dir.ends_with(done["id"].as_str().unwrap()));
        assert_eq!(
            std::fs::read(dir.join("recording.mov")).unwrap(),
            bytes,
            "stored recording differs from the source"
        );
        let walk = crate::show_and_tell::read_walk(dir).unwrap();
        assert_eq!(
            (
                walk.source.as_deref(),
                walk.phase.as_str(),
                walk.origin.project.as_deref(),
                walk.origin.thread.as_deref(),
                walk.region.app_name.as_deref()
            ),
            (
                Some("companion"),
                "stopped",
                Some("p1"),
                Some("t1"),
                Some("Test iPhone")
            )
        );
        let sent: Value =
            serde_json::from_slice(&std::fs::read(dir.join("send.json")).unwrap()).unwrap();
        assert_eq!(
            (sent["project"].as_str(), sent["permission_mode"].as_str()),
            (Some("p1"), Some("ask"))
        );
        assert!(!dir.join("send.json.tmp").exists());
    }
    const DIRECT: usize = 192 * 1024;
    const RELAY: usize = 80 * 1024;

    #[tokio::test]
    async fn full_upload_is_byte_identical_for_both_chunk_sizes() {
        for size in [DIRECT, RELAY] {
            let link = Link::new();
            let total = 5 * DIRECT * 4 + 777; // ~3.75 MiB, 21 direct / 49 relay chunks, partial last chunk
            let (file, bytes) = source(&link, total);
            let done = upload(&link, &file, total, size, None, None).await.unwrap();
            assert_walk_stored(&link, &done, &bytes);
            assert_eq!(link.chunks.get(), total.div_ceil(size));
            assert!(link.chunks.get() >= 5);
            let id = done["uploadId"].as_str().unwrap();
            assert_eq!(link.status(id)["finished"], true);
        }
    }

    #[tokio::test]
    async fn chunk_size_can_change_mid_upload() {
        let link = Link::new();
        let total = 2 * DIRECT + 3 * RELAY + 5;
        let (file, bytes) = source(&link, total);
        let calls = Cell::new(0);
        let done = show_and_tell_upload(
            &file,
            total as u64,
            "rec.mov",
            "Test iPhone",
            &opts(),
            None,
            None,
            || {
                calls.set(calls.get() + 1);
                if calls.get() <= 2 {
                    DIRECT
                } else {
                    RELAY
                }
            },
            |o, i| std::future::ready(link.send(o, i)),
            |_, _| {},
        )
        .await
        .unwrap();
        assert_walk_stored(&link, &done, &bytes);
    }

    #[tokio::test]
    async fn interrupted_upload_resumes_from_the_mac_reported_offset() {
        let link = Link::new();
        let total = 5 * DIRECT + 4321;
        let (file, bytes) = source(&link, total);
        link.fault.set(Fault::DropChunk(3));
        let err = upload(&link, &file, total, DIRECT, None, None)
            .await
            .unwrap_err();
        assert!(err.contains("transport"), "{err}");
        // find the upload id the Mac created
        let uploads = std::fs::read_dir(link.root.join("companion/show-and-tell-uploads"))
            .unwrap()
            .flatten()
            .next()
            .unwrap()
            .file_name()
            .into_string()
            .unwrap();
        let st = link.status(&uploads);
        assert_eq!(
            (
                st["known"].clone(),
                st["received"].clone(),
                st["finished"].clone()
            ),
            (json!(true), json!(3 * DIRECT), json!(false))
        );
        link.fault.set(Fault::None);
        let done = upload(
            &link,
            &file,
            total,
            DIRECT,
            Some(&uploads),
            Some(st["received"].as_u64().unwrap()),
        )
        .await
        .unwrap();
        assert_eq!(done["uploadId"], uploads.as_str());
        assert_walk_stored(&link, &done, &bytes);
    }

    #[tokio::test]
    async fn resume_when_the_mac_stored_a_chunk_whose_ack_was_lost() {
        for stale in [false, true] {
            let link = Link::new();
            let total = 5 * DIRECT + 4321;
            let (file, bytes) = source(&link, total);
            link.fault.set(Fault::LoseAck(2));
            assert!(upload(&link, &file, total, DIRECT, None, None)
                .await
                .is_err());
            let id = std::fs::read_dir(link.root.join("companion/show-and-tell-uploads"))
                .unwrap()
                .flatten()
                .next()
                .unwrap()
                .file_name()
                .into_string()
                .unwrap();
            // The phone acknowledged 2 chunks; the Mac holds 3.
            let st = link.status(&id);
            assert_eq!(st["received"], 3 * DIRECT);
            link.fault.set(Fault::None);
            // Either resume from the Mac's number, or from the phone's own stale belief (exact retry of the last chunk is idempotent).
            let from = if stale { 2 * DIRECT } else { 3 * DIRECT } as u64;
            let done = upload(&link, &file, total, DIRECT, Some(&id), Some(from))
                .await
                .unwrap();
            assert_walk_stored(&link, &done, &bytes);
        }
    }

    #[tokio::test]
    async fn unknown_upload_id_is_reported_and_rejected() {
        let link = Link::new();
        let total = 2 * DIRECT + 1;
        let (file, _) = source(&link, total);
        let ghost = "ab".repeat(32);
        assert_eq!(
            link.status(&ghost),
            json!({"id":ghost,"known":false,"received":0,"finished":false})
        );
        let err = upload(&link, &file, total, DIRECT, Some(&ghost), Some(0))
            .await
            .unwrap_err();
        assert_eq!(err, "Upload expired");
        let err = upload(
            &link,
            &file,
            total,
            DIRECT,
            Some(&ghost),
            Some(DIRECT as u64),
        )
        .await
        .unwrap_err();
        assert_eq!(err, "Upload expired");
        // Everything "already received" but the Mac has no such upload: finish must not fabricate a walk.
        let err = upload(
            &link,
            &file,
            total,
            DIRECT,
            Some(&ghost),
            Some(total as u64),
        )
        .await
        .unwrap_err();
        assert_eq!(err, "Upload expired");
        assert!(link.walks().is_empty());
        assert!(!link
            .root
            .join("companion/show-and-tell-uploads")
            .join(&ghost)
            .exists());
        // Offsets beyond the local file are refused on the phone before anything is sent.
        let before = link.log.borrow().len();
        let err = upload(
            &link,
            &file,
            total,
            DIRECT,
            Some(&ghost),
            Some(total as u64 + 1),
        )
        .await
        .unwrap_err();
        assert!(err.starts_with("The Mac holds more"), "{err}");
        assert_eq!(link.log.borrow().len(), before);
    }

    #[tokio::test]
    async fn finish_only_resume_and_duplicate_finish_are_idempotent() {
        let link = Link::new();
        let total = 3 * DIRECT + 9;
        let (file, bytes) = source(&link, total);
        link.fault.set(Fault::LoseFinishAck);
        let err = upload(&link, &file, total, DIRECT, None, None)
            .await
            .unwrap_err();
        assert!(err.contains("transport"), "{err}");
        link.fault.set(Fault::None);
        let id = std::fs::read_dir(link.root.join("companion/show-and-tell-uploads"))
            .unwrap()
            .flatten()
            .next()
            .unwrap()
            .file_name()
            .into_string()
            .unwrap();
        // The Mac finished, but the phone never heard. After finish the Mac's bytes file is gone.
        let st = link.status(&id);
        assert_eq!(
            (st["known"].clone(), st["finished"].clone()),
            (json!(true), json!(true))
        );
        let chunks_before = link.chunks.get();
        // The phone resumes at the full length (finished upload): only finish is sent, and it returns the same walk.
        let a = upload(&link, &file, total, DIRECT, Some(&id), Some(total as u64))
            .await
            .unwrap();
        let b = upload(&link, &file, total, DIRECT, Some(&id), Some(total as u64))
            .await
            .unwrap();
        assert_eq!(link.chunks.get(), chunks_before, "no chunk may be re-sent");
        assert_eq!(a, b);
        assert_walk_stored(&link, &a, &bytes);
        // A phone that wrongly restarts a finished upload from 0 gets a clear error and creates nothing.
        assert_eq!(
            upload(&link, &file, total, DIRECT, Some(&id), Some(0))
                .await
                .unwrap_err(),
            "Upload expired"
        );
        assert_eq!(link.walks().len(), 1);
    }

    #[tokio::test]
    async fn all_bytes_received_resume_sends_only_finish() {
        let link = Link::new();
        let total = 2 * DIRECT + 17;
        let (file, bytes) = source(&link, total);
        // Fail only the finish reply is covered above; here the phone dies right after the last chunk ack.
        let id = link
            .send(
                "show_and_tell_begin",
                json!({"name":"rec.mov","device":"Test iPhone","opts":opts()}),
            )
            .unwrap()["id"]
            .as_str()
            .unwrap()
            .to_string();
        for (i, c) in bytes.chunks(DIRECT).enumerate() {
            use base64::Engine;
            link.send("show_and_tell_chunk",json!({"id":id,"offset":i*DIRECT,"data":base64::engine::general_purpose::STANDARD.encode(c)})).unwrap();
        }
        let st = link.status(&id);
        assert_eq!(st["received"], total);
        let chunks = link.chunks.get();
        let done = upload(
            &link,
            &file,
            total,
            DIRECT,
            Some(&id),
            Some(st["received"].as_u64().unwrap()),
        )
        .await
        .unwrap();
        assert_eq!(link.chunks.get(), chunks);
        assert_walk_stored(&link, &done, &bytes);
    }

    #[test]
    fn the_allow_list_gates_every_op_the_loop_sends() {
        for op in [
            "show_and_tell_begin",
            "show_and_tell_chunk",
            "show_and_tell_finish",
            "show_and_tell_upload_status",
        ] {
            assert!(crate::companion_operations::validate(op).is_ok(), "{op}");
        }
    }
}
