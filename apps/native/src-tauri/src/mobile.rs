#![cfg_attr(target_os = "macos", allow(dead_code))] // macOS only borrows the pairing/transport half (satellite_desktop); the phone runtime is unused there.
use crate::client_diag::{decode, error_chain, host_of, log_client_error, parse_body, INVALID};
use crate::companion_crypto::{self as crypto, Envelope};
use crate::companion_enrollment::Provision;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::{
    sync::{
        atomic::{AtomicBool, AtomicU64, AtomicU8, Ordering},
        Arc, Mutex,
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
    /// `https://<tailnet IP>:49744`, advertised by a Mac that opted in to the Tailscale transport.
    #[serde(default)]
    tailscale: Option<String>,
    #[serde(default)]
    wake: Option<crate::wake::WakeInfo>,
}
struct Pending {
    id: String,
    claim: String,
    connection: Connection,
}
pub(crate) struct Companion {
    app: tauri::AppHandle,
    internet: reqwest::Client,
    connection: Mutex<Option<Connection>>,
    tailscale_connection: Mutex<Option<Connection>>,
    credential: Mutex<Option<Credential>>,
    pending: Mutex<Option<Pending>>,
    storage_error: Option<String>,
    // Arc'd so the background direct re-probe task (`maybe_probe_direct`) can clear them without borrowing the tauri-managed state.
    relay_active: Arc<AtomicBool>,
    tailscale_active: Arc<AtomicBool>,
    /// Earliest epoch-ms at which the next direct re-probe may start (see `probe_due`).
    next_probe_ms: Arc<AtomicU64>,
    /// A probe task is running; only one at a time.
    probing: Arc<AtomicBool>,
    /// Transport last reported by `note_transport` (`Transport::code`), so a change is logged once, not per request.
    last_transport: AtomicU8,
}
#[cfg(target_os = "ios")]
const SERVICE: &str = "com.freddai.companion.pairing.v1";
#[cfg(not(any(target_os = "ios", target_os = "android")))]
const SERVICE: &str = "com.freddai.desktop.satellite.pairing.v1";
/// Windows / Linux satellite: the same owner-only secret store the other desktop secrets use.
#[cfg(not(any(target_os = "macos", target_os = "ios", target_os = "android")))]
fn pairing_store(
    app: &tauri::AppHandle,
) -> Result<std::sync::Arc<dyn freddai_core::google::store::SecretStore>, String> {
    use tauri::Manager;
    let root = app.path().app_data_dir().map_err(|e| e.to_string())?;
    Ok(freddai_core::google::store::default_secret_store(&root))
}
fn save(h: &Companion, c: Credential) -> Result<(), String> {
    let data = serde_json::to_vec(&c).map_err(|e| e.to_string())?;
    #[cfg(any(target_os = "ios", target_os = "macos"))]
    if let Some(reason) = keychain_block_reason() {
        return Err(format!("Keychain access blocked: {reason}"));
    }
    #[cfg(any(target_os = "ios", target_os = "macos"))]
    security_framework::passwords::set_generic_password(SERVICE, "device", &data)
        .map_err(|_| "Cannot save paired device in Keychain")?;
    #[cfg(not(any(target_os = "macos", target_os = "ios", target_os = "android")))]
    pairing_store(&h.app)?.set(
        SERVICE,
        std::str::from_utf8(&data).map_err(|_| "Invalid credential encoding")?,
    )?;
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
const PAIRING_CONNECT_ATTEMPTS: u32 = 3;
async fn pairing_call(connection: &Connection, route: &str, body: Value) -> Result<Value, String> {
    let started = Instant::now();
    // Finding a Mac by its `.local` name can miss once on a busy Wi-Fi network. A connect error means the Mac never
    // saw the request, so repeating it cannot use up a code or an attempt.
    let mut attempt = 1;
    let sent = loop {
        let sent = connection
            .local
            .post(format!("{}{route}", connection.provision.endpoint))
            .json(&body)
            .send()
            .await;
        match sent {
            Err(e) if e.is_connect() && attempt < PAIRING_CONNECT_ATTEMPTS => {
                eprintln!(
                    "companion.pairing.connect_retry op={route} attempt={attempt} reason={:?}",
                    error_chain(&e)
                );
                attempt += 1;
                tokio::time::sleep(Duration::from_millis(400)).await;
            }
            sent => break sent,
        }
    };
    let response = sent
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
    c.tailscale = c
        .tailscale
        .as_deref()
        .map(crate::companion_tailscale::validate_endpoint)
        .transpose()?;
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
    read_json_on(response, op, host, started, limit_secs, "direct").await
}
async fn read_json_on(
    response: reqwest::Response,
    op: &str,
    host: &str,
    started: Instant,
    limit_secs: u64,
    transport: &str,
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
                transport,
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
            transport,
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
/// Applies the Mac's advertised Tailscale address: a valid string is remembered, `null` makes the phone forget it.
/// An invalid address is rejected (credential unchanged) and the reason is returned for logging. Returns whether the credential changed.
fn apply_tailscale(c: &mut Credential, value: &Value) -> Result<bool, String> {
    let Some(advert) = value.get("tailscale") else {
        return Ok(false);
    };
    let next = match advert.as_str() {
        Some(url) => Some(crate::companion_tailscale::validate_endpoint(url)?),
        None if advert.is_null() => None,
        None => return Err("Tailscale address must be a string or null".into()),
    };
    if c.tailscale == next {
        return Ok(false);
    }
    c.tailscale = next;
    Ok(true)
}
async fn remember_relay(h: &Companion, mut c: Credential, value: &Value) -> Result<Value, String> {
    let mut changed = false;
    if value.get("relay").is_some() {
        let relay = value["relay"].as_str().map(crypto::relay_url).transpose()?;
        if c.relay != relay {
            c.relay = relay;
            changed = true;
        }
    }
    match apply_tailscale(&mut c, value) {
        Ok(true) => {
            eprintln!(
                "companion.client.tailscale_endpoint endpoint={:?}",
                c.tailscale
            );
            changed = true;
        }
        Ok(false) => {}
        Err(reason) => eprintln!("companion.client.tailscale_rejected reason={reason:?}"),
    }
    if changed {
        save(h, c)?;
    }
    decode(value.clone())
}
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
enum Transport {
    Direct,
    Tailscale,
    Relay,
}
impl Transport {
    fn code(self) -> u8 {
        self as u8
    }
    fn from_code(c: u8) -> Self {
        match c {
            1 => Transport::Tailscale,
            2 => Transport::Relay,
            _ => Transport::Direct,
        }
    }
    fn name(self) -> &'static str {
        match self {
            Transport::Direct => "direct",
            Transport::Tailscale => "tailscale",
            Transport::Relay => "relay",
        }
    }
}
/// First transport every route (snapshots included) tries. A set flag means the direct address was recently unreachable, so it is
/// skipped (it would cost the 3 s connect timeout per call); `maybe_probe_direct` notices when the LAN returns.
fn start_transport(relay_active: bool, tailscale_active: bool) -> Transport {
    if relay_active {
        Transport::Relay
    } else if tailscale_active {
        Transport::Tailscale
    } else {
        Transport::Direct
    }
}
const PROBE_INTERVAL_MS: u64 = 20_000;
const PROBE_TIMEOUT: Duration = Duration::from_secs(2);
fn probe_due(now_ms: u64, next_ms: u64) -> bool {
    now_ms >= next_ms
}
fn next_probe_after(now_ms: u64) -> u64 {
    now_ms.saturating_add(PROBE_INTERVAL_MS)
}
fn epoch_ms() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}
/// Tells the webview about a transport event (`companion-transport`) so `jsTrace` forwards it into the Mac's native.log via the diag
/// upload. Non-blocking; an emit failure must never affect the request, so it is ignored.
fn emit_transport(app: &tauri::AppHandle, payload: Value) {
    use tauri::Emitter;
    let _ = app.emit("companion-transport", payload);
}
/// Logs `companion.transport.changed` once per transport change (stderr of the phone, plus the `companion-transport` webview event).
fn note_transport(h: &Companion, to: Transport, reason: &str, op: &str) {
    let from = Transport::from_code(h.last_transport.swap(to.code(), Ordering::Relaxed));
    if from != to {
        eprintln!(
            "companion.transport.changed from={} to={} reason={reason} op={op}",
            from.name(),
            to.name()
        );
        emit_transport(
            &h.app,
            serde_json::json!({"kind": "changed", "from": from.name(), "to": to.name(), "reason": reason, "op": op}),
        );
    }
}
/// While a fallback flag is set, at most every 20 s start a background TCP connect to the direct address (2 s timeout). It never delays
/// the request being served. If it connects, both flags are cleared so the next request goes direct through the normal path (which
/// falls back again on failure). Only one probe at a time.
fn maybe_probe_direct(h: &Companion, c: &Credential, op: &str) {
    let Some(endpoint) = c
        .provision
        .clone()
        .or(legacy_provision())
        .map(|p| p.endpoint)
    else {
        return;
    };
    let now = epoch_ms();
    let next = h.next_probe_ms.load(Ordering::Relaxed);
    if !probe_due(now, next)
        || h.next_probe_ms
            .compare_exchange(
                next,
                next_probe_after(now),
                Ordering::Relaxed,
                Ordering::Relaxed,
            )
            .is_err()
        || h.probing.swap(true, Ordering::Relaxed)
    {
        return;
    }
    let Some((host, port)) = reqwest::Url::parse(&endpoint)
        .ok()
        .and_then(|u| Some((u.host_str()?.to_string(), u.port_or_known_default()?)))
    else {
        h.probing.store(false, Ordering::Relaxed);
        return;
    };
    let (relay, tailscale, probing) = (
        h.relay_active.clone(),
        h.tailscale_active.clone(),
        h.probing.clone(),
    );
    let op = op.to_string();
    let app = h.app.clone();
    tauri::async_runtime::spawn(async move {
        let started = Instant::now();
        let ok = matches!(
            tokio::time::timeout(
                PROBE_TIMEOUT,
                tokio::net::TcpStream::connect((host.as_str(), port))
            )
            .await,
            Ok(Ok(_))
        );
        eprintln!(
            "companion.transport.probe result={} elapsed_ms={} op={op}",
            if ok { "ok" } else { "fail" },
            started.elapsed().as_millis()
        );
        emit_transport(
            &app,
            serde_json::json!({"kind": "probe", "result": if ok { "ok" } else { "fail" }, "elapsed_ms": started.elapsed().as_millis() as u64, "op": op}),
        );
        if ok {
            relay.store(false, Ordering::Relaxed);
            tailscale.store(false, Ordering::Relaxed);
        }
        probing.store(false, Ordering::Relaxed);
    });
}
/// Whether a failed Tailscale attempt may continue to the relay: only when the request certainly did not reach the Mac
/// (connect failure), or the call is a read-only snapshot. An uncertain mutation is never retried on another transport.
fn tailscale_falls_through(route: &str, connect_error: bool) -> bool {
    connect_error || route == "/v1/snapshot"
}
/// Direct call over the tailnet. `None` means "fall through to the relay" (not configured, unreachable, or a failed snapshot);
/// every fallback is logged as a `companion.client.error` on transport `tailscale`.
async fn via_tailscale(
    h: &Companion,
    c: &Credential,
    route: &str,
    body: &Value,
    local_timeout: Option<Duration>,
) -> Option<Result<Value, String>> {
    let endpoint = c.tailscale.clone()?;
    let ca = c.provision.clone().or(legacy_provision())?.certificate;
    let started = Instant::now();
    let host = host_of(&endpoint);
    let connection = {
        let build = || -> Result<Connection, String> {
            let provision = Provision {
                endpoint: endpoint.clone(),
                certificate: ca.clone(),
            };
            Ok(Connection {
                local: provision.client()?,
                provision,
            })
        };
        let mut cached = h.tailscale_connection.lock().ok()?;
        if cached
            .as_ref()
            .is_none_or(|k| k.provision.endpoint != endpoint || k.provision.certificate != ca)
        {
            match build() {
                Ok(k) => *cached = Some(k),
                Err(e) => {
                    log_client_error(
                        route,
                        "tailscale",
                        &host,
                        None,
                        "",
                        None,
                        None,
                        started,
                        &format!("falling back to relay: {e}"),
                        "",
                    );
                    return None;
                }
            }
        }
        cached.as_ref()?.clone()
    };
    let mut request = connection
        .local
        .post(format!("{endpoint}{route}"))
        .bearer_auth(&c.device.key)
        .json(body);
    if let Some(t) = local_timeout {
        request = request.timeout(t);
    }
    let limit = local_timeout.map(|t| t.as_secs()).unwrap_or(8);
    match request.send().await {
        Ok(response) => {
            note_path("tailscale");
            let status = response.status().as_u16();
            let result =
                match read_json_on(response, route, &host, started, limit, "tailscale").await {
                    Ok(value) => remember_relay(h, c.clone(), &value).await,
                    Err(error) => Err(error),
                };
            match result {
                Err(error) if route == "/v1/snapshot" => {
                    log_client_error(
                        route,
                        "tailscale",
                        &host,
                        Some(status),
                        "",
                        None,
                        None,
                        started,
                        &format!("snapshot recovery via relay: {error}"),
                        "",
                    );
                    h.tailscale_active.store(false, Ordering::Relaxed);
                    None
                }
                other => {
                    if other.is_ok() {
                        note_transport(h, Transport::Tailscale, "direct_unreachable", route);
                    }
                    if other.is_ok() && !h.tailscale_active.swap(true, Ordering::Relaxed) {
                        eprintln!(
                            "companion.client.recovered transport=tailscale op={route} elapsed_ms={}",
                            started.elapsed().as_millis()
                        );
                    }
                    if other.is_ok() {
                        h.relay_active.store(false, Ordering::Relaxed);
                    }
                    Some(other)
                }
            }
        }
        Err(error) => {
            let fall = tailscale_falls_through(route, error.is_connect());
            log_client_error(
                route,
                "tailscale",
                &host,
                None,
                "",
                None,
                None,
                started,
                &if fall {
                    format!("falling back to relay: {}", error_chain(&error))
                } else {
                    error_chain(&error)
                },
                "",
            );
            h.tailscale_active.store(false, Ordering::Relaxed);
            if fall {
                None
            } else {
                Some(Err(
                    "Connection interrupted. Check the conversation before retrying your message."
                        .into(),
                ))
            }
        }
    }
}
async fn remote(
    h: &Companion,
    c: &Credential,
    route: &str,
    body: Value,
    polls: u32,
) -> Result<Value, String> {
    let started = Instant::now();
    note_path("relay");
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
        .map_err(|e| {
            let kind = crate::relay_long_poll::transport_kind(&e);
            eprintln!("ev=mobile.relay.post_failed kind={kind:?}");
            format!("Relay unavailable ({kind}). Check your internet connection.")
        })
        .and_then(|r| {
            if r.status().is_success() {
                Ok(r)
            } else {
                let status = r.status().as_u16();
                eprintln!("ev=mobile.relay.post_failed status={status}");
                Err(format!(
                    "Relay unavailable (HTTP {status}). Check your internet connection."
                ))
            }
        })?;
    // `polls` is the budget in seconds. Each poll asks the relay to hold the request (long-poll);
    // an old relay answers 202 immediately and we keep the previous 1 s cadence.
    let deadline = Instant::now() + Duration::from_secs(polls as u64);
    while let Some(left) = deadline
        .checked_duration_since(Instant::now())
        .filter(|d| !d.is_zero())
    {
        let mut wait =
            RELAY_PROBE.wait_secs(left.as_secs().clamp(1, crate::relay_long_poll::WAIT_SECS));
        let started = Instant::now();
        let response = loop {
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
            let response = request.send().await.map_err(|e| {
                let kind = crate::relay_long_poll::transport_kind(&e);
                eprintln!("ev=mobile.relay.poll_failed kind={kind:?}");
                format!("Connection interrupted ({kind}). Check the conversation before retrying.")
            })?;
            // An older relay matched routes against the raw URL, so `?wait=` was a 404: stop
            // asking for long-poll and repeat this poll plainly.
            if wait > 0 && response.status() == reqwest::StatusCode::NOT_FOUND {
                RELAY_PROBE.mark_unsupported("phone", response.status().as_u16());
                wait = 0;
                continue;
            }
            break response;
        };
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
            let status = response.status().as_u16();
            eprintln!("ev=mobile.relay.poll_failed status={status}");
            return Err(format!("Relay unavailable (HTTP {status})"));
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
tokio::task_local! {
    /// Transport the current request is using (`lan`, `tailscale`, `relay`); the last one set wins, so a fallback reports where it ended up.
    static REQUEST_PATH: std::cell::Cell<&'static str>;
}
fn note_path(path: &'static str) {
    let _ = REQUEST_PATH.try_with(|p| p.set(path));
}
/// Like `call`, with a longer local-network timeout and more relay polls for operations the Mac takes seconds to answer (dictation).
/// Logs one `ev=companion.request` line per call: the transport it actually used and how long it took.
pub(crate) async fn call_slow(
    h: &Companion,
    route: &str,
    body: Value,
    local_timeout: Option<Duration>,
    polls: u32,
) -> Result<Value, String> {
    let started = Instant::now();
    REQUEST_PATH
        .scope(std::cell::Cell::new("lan"), async {
            let result = call_slow_inner(h, route, body, local_timeout, polls).await;
            let path = REQUEST_PATH.with(|p| p.get());
            let op = route.trim_start_matches("/v1/");
            let kind = result
                .as_ref()
                .ok()
                .and_then(|v| v["sync"]["kind"].as_str())
                .unwrap_or("-");
            let outcome = match &result {
                Ok(_) => "ok".to_string(),
                Err(e) => format!(
                    "err {}",
                    e.replace(['\n', '\r'], " ")
                        .chars()
                        .take(120)
                        .collect::<String>()
                ),
            };
            eprintln!(
                "ev=companion.request path={path} ms={} op={op} kind={kind} result={outcome}",
                started.elapsed().as_millis()
            );
            result
        })
        .await
}
async fn call_slow_inner(
    h: &Companion,
    route: &str,
    body: Value,
    local_timeout: Option<Duration>,
    polls: u32,
) -> Result<Value, String> {
    let c = credential(h)?;
    let first = start_transport(
        h.relay_active.load(Ordering::Relaxed),
        h.tailscale_active.load(Ordering::Relaxed),
    );
    if first != Transport::Direct {
        maybe_probe_direct(h, &c, route);
    }
    if first == Transport::Relay {
        return remote(h, &c, route, body, polls).await;
    }
    if first == Transport::Tailscale {
        if let Some(result) = via_tailscale(h, &c, route, &body, local_timeout).await {
            return result;
        }
        h.relay_active.store(true, Ordering::Relaxed);
        note_transport(h, Transport::Relay, "tailscale_failed", route);
        return remote(h, &c, route, body, polls).await;
    }
    let provision = c
        .provision
        .clone()
        .or(legacy_provision())
        .ok_or("Pair this phone again using Mac setup")?;
    let trace = body["prompt"]
        .as_str()
        .is_some_and(|p| p.contains("<voice-call>"))
        && matches!(route, "/v1/reply" | "/v1/start");
    let setup = Instant::now();
    let (connection, cached_client) = {
        let mut cached = h.connection.lock().map_err(|_| "Mac connection busy")?;
        let hit = cached.as_ref().is_some_and(|c| c.provision == provision);
        if !hit {
            *cached = Some(Connection {
                local: provision.client()?,
                provision,
            });
        }
        (
            cached.as_ref().ok_or("Mac connection unavailable")?.clone(),
            hit,
        )
    };
    let encoding = Instant::now();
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
    let response = if trace {
        let request = request.build();
        let bytes = request
            .as_ref()
            .ok()
            .and_then(|r| r.body())
            .and_then(|b| b.as_bytes())
            .map_or(0, <[u8]>::len);
        let execute = Instant::now();
        let response = match request {
            Ok(r) => connection.local.execute(r).await,
            Err(error) => Err(error),
        };
        eprintln!("ev=call_wire.lan cached_client={cached_client} setup_us={} build_json_us={} body_bytes={bytes} headers_or_error_us={} ok={}",
            encoding.duration_since(setup).as_micros(), started.duration_since(encoding).as_micros(),
            execute.elapsed().as_micros(), response.is_ok());
        response
    } else {
        request.send().await
    };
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
                        note_transport(h, Transport::Relay, "direct_bad_response", route);
                        eprintln!(
                            "companion.client.recovered transport=relay op={route} elapsed_ms={}",
                            started.elapsed().as_millis()
                        );
                    }
                    return recovered;
                }
            } else {
                h.relay_active.store(false, Ordering::Relaxed);
                h.tailscale_active.store(false, Ordering::Relaxed);
                note_transport(h, Transport::Direct, "direct_ok", route);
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
                &format!(
                    "falling back to {}: {}",
                    if c.tailscale.is_some() {
                        "tailscale"
                    } else {
                        "relay"
                    },
                    error_chain(&error)
                ),
                "",
            );
            if let Some(result) = via_tailscale(h, &c, route, &body, local_timeout).await {
                return result;
            }
            h.relay_active.store(true, Ordering::Relaxed);
            note_transport(h, Transport::Relay, "direct_and_tailscale_failed", route);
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
    revision: Option<u64>,
    host_id: Option<String>,
    open_threads: Option<Vec<String>>,
    loaded_threads: Option<Vec<String>>,
    accounts_key: Option<String>,
) -> Result<Value, String> {
    let mut body = json!({"scoped":true,"paged":true,"thread":thread});
    // Synced protocol: a numeric `revision` opts in. An older Mac ignores these fields and answers with a full snapshot (no `sync`).
    if let Some(revision) = revision {
        body["revision"] = json!(revision);
        body["hostId"] = json!(host_id);
        body["openThreads"] = json!(open_threads);
        body["loadedThreads"] = json!(loaded_threads);
        body["accountsKey"] = json!(accounts_key);
    }
    // A bounded read-only refresh: relay polling must not leave initial sync spinning for minutes.
    let started = Instant::now();
    tokio::time::timeout(Duration::from_secs(20), call(&h, "/v1/snapshot", body))
        .await
        .map_err(|_| {
            eprintln!(
                "ev=companion.request path=- ms={} op=snapshot kind=- result=err timeout",
                started.elapsed().as_millis()
            );
            "Connection check timed out. Retrying your Mac connection.".to_string()
        })?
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
    crate::companion_operations::validate_input(&operation, &input)?;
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
        // Timing trail for synth responses (this phone's own clock, epoch ms): when the request left Rust and when the response bytes
        // were parsed here. JS logs its own receive time beside these, so a turn splits into Mac / network / IPC.
        let epoch_ms = || {
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map(|d| d.as_millis() as u64)
                .unwrap_or(0)
        };
        let synth = input["operation"] == "synthesize";
        let rust_send_ms = epoch_ms();
        let mut result = call_slow(
            &h,
            "/v1/composer",
            json!({"operation":operation,"input":input}),
            Some(Duration::from_secs(90)),
            90,
        )
        .await;
        if synth {
            let rust_recv_ms = epoch_ms();
            if let Ok(value) = result.as_mut() {
                let b64_bytes = value["audio"].as_str().map(str::len).unwrap_or(0);
                eprintln!(
                    "ev=local_speech_rx seq={} rust_send_ms={rust_send_ms} rust_recv_ms={rust_recv_ms} total_ms={} b64_bytes={b64_bytes} mac_done_ms={}",
                    input["seq"], rust_recv_ms.saturating_sub(rust_send_ms), value["macDoneMs"]
                );
                value["phoneTrace"] = json!({
                    "rustSendMs": rust_send_ms,
                    "rustRecvMs": rust_recv_ms,
                    "b64Bytes": b64_bytes,
                });
            }
        }
        return result;
    }
    // Live call replies: on the LAN the Mac parks the request up to 15 s until the reply text moves; over the relay it answers at once.
    if operation == "thread_reply" {
        return call_slow(
            &h,
            "/v1/composer",
            json!({"operation":operation,"input":input}),
            Some(Duration::from_secs(25)),
            25,
        )
        .await;
    }
    // A shallow Git clone can outlast the default eight-second LAN deadline.
    if operation == "skill_catalog" && input["action"] == "install" {
        return call_slow(
            &h,
            "/v1/composer",
            json!({"operation":operation,"input":input}),
            Some(Duration::from_secs(100)),
            100,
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
    #[cfg(not(target_os = "android"))]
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
/// Body of the Mac `transcribe` request. `gate` is only present for call recordings.
fn transcribe_request_body(id: &Value, size: usize, gate: bool) -> Value {
    let mut input = json!({"id":id,"size":size});
    if gate {
        input["gate"] = json!(true);
    }
    json!({"operation":"transcribe","input":input})
}
const DICTATION_LIMIT: u64 = 10 * 1024 * 1024;
/// Uploads a dictation recording from `<tmp>/freddai-attachments` and has the Mac transcribe it. The recording is always deleted afterwards.
/// Same chunk flow as `companion_upload_path`, but ends with `transcribe` instead of `finish`.
#[tauri::command]
async fn companion_transcribe_path(
    h: State<'_, Companion>,
    path: String,
    progress: tauri::ipc::Channel<u32>,
    gate: Option<bool>,
) -> Result<Value, String> {
    #[cfg(not(target_os = "android"))]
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
    let result = transcribe_file_upload(&h, &file, &progress, gate.unwrap_or(false)).await;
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
    gate: bool,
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
        // `gate: true` (phone voice calls) asks the Mac to drop junk transcripts and score Smart Turn end-of-turn; both the direct-LAN and relay transports carry this same body.
        transcribe_request_body(id, bytes.len(), gate),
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
    #[cfg(not(target_os = "android"))]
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
    #[cfg(not(target_os = "android"))]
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
    // The native preview's "Open in Mac's default browser" button reports back here (once registered).
    if let Err(e) = crate::preview_device::listen_external(&app, native_open_external) {
        eprintln!("preview_open_external_listener_failed detail={e:?}");
    }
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
/// Native preview button: ask the Mac to open the page's original URL, then show the outcome in the native view.
fn native_open_external(app: &tauri::AppHandle, target: Result<(String, String), String>) {
    use tauri::Manager;
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        let result = match target {
            Ok((thread, url)) => {
                let h = app.state::<Companion>();
                open_external(&h, &thread, &url).await
            }
            Err(e) => Err(e),
        };
        match result {
            Ok(_) => {
                crate::preview_device::external_feedback(&app, "Opened on your Mac", false);
                // Transient confirmation: clear it unless something else replaced the banner meanwhile.
                tokio::time::sleep(Duration::from_secs(3)).await;
                crate::preview_device::external_feedback_clear(&app, "Opened on your Mac");
            }
            Err(e) => crate::preview_device::external_feedback(
                &app,
                &format!("Could not open on your Mac: {e}"),
                true,
            ),
        }
    });
}
async fn open_external(h: &Companion, thread_id: &str, url: &str) -> Result<Value, String> {
    let result = call(
        h,
        "/v1/composer",
        json!({"operation":"preview_open_external","input":{"threadId":thread_id,"url":url}}),
    )
    .await;
    match &result {
        Ok(_) => eprintln!("preview_open_external_requested thread={thread_id}"),
        Err(e) => eprintln!("preview_open_external_failed thread={thread_id} error={e:?}"),
    }
    result
}
/// Asks the paired Mac to open a granted `localhost` URL in the Mac's default browser (the phone cannot reach it).
/// Errors are `preview_not_granted`, `external_open_invalid_url` or `external_open_failed: <detail>`.
#[tauri::command]
pub(crate) async fn preview_open_external(
    h: State<'_, Companion>,
    thread_id: String,
    url: String,
) -> Result<Value, String> {
    open_external(&h, &thread_id, &url).await
}
#[tauri::command]
async fn companion_action(
    h: State<'_, Companion>,
    thread: String,
    action: String,
    title: Option<String>,
) -> Result<Value, String> {
    call_slow(
        &h,
        "/v1/action",
        json!({"thread":thread,"action":action,"title":title}),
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
async fn companion_dismiss_callbacks(
    h: State<'_, Companion>,
    thread: String,
    ids: Vec<String>,
) -> Result<Value, String> {
    call(&h, "/v1/dismiss-callbacks", json!({"thread":thread,"ids":ids})).await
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
#[allow(dead_code)] // used by the macOS satellite runtime only
/// `(device id, hash of the host's CA certificate)` of the current pairing: the stable identity of the paired host for the view cache.
pub(crate) fn pairing_identity(h: &Companion) -> Result<(String, String), String> {
    let credential = credential(h)?;
    let provision = credential
        .provision
        .ok_or("Paired without a host certificate: no stable host identity")?;
    Ok((
        credential.device.id,
        host_certificate_id(&provision.certificate),
    ))
}
#[allow(dead_code)]
fn host_certificate_id(certificate: &str) -> String {
    use sha2::{Digest, Sha256};
    hex::encode(Sha256::digest(certificate.trim().as_bytes()))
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
    #[cfg(not(target_os = "ios"))]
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
    let (credential, storage_error) = if let Some(reason) = keychain_block_reason() {
        (None, Some(format!("Keychain access blocked: {reason}")))
    } else {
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
        }
    };
    #[cfg(not(any(target_os = "macos", target_os = "ios", target_os = "android")))]
    let (credential, storage_error) =
        match pairing_store(app).and_then(|store| store.get(SERVICE)) {
            Ok(Some(data)) => match serde_json::from_str(&data) {
                Ok(c) => (Some(c), None),
                Err(_) => (None, Some("Cannot read saved pairing credentials".into())),
            },
            Ok(None) => (None, None),
            Err(error) => (None, Some(error)),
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
    Companion {
        app: app.clone(),
        internet,
        connection: Mutex::new(None),
        tailscale_connection: Mutex::new(None),
        credential: Mutex::new(credential),
        pending: Mutex::new(None),
        storage_error,
        relay_active: Arc::new(AtomicBool::new(false)),
        tailscale_active: Arc::new(AtomicBool::new(false)),
        next_probe_ms: Arc::new(AtomicU64::new(0)),
        probing: Arc::new(AtomicBool::new(false)),
        last_transport: AtomicU8::new(Transport::Direct.code()),
    }
}
pub fn run(context: tauri::Context<tauri::Wry>) {
    // Cold-start deep links: capture the URL from the scene connection options before the app starts.
    #[cfg(target_os = "ios")]
    crate::deep_link::install_launch_url_capture();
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
            crate::view_cache::view_cache_get, crate::view_cache::view_cache_put, crate::view_cache::view_cache_remove, crate::view_cache::view_cache_clear_scope, crate::view_cache::view_cache_clear_all, crate::view_cache::view_cache_retain_scopes, crate::view_cache::view_cache_stats,
            #[cfg(target_os = "macos")] crate::satellite::satellite_mode,
            #[cfg(target_os = "macos")] crate::satellite::satellite_set_mode,
            #[cfg(target_os = "macos")] crate::updater::updater_state,
            #[cfg(target_os = "macos")] crate::updater::check_for_updates,
            #[cfg(target_os = "macos")] crate::updater::install_update,
            #[cfg(target_os = "macos")] crate::updater::restart_app,
            #[cfg(target_os = "macos")] crate::updater::open_release_page,
            crate::deep_link::deep_link_take,platform,companion_wake_refresh,companion_wake_info,companion_wake,companion_pairing_status,companion_pair,companion_pair_claim,companion_snapshot,companion_start,companion_reply,companion_composer,companion_upload_path,companion_transcribe_path,companion_show_and_tell_send,companion_show_and_tell_status,companion_show_and_tell_upload_status,companion_show_and_tell_delete,companion_show_and_tell_cleanup,companion_respond,companion_set_permission_mode,preview_open,preview_open_external,companion_action,companion_mark_read,companion_merge_read,companion_dismiss_callbacks])
        .build(context).expect("Cannot build mobile companion")
        .run(|app, event| {
            // iOS delivers custom-scheme URLs (cold start and warm) as RunEvent::Opened.
            #[cfg(target_os = "ios")]
            crate::deep_link::trace_run_event(&event);
            #[cfg(target_os = "ios")]
            if let tauri::RunEvent::Opened { urls } = &event { crate::deep_link::on_opened(app, urls); }
            #[cfg(target_os = "ios")]
            if matches!(event, tauri::RunEvent::Ready) { crate::deep_link::drain_launch_urls(app); }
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
    fn credential_for_test(tailscale: Option<&str>) -> Credential {
        serde_json::from_value(json!({
            "device":{"id":"i","key":"k","mailbox":"m"},
            "relay":null,
            "tailscale":tailscale,
        }))
        .unwrap()
    }
    #[test]
    fn tailscale_address_is_remembered_validated_and_forgotten() {
        let mut c = credential_for_test(None);
        assert_eq!(apply_tailscale(&mut c, &json!({"result":1})), Ok(false));
        assert_eq!(c.tailscale, None);
        let ts = json!({"tailscale":"https://100.122.13.118:49744"});
        assert_eq!(apply_tailscale(&mut c, &ts), Ok(true));
        assert_eq!(c.tailscale.as_deref(), Some("https://100.122.13.118:49744"));
        assert_eq!(apply_tailscale(&mut c, &ts), Ok(false));
        for bad in [
            json!("http://100.122.13.118:49744"),
            json!("https://192.168.1.2:49744"),
            json!(5),
        ] {
            assert!(apply_tailscale(&mut c, &json!({"tailscale":bad})).is_err());
            assert_eq!(
                c.tailscale.as_deref(),
                Some("https://100.122.13.118:49744"),
                "rejected value must not overwrite"
            );
        }
        assert_eq!(
            apply_tailscale(&mut c, &json!({"tailscale":null})),
            Ok(true)
        );
        assert_eq!(c.tailscale, None);
    }
    #[test]
    fn old_credentials_without_tailscale_still_load() {
        let c: Credential = serde_json::from_str(
            r#"{"device":{"id":"i","key":"k","mailbox":"m"},"relay":"https://r.example"}"#,
        )
        .unwrap();
        assert_eq!(c.tailscale, None);
    }
    #[test]
    fn snapshot_follows_the_fallback_flags_like_every_other_route() {
        assert_eq!(start_transport(false, false), Transport::Direct);
        assert_eq!(start_transport(false, true), Transport::Tailscale);
        assert_eq!(start_transport(true, false), Transport::Relay);
        assert_eq!(start_transport(true, true), Transport::Relay);
    }
    #[test]
    fn direct_probe_is_due_only_after_the_interval_and_is_rescheduled() {
        assert!(probe_due(0, 0));
        assert!(!probe_due(999, 1000));
        assert!(probe_due(1000, 1000));
        let next = next_probe_after(5_000);
        assert_eq!(next, 25_000);
        assert!(!probe_due(5_001, next));
        assert!(!probe_due(24_999, next));
        assert!(probe_due(25_000, next));
        assert_eq!(next_probe_after(u64::MAX), u64::MAX);
    }
    #[test]
    fn only_certainly_undelivered_requests_fall_through_to_the_relay() {
        assert!(tailscale_falls_through("/v1/reply", true));
        assert!(
            !tailscale_falls_through("/v1/reply", false),
            "uncertain mutation must not be retried"
        );
        assert!(!tailscale_falls_through("/v1/start", false));
        assert!(tailscale_falls_through("/v1/snapshot", false));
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
    #[test]
    fn transcribe_body_asks_for_smart_turn_only_for_call_recordings() {
        let call = transcribe_request_body(&json!("abc"), 10, true);
        assert_eq!(call["input"]["gate"], json!(true));
        assert_eq!(call["operation"], "transcribe");
        let dictation = transcribe_request_body(&json!("abc"), 10, false);
        assert!(dictation["input"].get("gate").is_none());
    }
}

/// Test/CI guard against touching the real Keychain. Lives in freddai-core, which is a desktop-only dependency, so iOS never blocks.
#[cfg(target_os = "macos")]
fn keychain_block_reason() -> Option<String> {
    freddai_core::google::store::real_keychain_block_reason()
}
#[cfg(target_os = "ios")]
fn keychain_block_reason() -> Option<String> {
    None
}

#[cfg(test)]
mod view_cache_identity_tests {
    use super::host_certificate_id;

    #[test]
    fn host_identity_is_a_stable_hash_of_the_certificate() {
        let a =
            host_certificate_id("-----BEGIN CERTIFICATE-----\nAAA\n-----END CERTIFICATE-----\n");
        assert_eq!(
            a,
            host_certificate_id("-----BEGIN CERTIFICATE-----\nAAA\n-----END CERTIFICATE-----")
        );
        assert_ne!(
            a,
            host_certificate_id("-----BEGIN CERTIFICATE-----\nBBB\n-----END CERTIFICATE-----")
        );
        assert_eq!(a.len(), 64);
    }
}
