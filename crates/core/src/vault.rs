//! Website-credential vault: a host-side broker between the user's saved website logins and the
//! agent. The agent only ever holds an opaque `handle`; passwords and full usernames never leave
//! the secret store except into the Tauri fill worker, which reads them itself with
//! [`secret_for`] (same user, same Keychain service) and types them into the embedded browser.
//!
//! # Storage (under `<root>/vault/`)
//! - secrets: macOS Keychain service `com.freddai.vault` (elsewhere `<root>/vault/secrets.json`,
//!   0600). Key = `<handle>`, value = JSON `{"username","password"}`.
//! - `index.json` (0600, atomic): non-secret [`Credential`] rows.
//! - `operations/<id>.json`: [`FillOperation`]. Created with `create_new` (the durable claim)
//!   before any state change or any input is typed. Updated atomically.
//! - `handoffs/<id>.json`: [`Handoff`].
//!
//! All timestamps are unix epoch **milliseconds** (`created_at`, `updated_at`, `lease_until`,
//! `last_used_at`, `resolved_at`). All JSON is snake_case.
//!
//! # Host methods (socket `host.sock`, `{version, method, params}`; results never carry secrets)
//! Desktop-only (the Tauri desktop process; companions/phones must refuse these):
//! - `vault_save {handle?, label, origin, username, password, selectors?:{username?,password?}}`
//!   -> [`Credential`] (the only method that carries a password; user-typed, desktop UI only).
//!   `handle` omitted creates `cred-<12 hex>`; given, it must exist (update). `username` and
//!   `password` both empty is a valid **session-only** login (the user signs in by hand in a
//!   Settings window and only the cookies matter; `Credential.has_password` is false). Exactly
//!   one empty is an error. When updating an existing `handle` with both empty, the stored
//!   secret, `username_hint` and `has_password` are kept unchanged (the Edit dialog's "keep
//!   the existing credentials"); only label/origin/selectors/`updated_at` change.
//! - `vault_delete {handle}` -> `{deleted:true, cancelled_operations:n}`. The desktop command
//!   additionally removes the `vault:<handle>` WKWebsiteDataStore (the signed-in session).
//! - `vault_fill_next {}` -> [`FillOperation`] (now `filling`, `lease_until` = now+30s) or `null`.
//!   The worker must report within the lease. No secret in the reply.
//! - `vault_fill_report {id, state: filled|submitted|session_applied|uncertain|origin_mismatch|
//!   failed, observed_url?, error?}` -> [`FillOperation`]. `failed` on a `submit` operation is
//!   stored as `uncertain`, except the two session errors ([`SESSION_EXPIRED_ERROR`],
//!   [`NO_SESSION_ERROR`]), which never typed or submitted anything and stay `failed`.
//!   `session_applied` is a terminal success state: the signed-in cookies of the credential
//!   were copied into the thread's browser session and the page showed no password field, so
//!   nothing was typed (it counts as a use, like `filled`). `filled` with an `observed_url` of a different origin is stored as
//!   `origin_mismatch`. Reports for an already-terminal operation are idempotent when the state
//!   matches, an error otherwise.
//!
//! Allowed from companions as well as desktop:
//! - `vault_list {}` -> `{credentials:[Credential]}` (index only)
//! - `vault_operations {limit?}` -> `{operations:[FillOperation]}` newest first (default 50, max 200)
//! - `vault_handoffs {}` -> `{waiting:[Handoff], recent:[Handoff]}` (recent = last 20 resolved)
//! - `vault_handoff_resolve {id, outcome: done|cancelled, note?}` -> [`Handoff`]
//!
//! # Sessions (cookie copy on use)
//! Each credential owns a browser data store `sha256("freddai-browser-session:vault:<handle>")[..16]`
//! in which the user signs in by hand (desktop command `vault_login_window {handle}`; the window
//! emits `vault-login-window-closed {handle}` when closed). Agent browsers use per-thread stores,
//! so on a fill the worker FIRST (after the origin check) copies the cookies whose domain matches
//! the credential's host (RFC 6265 domain-match, see the worker's `cookie_domain_matches`) from
//! that store into the thread webview's store and reloads the page. Then: no password field ->
//! `session_applied`; password field and a saved password -> the normal fill below; password
//! field and no saved password -> `failed` ([`SESSION_EXPIRED_ERROR`]); zero cookies copied and no
//! password -> `failed` ([`NO_SESSION_ERROR`]).
//!
//! The worker loop is: poll `vault_fill_next` (about every 500 ms); for a non-null operation read
//! the secret with [`secret_for`], confirm the live page of `browser_session` has exactly
//! `operation.origin` (see [`same_origin`]) BEFORE typing, fill (optionally using
//! `Credential.selectors`, available via `vault_list`), submit only if `operation.submit`, then
//! `vault_fill_report`. Report `origin_mismatch` without typing when the origin differs.
//!
//! # Snapshot
//! Every host `snapshot`, `snapshot_since` (including `unchanged` replies) and
//! `companion_snapshot` reply carries `vault_handoffs: [HandoffSummary]` (Waiting handoffs only:
//! `{id, thread, reason, url, created_at, state}`), added by [`attach_snapshot`].
//!
//! # Agent tools (MCP, never carry secrets)
//! `freddai_vault_list`, `freddai_vault_fill`, `freddai_vault_status`, `freddai_handoff_request`,
//! `freddai_handoff_status`; see [`tool_specs`]. Tool calls block up to 20 s polling every 250 ms
//! (the host serves every socket connection on its own thread/task) and otherwise return the
//! non-terminal state with a `next` hint; the agent polls with the `_status` tools.
//!
//! # Redaction
//! [`known_secrets`] (cached, refreshed on save/delete) lists every stored username and password.
//! [`redact_value`] replaces them (plus encoded forms) in any JSON value; `mcp::dispatch` applies
//! it to every tool result and error.
use crate::google::store::{write_atomic, SecretStore};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::{
    collections::HashMap,
    fs,
    path::{Path, PathBuf},
    sync::{Arc, Mutex},
    time::{Duration, Instant},
};

type R<T> = Result<T, String>;

/// Keychain service for vault secrets.
pub const KEYCHAIN_SERVICE: &str = "com.freddai.vault";
/// Worker error: the copied session no longer signs in and there is no password to sign in again.
pub const SESSION_EXPIRED_ERROR: &str =
    "Saved session expired. Sign in again from Settings → Website logins.";
/// Worker error: nothing to apply (no cookies) and no password saved.
pub const NO_SESSION_ERROR: &str = "No signed-in session or password saved for this login. Sign in from Settings → Website logins.";
/// A `Requested` operation nobody picked up expires after this long.
pub const REQUEST_TTL_MS: i64 = 2 * 60 * 1000;
/// Worker lease on a `Filling` operation.
pub const LEASE_MS: i64 = 30 * 1000;
/// A `Waiting` handoff expires after this long.
pub const HANDOFF_TTL_MS: i64 = 30 * 60 * 1000;
/// Terminal records are pruned after this long.
const KEEP_MS: i64 = 7 * 24 * 60 * 60 * 1000;
const WAIT_MS: u64 = 20_000;
const POLL_MS: u64 = 250;

/// Host methods that only the desktop process may call.
pub const DESKTOP_ONLY: [&str; 4] = [
    "vault_save",
    "vault_delete",
    "vault_fill_next",
    "vault_fill_report",
];
/// Host methods companions may call too.
pub const COMPANION_ALLOWED: [&str; 4] = [
    "vault_list",
    "vault_operations",
    "vault_handoffs",
    "vault_handoff_resolve",
];

pub const TOOL_NAMES: [&str; 5] = [
    "freddai_vault_list",
    "freddai_vault_fill",
    "freddai_vault_status",
    "freddai_handoff_request",
    "freddai_handoff_status",
];

static LOCK: Mutex<()> = Mutex::new(());

#[cfg(test)]
thread_local! {
    /// Tests inject an in-memory secret store here (like `mcp::TEST_GOOGLE`).
    pub(crate) static TEST_SECRETS: std::cell::RefCell<Option<Arc<dyn SecretStore>>> = const { std::cell::RefCell::new(None) };
    /// Tests advance the clock and shorten tool waits.
    static TEST_SKEW_MS: std::cell::Cell<i64> = const { std::cell::Cell::new(0) };
    static TEST_WAIT_MS: std::cell::Cell<Option<u64>> = const { std::cell::Cell::new(None) };
}

fn now_ms() -> i64 {
    let real = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0);
    #[cfg(test)]
    return real + TEST_SKEW_MS.with(|c| c.get());
    #[cfg(not(test))]
    real
}

fn wait_ms() -> u64 {
    #[cfg(test)]
    if let Some(ms) = TEST_WAIT_MS.with(|c| c.get()) {
        return ms;
    }
    WAIT_MS
}

fn event(name: &str, detail: Value) {
    eprintln!("{}", json!({"event": name, "detail": detail}));
}

fn short_id(prefix: &str) -> String {
    format!(
        "{prefix}-{}",
        &uuid::Uuid::new_v4().simple().to_string()[..12]
    )
}

// ------------------------------------------------------------------ origins

/// Normalize a URL to `scheme://host[:port]`: lowercase, no path/query/fragment, default port
/// dropped. https only, except http for localhost/127.0.0.1/[::1]. URLs with userinfo are rejected.
pub fn normalize_origin(url: &str) -> R<String> {
    let url = url.trim();
    if url.is_empty()
        || url
            .chars()
            .any(|c| c.is_whitespace() || c == '\\' || c.is_control())
    {
        return Err("Invalid origin".into());
    }
    let (scheme, rest) = url
        .split_once("://")
        .ok_or("Origin must start with https://")?;
    let scheme = scheme.to_ascii_lowercase();
    if scheme != "https" && scheme != "http" {
        return Err("Only https origins are supported".into());
    }
    let end = rest.find(['/', '?', '#']).unwrap_or(rest.len());
    let authority = &rest[..end];
    if authority.is_empty() || authority.contains('@') {
        return Err("Origin must be a host without credentials".into());
    }
    if !authority.is_ascii() {
        return Err("Use the punycode form of internationalized hosts".into());
    }
    let authority = authority.to_ascii_lowercase();
    let (host, port) = if let Some(stripped) = authority.strip_prefix('[') {
        let (h, after) = stripped.split_once(']').ok_or("Invalid IPv6 origin")?;
        let port = match after {
            "" => None,
            p => Some(p.strip_prefix(':').ok_or("Invalid origin port")?.to_owned()),
        };
        (format!("[{h}]"), port)
    } else {
        match authority.split_once(':') {
            Some((h, p)) => (h.to_owned(), Some(p.to_owned())),
            None => (authority.clone(), None),
        }
    };
    let host = host.trim_end_matches('.').to_owned();
    let bracketed = host.starts_with('[');
    if host.is_empty()
        || (!bracketed
            && !host
                .chars()
                .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '.'))
        || (bracketed
            && !host[1..host.len() - 1]
                .chars()
                .all(|c| c.is_ascii_hexdigit() || c == ':'))
    {
        return Err("Invalid origin host".into());
    }
    let local = matches!(host.as_str(), "localhost" | "127.0.0.1" | "[::1]")
        || host.ends_with(".localhost");
    if scheme == "http" && !local {
        return Err("Only https origins are supported (http is allowed for localhost only)".into());
    }
    let default = if scheme == "https" { 443 } else { 80 };
    let port = match port {
        None => None,
        Some(p) => {
            let n: u16 = p.parse().map_err(|_| "Invalid origin port".to_owned())?;
            (n != 0 && n != default).then_some(n)
        }
    };
    Ok(match port {
        Some(p) => format!("{scheme}://{host}:{p}"),
        None => format!("{scheme}://{host}"),
    })
}

/// True when both URLs normalize and have exactly the same origin.
pub fn same_origin(a: &str, b: &str) -> bool {
    matches!((normalize_origin(a), normalize_origin(b)), (Ok(x), Ok(y)) if x == y)
}

// ------------------------------------------------------------------ secrets

/// A stored login. Never serialize, log or return this.
#[derive(Clone)]
pub struct Secret {
    pub username: String,
    pub password: String,
}
impl std::fmt::Debug for Secret {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("Secret(..)")
    }
}

/// The vault's secret store: Keychain `com.freddai.vault` on macOS, `<root>/vault/secrets.json`
/// (0600) elsewhere.
pub fn secret_store(root: &Path) -> Arc<dyn SecretStore> {
    #[cfg(test)]
    if let Some(store) = TEST_SECRETS.with(|c| c.borrow().clone()) {
        return store;
    }
    #[cfg(target_os = "macos")]
    {
        let _ = root;
        Arc::new(crate::google::store::KeychainSecretStore::with_service(
            KEYCHAIN_SERVICE,
        ))
    }
    #[cfg(not(target_os = "macos"))]
    {
        Arc::new(crate::google::store::FileSecretStore::at(
            root.join("vault").join("secrets.json"),
        ))
    }
}

/// Read the secret for `handle`. Used by the Tauri fill worker; never exposed over the socket.
pub fn secret_for(root: &Path, handle: &str) -> R<Option<Secret>> {
    let Some(raw) = secret_store(root).get(handle)? else {
        return Ok(None);
    };
    let v: Value = serde_json::from_str(&raw)
        .map_err(|_| format!("Stored secret for {handle} is unreadable"))?;
    match (v["username"].as_str(), v["password"].as_str()) {
        (Some(u), Some(p)) => Ok(Some(Secret {
            username: u.into(),
            password: p.into(),
        })),
        _ => Err(format!("Stored secret for {handle} is incomplete")),
    }
}

static KNOWN: Mutex<Option<HashMap<PathBuf, Vec<String>>>> = Mutex::new(None);

/// Loads every stored username/password. The bool is false when anything could not be read: such a
/// partial set is returned for this call but never cached, so redaction is retried next time.
fn load_known(root: &Path) -> (Vec<String>, bool) {
    let mut out = Vec::new();
    let mut ok = true;
    match read_index(root) {
        Ok(index) => {
            for c in index.credentials {
                match secret_for(root, &c.handle) {
                    Ok(Some(s)) => {
                        out.push(s.username);
                        out.push(s.password);
                    }
                    Ok(None) => {}
                    Err(e) => {
                        ok = false;
                        log_known_failure(json!({"handle": c.handle, "error": e}));
                    }
                }
            }
        }
        Err(e) => {
            ok = false;
            log_known_failure(json!({"error": e}));
        }
    }
    // The OpenRouter key (hosted models) is a transcript secret too.
    match crate::openrouter::stored_key(root) {
        Ok(k) => out.extend(k),
        Err(e) => {
            ok = false;
            log_known_failure(json!({"openrouter": e}));
        }
    }
    // Service-connector API keys must never reach a transcript either.
    match crate::connectors::redaction_secrets(root) {
        Ok(v) => out.extend(v),
        Err(e) => {
            ok = false;
            log_known_failure(json!({"connectors": e}));
        }
    }
    out.retain(|s| !s.is_empty());
    out.sort();
    out.dedup();
    (out, ok)
}
/// Logged once per outage (not on every retry); cleared by the next successful load.
static KNOWN_FAILURE_LOGGED: std::sync::atomic::AtomicBool =
    std::sync::atomic::AtomicBool::new(false);
fn log_known_failure(detail: Value) {
    if !KNOWN_FAILURE_LOGGED.swap(true, std::sync::atomic::Ordering::Relaxed) {
        event("vault.known_secrets_failed", detail);
    }
}

fn refresh_known(root: &Path) -> (Vec<String>, bool) {
    let (fresh, ok) = load_known(root);
    let mut g = KNOWN.lock().unwrap_or_else(|e| e.into_inner());
    let m = g.get_or_insert_with(HashMap::new);
    if ok {
        KNOWN_FAILURE_LOGGED.store(false, std::sync::atomic::Ordering::Relaxed);
        m.insert(root.to_path_buf(), fresh.clone());
    } else {
        m.remove(root); // never cache a failed read as "no secrets"
    }
    (fresh, ok)
}

/// Drop the cached secret set so the next redaction reloads it (connector credential changed).
pub fn refresh_known_secrets(root: &Path) {
    refresh_known(root);
}

/// Every stored username and password (cached in-process; loaded lazily; refreshed on save/delete).
pub fn known_secrets(root: &Path) -> Vec<String> {
    known_secrets_status(root).0
}
/// [`known_secrets`] plus whether the set is complete. False means the secret store could not be
/// read (redaction is best-effort until it can; the next call retries).
pub fn known_secrets_status(root: &Path) -> (Vec<String>, bool) {
    if let Some(v) = KNOWN
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .as_ref()
        .and_then(|m| m.get(root))
    {
        return (v.clone(), true);
    }
    refresh_known(root)
}

/// Replace every stored secret (and URL/base64 forms) in every string of `value`. Exact-secret
/// replacement only: shape-based masking would mangle ids and URLs in ordinary tool results.
pub fn redact_value(root: &Path, value: &mut Value) {
    let secrets = known_secrets(root);
    if secrets.is_empty() {
        return;
    }
    let refs: Vec<&str> = secrets.iter().map(String::as_str).collect();
    fn walk(v: &mut Value, refs: &[&str]) {
        match v {
            Value::String(s) => *s = crate::redact::redact_known(s, refs),
            Value::Array(a) => a.iter_mut().for_each(|x| walk(x, refs)),
            Value::Object(m) => m.values_mut().for_each(|x| walk(x, refs)),
            _ => {}
        }
    }
    walk(value, &refs);
}

/// [`redact_value`] for plain text (errors).
pub fn redact_text(root: &Path, text: &str) -> String {
    let secrets = known_secrets(root);
    let refs: Vec<&str> = secrets.iter().map(String::as_str).collect();
    crate::redact::redact_known(text, &refs)
}

// ------------------------------------------------------------------ files

fn vault_dir(root: &Path) -> PathBuf {
    root.join("vault")
}
fn index_path(root: &Path) -> PathBuf {
    vault_dir(root).join("index.json")
}
fn ops_dir(root: &Path) -> PathBuf {
    vault_dir(root).join("operations")
}
fn handoffs_dir(root: &Path) -> PathBuf {
    vault_dir(root).join("handoffs")
}

/// Create a new file exclusively (0600) and write `bytes`; fails if it exists.
fn create_new(path: &Path, bytes: &[u8]) -> R<()> {
    use std::io::Write;
    fs::create_dir_all(path.parent().ok_or("Invalid path")?)
        .map_err(|e| format!("Cannot create vault dir: {e}"))?;
    let mut opts = fs::OpenOptions::new();
    opts.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        opts.mode(0o600);
    }
    let mut f = opts
        .open(path)
        .map_err(|e| format!("Cannot create {}: {e}", path.display()))?;
    f.write_all(bytes)
        .and_then(|_| f.sync_all())
        .map_err(|e| format!("Cannot write {}: {e}", path.display()))
}

fn write_json<T: Serialize>(path: &Path, v: &T) -> R<()> {
    write_atomic(
        path,
        &serde_json::to_vec_pretty(v).map_err(|e| e.to_string())?,
        true,
    )
}

fn read_dir_json<T: for<'de> Deserialize<'de>>(dir: &Path) -> Vec<T> {
    let Ok(rd) = fs::read_dir(dir) else {
        return Vec::new();
    };
    let mut out = Vec::new();
    for entry in rd.flatten() {
        let p = entry.path();
        if p.extension().and_then(|e| e.to_str()) != Some("json") {
            continue;
        }
        match fs::read_to_string(&p)
            .map_err(|e| e.to_string())
            .and_then(|t| serde_json::from_str::<T>(&t).map_err(|e| e.to_string()))
        {
            Ok(v) => out.push(v),
            Err(e) => event(
                "vault.record_unreadable",
                json!({"path": p.display().to_string(), "error": e}),
            ),
        }
    }
    out
}

fn valid_id(id: &str) -> bool {
    !id.is_empty() && id.len() <= 64 && id.chars().all(|c| c.is_ascii_alphanumeric() || c == '-')
}

// ------------------------------------------------------------------ credentials

#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
pub struct Selectors {
    #[serde(default)]
    pub username: Option<String>,
    #[serde(default)]
    pub password: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct Credential {
    pub handle: String,
    pub label: String,
    pub origin: String,
    pub username_hint: String,
    /// False for a session-only login (no username/password saved). Rows written before this
    /// field existed always had a password.
    #[serde(default = "yes")]
    pub has_password: bool,
    #[serde(default)]
    pub selectors: Selectors,
    pub created_at: i64,
    pub updated_at: i64,
    pub last_used_at: Option<i64>,
    pub use_count: u64,
}

fn yes() -> bool {
    true
}

#[derive(Default, Serialize, Deserialize)]
struct Index {
    #[serde(default)]
    credentials: Vec<Credential>,
}

fn read_index(root: &Path) -> R<Index> {
    match fs::read_to_string(index_path(root)) {
        Ok(t) if t.trim().is_empty() => Ok(Index::default()),
        Ok(t) => serde_json::from_str(&t).map_err(|e| format!("Vault index is corrupt: {e}")),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(Index::default()),
        Err(e) => Err(format!("Cannot read vault index: {e}")),
    }
}

fn write_index(root: &Path, index: &Index) -> R<()> {
    write_json(&index_path(root), index)
}

pub fn credentials(root: &Path) -> R<Vec<Credential>> {
    let _g = LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let mut v = read_index(root)?.credentials;
    v.sort_by(|a, b| {
        a.label
            .to_lowercase()
            .cmp(&b.label.to_lowercase())
            .then(a.handle.cmp(&b.handle))
    });
    Ok(v)
}

fn hint(username: &str) -> String {
    if username.is_empty() {
        return String::new();
    }
    format!(
        "{}…",
        username
            .chars()
            .next()
            .map(String::from)
            .unwrap_or_default()
    )
}

#[derive(Clone, Debug, Default)]
pub struct SaveArgs {
    pub handle: Option<String>,
    pub label: String,
    pub origin: String,
    pub username: String,
    pub password: String,
    pub selectors: Selectors,
}

fn clean_selector(s: Option<String>) -> R<Option<String>> {
    match s.map(|s| s.trim().to_owned()).filter(|s| !s.is_empty()) {
        Some(s) if s.len() > 500 => Err("Selector is too long".into()),
        other => Ok(other),
    }
}

pub fn save(root: &Path, args: SaveArgs) -> R<Credential> {
    let label = args.label.trim().to_owned();
    if label.is_empty() || label.len() > 200 {
        return Err("label must contain 1-200 characters".into());
    }
    if args.username.is_empty() != args.password.is_empty() {
        return Err("Enter both username and password, or leave both empty to use only the signed-in session.".into());
    }
    let has_password = !args.password.is_empty();
    let origin = normalize_origin(&args.origin)?;
    let selectors = Selectors {
        username: clean_selector(args.selectors.username)?,
        password: clean_selector(args.selectors.password)?,
    };
    let _g = LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let mut index = read_index(root)?;
    let now = now_ms();
    let existing = match &args.handle {
        Some(h) => Some(
            index
                .credentials
                .iter()
                .position(|c| &c.handle == h)
                .ok_or_else(|| format!("Unknown credential {h}"))?,
        ),
        None => None,
    };
    let handle = args.handle.clone().unwrap_or_else(|| short_id("cred"));
    let secrets = secret_store(root);
    let previous = secrets.get(&handle)?;
    // Editing an existing credential with both fields empty means "keep the saved credentials".
    let keep_secret = existing.is_some() && args.username.is_empty() && args.password.is_empty();
    if !keep_secret {
        secrets.set(
            &handle,
            &json!({"username": args.username, "password": args.password}).to_string(),
        )?;
    }
    let credential = match existing {
        Some(i) => {
            let c = &mut index.credentials[i];
            c.label = label;
            c.origin = origin;
            if !keep_secret {
                c.username_hint = hint(&args.username);
                c.has_password = has_password;
            }
            c.selectors = selectors;
            c.updated_at = now;
            c.clone()
        }
        None => {
            let c = Credential {
                handle: handle.clone(),
                label,
                origin,
                username_hint: hint(&args.username),
                has_password,
                selectors,
                created_at: now,
                updated_at: now,
                last_used_at: None,
                use_count: 0,
            };
            index.credentials.push(c.clone());
            c
        }
    };
    if let Err(e) = write_index(root, &index) {
        // Roll the secret back so the index and the store never disagree.
        let _ = match previous {
            Some(p) => secrets.set(&handle, &p),
            None => secrets.delete(&handle),
        };
        return Err(e);
    }
    refresh_known(root);
    Ok(credential)
}

pub fn delete(root: &Path, handle: &str) -> R<Value> {
    let _g = LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let mut index = read_index(root)?;
    let before = index.credentials.len();
    index.credentials.retain(|c| c.handle != handle);
    if index.credentials.len() == before {
        return Err(format!("Unknown credential {handle}"));
    }
    secret_store(root).delete(handle)?;
    write_index(root, &index)?;
    let now = now_ms();
    let mut cancelled = 0;
    for mut op in read_ops(root) {
        if op.handle == handle && !op.state.is_terminal() {
            op.state = OpState::Cancelled;
            op.lease_until = None;
            op.error = Some("The credential was deleted".into());
            op.updated_at = now;
            write_json(&ops_dir(root).join(format!("{}.json", op.id)), &op)?;
            cancelled += 1;
        }
    }
    refresh_known(root);
    Ok(json!({"deleted": true, "cancelled_operations": cancelled}))
}

// ------------------------------------------------------------------ fill operations

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum OpState {
    Requested,
    Filling,
    Filled,
    Submitted,
    /// Terminal success: the signed-in session's cookies were applied to the thread's browser and
    /// no password field remained, so nothing was typed.
    SessionApplied,
    Uncertain,
    OriginMismatch,
    Cancelled,
    Failed,
    Expired,
}
impl OpState {
    pub fn is_terminal(self) -> bool {
        !matches!(self, OpState::Requested | OpState::Filling)
    }
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct FillOperation {
    pub id: String,
    pub request_id: Option<String>,
    pub handle: String,
    pub origin: String,
    /// The embedded browser profile string the UI uses, e.g. `thread:<id>:<profile>`.
    pub browser_session: String,
    pub thread: Option<String>,
    pub project: Option<String>,
    pub submit: bool,
    pub state: OpState,
    pub lease_until: Option<i64>,
    pub observed_url: Option<String>,
    pub error: Option<String>,
    /// How many times a worker has leased this operation.
    #[serde(default)]
    pub attempts: u32,
    pub created_at: i64,
    pub updated_at: i64,
}

fn read_ops(root: &Path) -> Vec<FillOperation> {
    read_dir_json(&ops_dir(root))
}

fn op_path(root: &Path, id: &str) -> PathBuf {
    ops_dir(root).join(format!("{id}.json"))
}

/// Apply time-based transitions and prune old terminal records. Lock must be held.
fn sweep_ops(root: &Path, now: i64) {
    for mut op in read_ops(root) {
        let before = op.state;
        if op.state.is_terminal() {
            if now - op.updated_at > KEEP_MS {
                let _ = fs::remove_file(op_path(root, &op.id));
            }
            continue;
        }
        match op.state {
            OpState::Requested if now - op.updated_at > REQUEST_TTL_MS => {
                op.state = OpState::Expired;
                op.error = Some("No fill worker picked this up within 2 minutes (is the Freddai desktop app open?)".into());
            }
            OpState::Filling if op.lease_until.is_some_and(|l| l < now) => {
                op.lease_until = None;
                if op.submit {
                    // The worker may have submitted before it vanished: never retry automatically.
                    op.state = OpState::Uncertain;
                    op.error =
                        Some("fill worker did not report; the form may have been submitted".into());
                } else if op.attempts <= 1 {
                    op.state = OpState::Requested;
                } else {
                    op.state = OpState::Failed;
                    op.error = Some("fill worker did not report".into());
                }
            }
            _ => {}
        }
        if op.state != before {
            op.updated_at = now;
            if let Err(e) = write_json(&op_path(root, &op.id), &op) {
                event(
                    "vault.sweep_failed",
                    json!({"operation": op.id, "error": e}),
                );
            } else {
                event(
                    "vault.operation_transition",
                    json!({"operation": op.id, "from": before, "to": op.state}),
                );
            }
        }
    }
}

#[derive(Clone, Debug, Default)]
pub struct FillRequest {
    pub request_id: Option<String>,
    pub handle: String,
    pub browser_session: String,
    pub thread: Option<String>,
    pub project: Option<String>,
    pub submit: bool,
}

/// An MCP caller (thread known) may only use browser sessions of its own thread (`thread:<id>:...`)
/// or of its own project (`project:<projectId>:<profile>`, shared with the user's Browser pane
/// across that project's threads). Never another thread's or another project's session.
pub fn require_thread_session(thread: &str, project: Option<&str>, session: &str) -> R<()> {
    if !thread.is_empty() && session.starts_with(&format!("thread:{thread}:")) {
        return Ok(());
    }
    if let Some(project) = project.filter(|p| !p.is_empty()) {
        if session
            .strip_prefix(&format!("project:{project}:"))
            .is_some_and(|profile| !profile.is_empty())
        {
            return Ok(());
        }
        return Err(format!("browser_session belongs to a different thread or project: it must start with thread:{thread}: (your own thread's session) or be project:{project}:<profile> (your project's shared session)"));
    }
    Err(format!("browser_session belongs to a different thread: it must start with thread:{thread}: (your own thread's session)"))
}

/// Claim a fill. The operation file is created (`create_new`) before anything else can see it,
/// so a crash can never leave a half-typed login without a record.
pub fn request_fill(root: &Path, req: FillRequest) -> R<FillOperation> {
    let session = req.browser_session.trim().to_owned();
    if session.is_empty() || session.len() > 300 {
        return Err("browser_session is required".into());
    }
    if let Some(thread) = req.thread.as_deref() {
        require_thread_session(thread, req.project.as_deref(), &session)?;
    }
    let _g = LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let now = now_ms();
    sweep_ops(root, now);
    let ops = read_ops(root);
    if let Some(rid) = req.request_id.as_deref() {
        if let Some(existing) = ops.iter().find(|o| o.request_id.as_deref() == Some(rid)) {
            return if existing.handle == req.handle && existing.browser_session == session {
                Ok(existing.clone())
            } else {
                Err(format!(
                    "request_id {rid} was already used for a different fill; use a new request_id"
                ))
            };
        }
    }
    if let Some(active) = ops
        .iter()
        .find(|o| o.browser_session == session && !o.state.is_terminal())
    {
        // A project session is shared by its threads: never hand one thread another thread's fill.
        if active.thread != req.thread {
            return Err(format!("Fill {} from another thread is still in progress for this shared browser session; wait for it to finish", active.id));
        }
        return Ok(active.clone());
    }
    let credential = read_index(root)?
        .credentials
        .into_iter()
        .find(|c| c.handle == req.handle)
        .ok_or_else(|| format!("Unknown credential {}; call freddai_vault_list", req.handle))?;
    let op = FillOperation {
        id: short_id("fill"),
        request_id: req.request_id,
        handle: credential.handle,
        origin: credential.origin,
        browser_session: session,
        thread: req.thread,
        project: req.project,
        submit: req.submit,
        state: OpState::Requested,
        lease_until: None,
        observed_url: None,
        error: None,
        attempts: 0,
        created_at: now,
        updated_at: now,
    };
    create_new(
        &op_path(root, &op.id),
        &serde_json::to_vec_pretty(&op).map_err(|e| e.to_string())?,
    )?;
    Ok(op)
}

pub fn get_operation(root: &Path, id: &str) -> R<FillOperation> {
    if !valid_id(id) {
        return Err("Unknown operation".into());
    }
    let _g = LOCK.lock().unwrap_or_else(|e| e.into_inner());
    sweep_ops(root, now_ms());
    let text = fs::read_to_string(op_path(root, id)).map_err(|_| "Unknown operation".to_owned())?;
    serde_json::from_str(&text).map_err(|e| format!("Operation {id} is unreadable: {e}"))
}

pub fn operations(root: &Path, limit: usize) -> Vec<FillOperation> {
    let _g = LOCK.lock().unwrap_or_else(|e| e.into_inner());
    sweep_ops(root, now_ms());
    let mut v = read_ops(root);
    v.sort_by(|a, b| b.created_at.cmp(&a.created_at).then(b.id.cmp(&a.id)));
    v.truncate(limit);
    v
}

/// Lease the oldest `Requested` operation to the fill worker.
pub fn fill_next(root: &Path) -> R<Option<FillOperation>> {
    let _g = LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let now = now_ms();
    sweep_ops(root, now);
    let index = read_index(root)?;
    let mut queued: Vec<FillOperation> = read_ops(root)
        .into_iter()
        .filter(|o| o.state == OpState::Requested)
        .collect();
    queued.sort_by(|a, b| a.created_at.cmp(&b.created_at).then(a.id.cmp(&b.id)));
    for mut op in queued {
        let Some(cred) = index.credentials.iter().find(|c| c.handle == op.handle) else {
            op.state = OpState::Cancelled;
            op.error = Some("The credential no longer exists".into());
            op.updated_at = now;
            write_json(&op_path(root, &op.id), &op)?;
            continue;
        };
        // The operation pinned the origin at request time; a credential edited since must not be typed anywhere else.
        if cred.origin != op.origin {
            op.state = OpState::Failed;
            op.error = Some("credential changed".into());
            op.updated_at = now;
            write_json(&op_path(root, &op.id), &op)?;
            continue;
        }
        op.state = OpState::Filling;
        op.lease_until = Some(now + LEASE_MS);
        op.attempts += 1;
        op.updated_at = now;
        write_json(&op_path(root, &op.id), &op)?;
        return Ok(Some(op));
    }
    Ok(None)
}

/// The worker's terminal report.
pub fn fill_report(
    root: &Path,
    id: &str,
    state: &str,
    observed_url: Option<String>,
    error: Option<String>,
) -> R<FillOperation> {
    let reported = match state {
        "filled" => OpState::Filled,
        "submitted" => OpState::Submitted,
        "session_applied" => OpState::SessionApplied,
        "uncertain" => OpState::Uncertain,
        "origin_mismatch" => OpState::OriginMismatch,
        "failed" => OpState::Failed,
        other => return Err(format!("Invalid state {other}: expected filled, submitted, session_applied, uncertain, origin_mismatch or failed")),
    };
    if !valid_id(id) {
        return Err("Unknown operation".into());
    }
    let error = error.map(|e| redact_text(root, &e).chars().take(500).collect::<String>());
    let observed_url =
        observed_url.map(|u| redact_text(root, &u).chars().take(2000).collect::<String>());
    let _g = LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let now = now_ms();
    // Sweep first so a lapsed lease has already been resolved; a late report on a re-queued
    // operation is still accepted below.
    sweep_ops(root, now);
    let text = fs::read_to_string(op_path(root, id)).map_err(|_| "Unknown operation".to_owned())?;
    let mut op: FillOperation =
        serde_json::from_str(&text).map_err(|e| format!("Operation {id} is unreadable: {e}"))?;
    let mut target = reported;
    let session_error = error
        .as_deref()
        .is_some_and(|e| e == SESSION_EXPIRED_ERROR || e == NO_SESSION_ERROR);
    if target == OpState::Failed && op.submit && !session_error {
        target = OpState::Uncertain;
    }
    if matches!(target, OpState::Filled | OpState::SessionApplied)
        && observed_url
            .as_deref()
            .is_some_and(|u| !same_origin(u, &op.origin))
    {
        target = OpState::OriginMismatch;
    }
    if op.state.is_terminal() {
        return if op.state == target {
            Ok(op)
        } else {
            Err(format!("Operation {id} is already {:?}", op.state))
        };
    }
    op.state = target;
    op.lease_until = None;
    op.observed_url = observed_url;
    op.error = error;
    if target == OpState::Uncertain && reported == OpState::Failed && op.error.is_none() {
        op.error = Some(
            "The fill failed after a submit was requested; the form may have been submitted".into(),
        );
    }
    op.updated_at = now;
    write_json(&op_path(root, id), &op)?;
    if matches!(
        target,
        OpState::Filled | OpState::Submitted | OpState::SessionApplied
    ) {
        let mut index = read_index(root)?;
        if let Some(c) = index.credentials.iter_mut().find(|c| c.handle == op.handle) {
            c.last_used_at = Some(now);
            c.use_count += 1;
            write_index(root, &index)?;
        }
    }
    event(
        "vault.operation_transition",
        json!({"operation": op.id, "to": op.state}),
    );
    Ok(op)
}

// ------------------------------------------------------------------ handoffs

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Reason {
    Captcha,
    TwoFactor,
    Login,
    Other,
}
impl Reason {
    fn parse(s: &str) -> R<Self> {
        match s {
            "captcha" => Ok(Reason::Captcha),
            "two_factor" => Ok(Reason::TwoFactor),
            "login" => Ok(Reason::Login),
            "other" => Ok(Reason::Other),
            _ => Err("reason must be captcha, two_factor, login or other".into()),
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum HandoffState {
    Waiting,
    Done,
    Cancelled,
    Expired,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct Handoff {
    pub id: String,
    pub request_id: Option<String>,
    pub thread: Option<String>,
    pub project: Option<String>,
    pub reason: Reason,
    pub url: Option<String>,
    pub browser_session: Option<String>,
    /// The agent's explanation (redacted).
    pub note: String,
    pub state: HandoffState,
    pub created_at: i64,
    pub resolved_at: Option<i64>,
    pub resolution_note: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct HandoffSummary {
    pub id: String,
    pub thread: Option<String>,
    pub reason: Reason,
    pub url: Option<String>,
    pub created_at: i64,
    pub state: HandoffState,
    pub note: String,
}

fn read_handoffs(root: &Path) -> Vec<Handoff> {
    read_dir_json(&handoffs_dir(root))
}
fn handoff_path(root: &Path, id: &str) -> PathBuf {
    handoffs_dir(root).join(format!("{id}.json"))
}

fn sweep_handoffs(root: &Path, now: i64) {
    for mut h in read_handoffs(root) {
        if h.state == HandoffState::Waiting && now - h.created_at > HANDOFF_TTL_MS {
            h.state = HandoffState::Expired;
            h.resolved_at = Some(now);
            if write_json(&handoff_path(root, &h.id), &h).is_ok() {
                invalidate_summaries(root);
            }
        } else if h.state != HandoffState::Waiting
            && now - h.resolved_at.unwrap_or(h.created_at) > KEEP_MS
        {
            let _ = fs::remove_file(handoff_path(root, &h.id));
        }
    }
}

#[derive(Clone, Debug, Default)]
pub struct HandoffRequest {
    pub request_id: Option<String>,
    pub thread: Option<String>,
    pub project: Option<String>,
    pub reason: String,
    pub url: Option<String>,
    pub browser_session: Option<String>,
    pub note: String,
}

pub fn request_handoff(root: &Path, req: HandoffRequest) -> R<Handoff> {
    let reason = Reason::parse(&req.reason)?;
    if let (Some(thread), Some(session)) = (req.thread.as_deref(), req.browser_session.as_deref()) {
        require_thread_session(thread, req.project.as_deref(), session)?;
    }
    if req.note.trim().is_empty() {
        return Err("note is required: tell the user what you need them to do".into());
    }
    let _g = LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let now = now_ms();
    sweep_handoffs(root, now);
    let all = read_handoffs(root);
    if let Some(rid) = req.request_id.as_deref() {
        if let Some(existing) = all.iter().find(|h| h.request_id.as_deref() == Some(rid)) {
            return if existing.thread == req.thread {
                Ok(existing.clone())
            } else {
                Err(format!(
                    "request_id {rid} was already used for a different handoff"
                ))
            };
        }
    }
    if let Some(waiting) = all
        .iter()
        .find(|h| h.state == HandoffState::Waiting && h.thread == req.thread)
    {
        return Ok(waiting.clone());
    }
    let note = redact_text(root, req.note.trim())
        .chars()
        .take(2000)
        .collect::<String>();
    let h = Handoff {
        id: short_id("ho"),
        request_id: req.request_id,
        thread: req.thread,
        project: req.project,
        reason,
        url: req
            .url
            .map(|u| redact_text(root, &u).chars().take(2000).collect()),
        browser_session: req.browser_session,
        note,
        state: HandoffState::Waiting,
        created_at: now,
        resolved_at: None,
        resolution_note: None,
    };
    create_new(
        &handoff_path(root, &h.id),
        &serde_json::to_vec_pretty(&h).map_err(|e| e.to_string())?,
    )?;
    invalidate_summaries(root);
    Ok(h)
}

pub fn get_handoff(root: &Path, id: &str) -> R<Handoff> {
    if !valid_id(id) {
        return Err("Unknown handoff".into());
    }
    let _g = LOCK.lock().unwrap_or_else(|e| e.into_inner());
    sweep_handoffs(root, now_ms());
    let text =
        fs::read_to_string(handoff_path(root, id)).map_err(|_| "Unknown handoff".to_owned())?;
    serde_json::from_str(&text).map_err(|e| format!("Handoff {id} is unreadable: {e}"))
}

/// `(waiting, last 20 resolved)`.
pub fn handoffs(root: &Path) -> (Vec<Handoff>, Vec<Handoff>) {
    let _g = LOCK.lock().unwrap_or_else(|e| e.into_inner());
    sweep_handoffs(root, now_ms());
    let (mut waiting, mut recent): (Vec<_>, Vec<_>) = read_handoffs(root)
        .into_iter()
        .partition(|h| h.state == HandoffState::Waiting);
    waiting.sort_by(|a, b| a.created_at.cmp(&b.created_at).then(a.id.cmp(&b.id)));
    recent.sort_by(|a, b| b.resolved_at.cmp(&a.resolved_at).then(b.id.cmp(&a.id)));
    recent.truncate(20);
    (waiting, recent)
}

pub fn resolve_handoff(root: &Path, id: &str, outcome: &str, note: Option<String>) -> R<Handoff> {
    let target = match outcome {
        "done" => HandoffState::Done,
        "cancelled" => HandoffState::Cancelled,
        _ => return Err("outcome must be done or cancelled".into()),
    };
    if !valid_id(id) {
        return Err("Unknown handoff".into());
    }
    let _g = LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let now = now_ms();
    sweep_handoffs(root, now);
    let text =
        fs::read_to_string(handoff_path(root, id)).map_err(|_| "Unknown handoff".to_owned())?;
    let mut h: Handoff =
        serde_json::from_str(&text).map_err(|e| format!("Handoff {id} is unreadable: {e}"))?;
    if h.state != HandoffState::Waiting {
        return if h.state == target {
            Ok(h)
        } else {
            Err(format!("Handoff {id} is already {:?}", h.state))
        };
    }
    h.state = target;
    h.resolved_at = Some(now);
    h.resolution_note = note
        .map(|n| redact_text(root, n.trim()).chars().take(1000).collect())
        .filter(|n: &String| !n.is_empty());
    write_json(&handoff_path(root, id), &h)?;
    invalidate_summaries(root);
    Ok(h)
}

// ------------------------------------------------------------------ snapshot

type SummaryCache = Mutex<HashMap<PathBuf, (Instant, Vec<HandoffSummary>)>>;
static SUMMARIES: std::sync::OnceLock<SummaryCache> = std::sync::OnceLock::new();

fn summaries_cache() -> &'static SummaryCache {
    SUMMARIES.get_or_init(|| Mutex::new(HashMap::new()))
}
fn invalidate_summaries(root: &Path) {
    summaries_cache()
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .remove(root);
}

/// Waiting handoffs as the snapshot carries them (cached for 2 s; invalidated on every change).
pub fn handoff_summaries(root: &Path) -> Vec<HandoffSummary> {
    {
        let cache = summaries_cache().lock().unwrap_or_else(|e| e.into_inner());
        if let Some((at, v)) = cache.get(root) {
            if at.elapsed() < Duration::from_secs(2) {
                return v.clone();
            }
        }
    }
    let (waiting, _) = handoffs(root);
    let v: Vec<HandoffSummary> = waiting
        .into_iter()
        .map(|h| HandoffSummary {
            id: h.id,
            thread: h.thread,
            reason: h.reason,
            url: h.url,
            created_at: h.created_at,
            state: h.state,
            note: h.note,
        })
        .collect();
    summaries_cache()
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .insert(root.to_path_buf(), (Instant::now(), v.clone()));
    v
}

/// Add `vault_handoffs` to a snapshot object.
pub fn attach_snapshot(root: &Path, snapshot: &mut Value) {
    if let Some(o) = snapshot.as_object_mut() {
        o.insert("vault_handoffs".into(), json!(handoff_summaries(root)));
    }
}

// ------------------------------------------------------------------ host methods

pub fn is_host_command(method: &str) -> bool {
    DESKTOP_ONLY.contains(&method) || COMPANION_ALLOWED.contains(&method)
}

fn str_param<'a>(p: &'a Value, key: &str) -> R<&'a str> {
    p[key]
        .as_str()
        .filter(|s| !s.trim().is_empty())
        .ok_or_else(|| format!("Missing {key}"))
}
fn opt_param(p: &Value, key: &str) -> Option<String> {
    p[key]
        .as_str()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_owned)
}

/// Entry point used by `host::dispatch` for the `vault_*` methods.
pub fn host_call(root: &Path, method: &str, p: &Value) -> R<Value> {
    match method {
        "vault_list" => Ok(json!({"credentials": credentials(root)?})),
        "vault_save" => {
            let selectors = Selectors {
                username: opt_param(&p["selectors"], "username"),
                password: opt_param(&p["selectors"], "password"),
            };
            let c = save(
                root,
                SaveArgs {
                    handle: opt_param(p, "handle"),
                    label: str_param(p, "label")?.into(),
                    origin: str_param(p, "origin")?.into(),
                    username: p["username"].as_str().unwrap_or("").into(),
                    password: p["password"].as_str().unwrap_or("").into(),
                    selectors,
                },
            )?;
            Ok(json!(c))
        }
        "vault_delete" => delete(root, str_param(p, "handle")?),
        "vault_operations" => {
            let limit = p["limit"].as_u64().unwrap_or(50).clamp(1, 200) as usize;
            Ok(json!({"operations": operations(root, limit)}))
        }
        "vault_fill_next" => Ok(match fill_next(root)? {
            Some(op) => json!(op),
            None => Value::Null,
        }),
        "vault_fill_report" => Ok(json!(fill_report(
            root,
            str_param(p, "id")?,
            str_param(p, "state")?,
            opt_param(p, "observed_url"),
            opt_param(p, "error")
        )?)),
        "vault_handoffs" => {
            let (waiting, recent) = handoffs(root);
            Ok(json!({"waiting": waiting, "recent": recent}))
        }
        "vault_handoff_resolve" => Ok(json!(resolve_handoff(
            root,
            str_param(p, "id")?,
            str_param(p, "outcome")?,
            opt_param(p, "note")
        )?)),
        _ => Err(format!("Unknown vault method {method}")),
    }
}

// ------------------------------------------------------------------ agent tools

const NEVER: &str = "You never receive the password or the full username, and must never ask the user to paste a password into chat: use the vault or a handoff instead.";

/// The five agent tools (added to the base catalog by `mcp::tools_for`).
pub fn tool_specs() -> Vec<Value> {
    let text = json!({"type":"string","minLength":1});
    vec![
        crate::mcp::tool(
            "freddai_vault_list",
            &format!("List website logins the user saved in Freddai's vault: opaque handle, label, origin and a one-character username hint only. Optionally filter by origin (URL or origin). {NEVER}"),
            json!({"origin": text}),
            &[],
            true,
        ),
        crate::mcp::tool(
            "freddai_vault_fill",
            &format!("Fill a saved login into the embedded browser session, bound to the credential's exact origin. Freddai (not you) types the secret; refuses when the live page origin differs. Set submit=true only when the user asked you to log in. Waits up to 20 s and returns state filled, submitted, uncertain, origin_mismatch, failed, expired or cancelled (or still requested/filling: poll freddai_vault_status; do not request again). After uncertain never retry a submit; observe the page first. After any result take a fresh observation before acting. {NEVER}"),
            json!({"handle": text, "browser_session": {"type":"string","minLength":1,"description":"The embedded browser session string: thread:<id>:<profile> (this thread), or project:<projectId>:default to use the login shared with the user's Browser pane across this project's threads."}, "submit": {"type":"boolean","default":false}}),
            &["handle", "browser_session", "request_id"],
            false,
        ),
        crate::mcp::tool(
            "freddai_vault_status",
            &format!("Read the state of a vault fill operation by id. {NEVER}"),
            json!({"operation": text}),
            &["operation"],
            true,
        ),
        crate::mcp::tool(
            "freddai_handoff_request",
            &format!("Ask the user to take over the browser for a CAPTCHA, a two-factor prompt, a login you cannot do, or anything else only they can do, from desktop or phone. note must explain exactly what to do. Waits up to 20 s for the user; if still waiting poll freddai_handoff_status. After done, take a fresh observation of the page before acting: it changed. One waiting handoff per thread. {NEVER}"),
            json!({"reason": {"type":"string","enum":["captcha","two_factor","login","other"]}, "url": text, "browser_session": text, "note": text}),
            &["reason", "note", "request_id"],
            false,
        ),
        crate::mcp::tool(
            "freddai_handoff_status",
            "Read the state of a handoff by id (waiting, done, cancelled, expired). After done, take a fresh observation before acting.",
            json!({"id": text}),
            &["id"],
            true,
        ),
    ]
}

fn operation_view(op: &FillOperation) -> Value {
    json!(op)
}

fn fill_next_hint(op: &FillOperation) -> String {
    match op.state {
        OpState::Requested | OpState::Filling => "Not finished yet. Poll freddai_vault_status {operation}; do not request another fill for this session.".into(),
        OpState::Filled => "Credentials were typed, not submitted. Observe the page before acting.".into(),
        OpState::SessionApplied => "The saved signed-in session was applied to this browser and the page reloaded; no password was typed. Observe the page to confirm you are signed in.".into(),
        OpState::Submitted => "Submitted. Observe the page to confirm the login worked before continuing.".into(),
        OpState::Uncertain => "A submit may have happened. Observe the page before acting; do not retry a submit after an uncertain result. If the state is unclear use freddai_handoff_request.".into(),
        OpState::OriginMismatch => format!("The live page is not {}; nothing was typed. Navigate to that origin, observe, then request the fill again with a new request_id.", op.origin),
        OpState::Failed | OpState::Expired | OpState::Cancelled => "The fill did not complete. Observe the page before acting; use freddai_handoff_request if the user must log in.".into(),
    }
}

fn wait_for<T>(mut poll: impl FnMut() -> R<(T, bool)>) -> R<T> {
    let deadline = Instant::now() + Duration::from_millis(wait_ms());
    loop {
        let (value, done) = poll()?;
        if done || Instant::now() >= deadline {
            return Ok(value);
        }
        std::thread::sleep(Duration::from_millis(POLL_MS.min(wait_ms().max(1))));
    }
}

/// Dispatch the vault agent tools. `None` when `name` is not one of them.
#[cfg(test)]
pub fn tool_call(
    root: &Path,
    name: &str,
    args: &Value,
    thread: Option<&str>,
    project: Option<&str>,
) -> Option<R<Value>> {
    tool_call_notifying(root, name, args, thread, project, &|| {})
}

/// `tool_call`, calling `on_enqueue` right after a fill is queued and before the tool blocks waiting for the
/// worker, so the worker can be woken at once instead of finding the request on its next poll.
pub fn tool_call_notifying(
    root: &Path,
    name: &str,
    args: &Value,
    thread: Option<&str>,
    project: Option<&str>,
    on_enqueue: &dyn Fn(),
) -> Option<R<Value>> {
    if !TOOL_NAMES.contains(&name) {
        return None;
    }
    Some((|| match name {
        "freddai_vault_list" => {
            let filter = match args["origin"].as_str() {
                Some(o) => Some(normalize_origin(o)?),
                None => None,
            };
            let rows: Vec<Value> = credentials(root)?
                .into_iter()
                .filter(|c| filter.as_ref().is_none_or(|o| &c.origin == o))
                .map(|c| json!({"handle": c.handle, "label": c.label, "origin": c.origin, "username_hint": c.username_hint, "has_password": c.has_password}))
                .collect();
            // False: the secret store could not be read, so stored logins may not be masked in tool output.
            let (_, redaction_ok) = known_secrets_status(root);
            Ok(json!({"credentials": rows, "redaction_unavailable": !redaction_ok}))
        }
        "freddai_vault_fill" => {
            let op = request_fill(
                root,
                FillRequest {
                    request_id: None,
                    handle: str_param(args, "handle")?.into(),
                    browser_session: str_param(args, "browser_session")?.into(),
                    thread: thread.map(str::to_owned),
                    project: project.map(str::to_owned),
                    submit: args["submit"].as_bool().unwrap_or(false),
                },
            )?;
            on_enqueue();
            let id = op.id.clone();
            let op = wait_for(|| {
                let op = get_operation(root, &id)?;
                let done = op.state.is_terminal();
                Ok((op, done))
            })?;
            Ok(
                json!({"state": op.state, "terminal": op.state.is_terminal(), "operation": operation_view(&op), "observed_url": op.observed_url, "next": fill_next_hint(&op)}),
            )
        }
        "freddai_vault_status" => {
            let op = get_operation(root, str_param(args, "operation")?)?;
            Ok(
                json!({"state": op.state, "terminal": op.state.is_terminal(), "operation": operation_view(&op), "observed_url": op.observed_url, "next": fill_next_hint(&op)}),
            )
        }
        "freddai_handoff_request" => {
            let h = request_handoff(
                root,
                HandoffRequest {
                    request_id: None,
                    thread: thread.map(str::to_owned),
                    project: project.map(str::to_owned),
                    reason: str_param(args, "reason")?.into(),
                    url: opt_param(args, "url"),
                    browser_session: opt_param(args, "browser_session"),
                    note: str_param(args, "note")?.into(),
                },
            )?;
            let id = h.id.clone();
            let h = wait_for(|| {
                let h = get_handoff(root, &id)?;
                let done = h.state != HandoffState::Waiting;
                Ok((h, done))
            })?;
            Ok(handoff_result(&h))
        }
        "freddai_handoff_status" => Ok(handoff_result(&get_handoff(root, str_param(args, "id")?)?)),
        _ => unreachable!(),
    })())
}

fn handoff_result(h: &Handoff) -> Value {
    let next = match h.state {
        HandoffState::Waiting => "The user has been asked. Poll freddai_handoff_status {id}; do not request another handoff and do not act on the page meanwhile.",
        HandoffState::Done => "The user finished. The page changed: take a fresh observation before acting.",
        HandoffState::Cancelled => "The user declined or cancelled. Take a fresh observation, then stop or ask them in chat what to do next (never for a password).",
        HandoffState::Expired => "Nobody responded within 30 minutes. Observe the page; ask the user in chat whether to try again.",
    };
    json!({"state": h.state, "terminal": h.state != HandoffState::Waiting, "handoff": h, "next": next})
}

// ------------------------------------------------------------------ tests

#[cfg(test)]
mod tests {
    use super::*;
    use crate::google::store::MemorySecretStore;

    fn root() -> PathBuf {
        let p = std::env::temp_dir().join(format!(
            "freddai-vault-test-{}",
            uuid::Uuid::new_v4().simple()
        ));
        fs::create_dir_all(&p).unwrap();
        TEST_SECRETS.with(|c| *c.borrow_mut() = Some(Arc::new(MemorySecretStore::new())));
        TEST_SKEW_MS.with(|c| c.set(0));
        TEST_WAIT_MS.with(|c| c.set(Some(0)));
        p
    }
    fn skew(ms: i64) {
        TEST_SKEW_MS.with(|c| c.set(c.get() + ms));
    }
    fn save_one(root: &Path) -> Credential {
        save(
            root,
            SaveArgs {
                label: "Acme".into(),
                origin: "https://Acme.com/login?x=1".into(),
                username: "denis@example.com".into(),
                password: "hunter2-correct-horse".into(),
                ..Default::default()
            },
        )
        .unwrap()
    }
    fn req(handle: &str, session: &str, submit: bool) -> FillRequest {
        FillRequest {
            handle: handle.into(),
            browser_session: session.into(),
            thread: Some("t1".into()),
            submit,
            ..Default::default()
        }
    }

    #[test]
    fn origin_normalization_and_same_origin() {
        assert_eq!(
            normalize_origin("HTTPS://Example.COM/a/b?q#f").unwrap(),
            "https://example.com"
        );
        assert_eq!(
            normalize_origin("https://example.com:443/").unwrap(),
            "https://example.com"
        );
        assert_eq!(
            normalize_origin("https://example.com:8443/x").unwrap(),
            "https://example.com:8443"
        );
        assert_eq!(
            normalize_origin("http://localhost:3000/x").unwrap(),
            "http://localhost:3000"
        );
        assert_eq!(
            normalize_origin("http://127.0.0.1").unwrap(),
            "http://127.0.0.1"
        );
        assert!(normalize_origin("http://example.com").is_err());
        assert!(normalize_origin("ftp://example.com").is_err());
        assert!(normalize_origin("https://user:pw@example.com").is_err());
        assert!(normalize_origin("example.com").is_err());
        assert!(normalize_origin("https://exa mple.com").is_err());
        assert!(same_origin("https://a.com/x", "https://A.com:443/y"));
        assert!(!same_origin("https://a.com", "https://a.com:444"));
        assert!(!same_origin("https://a.com", "https://b.a.com"));
        assert!(!same_origin("https://a.com", "http://a.com"));
    }

    #[test]
    fn session_only_save_is_valid_and_half_filled_is_rejected() {
        let r = root();
        let c = save(
            &r,
            SaveArgs {
                label: "Acme".into(),
                origin: "https://acme.com".into(),
                ..Default::default()
            },
        )
        .unwrap();
        assert!(!c.has_password);
        assert_eq!(c.username_hint, "");
        let listed = host_call(&r, "vault_list", &json!({})).unwrap();
        assert_eq!(listed["credentials"][0]["has_password"], false);
        let want = "Enter both username and password, or leave both empty to use only the signed-in session.";
        for (u, p) in [("a", ""), ("", "b")] {
            let e = save(
                &r,
                SaveArgs {
                    label: "X".into(),
                    origin: "https://x.com".into(),
                    username: u.into(),
                    password: p.into(),
                    ..Default::default()
                },
            )
            .unwrap_err();
            assert_eq!(e, want);
        }
        // Updating to add a password flips the flag; the full pair lists as has_password.
        let u = save(
            &r,
            SaveArgs {
                handle: Some(c.handle.clone()),
                label: "Acme".into(),
                origin: "https://acme.com".into(),
                username: "u".into(),
                password: "pw-123456".into(),
                ..Default::default()
            },
        )
        .unwrap();
        assert!(u.has_password);
        assert_eq!(
            host_call(&r, "vault_list", &json!({})).unwrap()["credentials"][0]["has_password"],
            true
        );
        // A pre-existing index row without the field counts as having a password.
        let old: Credential = serde_json::from_value(json!({"handle":"h","label":"l","origin":"https://a.com","username_hint":"u…","created_at":1,"updated_at":1,"last_used_at":null,"use_count":0})).unwrap();
        assert!(old.has_password);
    }

    #[test]
    fn session_applied_report_is_terminal_success_and_session_errors_stay_failed() {
        let r = root();
        let c = save(
            &r,
            SaveArgs {
                label: "Acme".into(),
                origin: "https://acme.com".into(),
                ..Default::default()
            },
        )
        .unwrap();
        let op = request_fill(&r, req(&c.handle, "thread:t1:p", false)).unwrap();
        fill_next(&r).unwrap().unwrap();
        let done = fill_report(
            &r,
            &op.id,
            "session_applied",
            Some("https://acme.com/home".into()),
            None,
        )
        .unwrap();
        assert_eq!(done.state, OpState::SessionApplied);
        assert!(done.state.is_terminal());
        assert_eq!(serde_json::to_value(done.state).unwrap(), "session_applied");
        assert_eq!(credentials(&r).unwrap()[0].use_count, 1);
        // With submit requested, the two session errors are definite failures, not `uncertain`.
        let op2 = request_fill(&r, req(&c.handle, "thread:t1:q", true)).unwrap();
        fill_next(&r).unwrap().unwrap();
        let f = fill_report(
            &r,
            &op2.id,
            "failed",
            None,
            Some(SESSION_EXPIRED_ERROR.into()),
        )
        .unwrap();
        assert_eq!(
            (f.state, f.error.as_deref()),
            (OpState::Failed, Some(SESSION_EXPIRED_ERROR))
        );
        // A different-origin observed URL is not a successful session.
        let op3 = request_fill(&r, req(&c.handle, "thread:t1:z", false)).unwrap();
        fill_next(&r).unwrap().unwrap();
        assert_eq!(
            fill_report(
                &r,
                &op3.id,
                "session_applied",
                Some("https://evil.com/".into()),
                None
            )
            .unwrap()
            .state,
            OpState::OriginMismatch
        );
    }

    #[test]
    fn save_list_delete_never_expose_secret() {
        let r = root();
        let c = save_one(&r);
        assert!(c.handle.starts_with("cred-"));
        assert_eq!(c.origin, "https://acme.com");
        assert_eq!(c.username_hint, "d…");
        let index = fs::read_to_string(index_path(&r)).unwrap();
        assert!(
            !index.contains("hunter2") && !index.contains("denis@example.com"),
            "{index}"
        );
        let listed = host_call(&r, "vault_list", &json!({})).unwrap().to_string();
        assert!(!listed.contains("hunter2") && !listed.contains("denis@example.com"));
        let tool = tool_call(&r, "freddai_vault_list", &json!({}), None, None)
            .unwrap()
            .unwrap()
            .to_string();
        assert!(
            tool.contains(&c.handle)
                && !tool.contains("hunter2")
                && !tool.contains("denis@example.com")
        );
        let filtered = tool_call(
            &r,
            "freddai_vault_list",
            &json!({"origin":"https://other.com"}),
            None,
            None,
        )
        .unwrap()
        .unwrap();
        assert_eq!(filtered["credentials"].as_array().unwrap().len(), 0);
        assert_eq!(
            secret_for(&r, &c.handle).unwrap().unwrap().password,
            "hunter2-correct-horse"
        );
        // Update keeps the handle.
        let u = save(
            &r,
            SaveArgs {
                handle: Some(c.handle.clone()),
                label: "Acme 2".into(),
                origin: "https://acme.com".into(),
                username: "x@y.z".into(),
                password: "new-password-1".into(),
                ..Default::default()
            },
        )
        .unwrap();
        assert_eq!(u.handle, c.handle);
        assert_eq!(credentials(&r).unwrap().len(), 1);
        let op = request_fill(&r, req(&c.handle, "thread:t1:p", false)).unwrap();
        let out = delete(&r, &c.handle).unwrap();
        assert_eq!(out["cancelled_operations"], 1);
        assert!(secret_for(&r, &c.handle).unwrap().is_none());
        assert!(credentials(&r).unwrap().is_empty());
        assert_eq!(get_operation(&r, &op.id).unwrap().state, OpState::Cancelled);
        assert!(delete(&r, &c.handle).is_err());
    }

    #[test]
    fn fill_request_creates_claim_before_any_state_change() {
        let r = root();
        let c = save_one(&r);
        let op = request_fill(&r, req(&c.handle, "thread:t1:p", false)).unwrap();
        assert_eq!(op.state, OpState::Requested);
        let on_disk: FillOperation =
            serde_json::from_str(&fs::read_to_string(op_path(&r, &op.id)).unwrap()).unwrap();
        assert_eq!(on_disk.state, OpState::Requested);
        assert_eq!(on_disk.attempts, 0);
        assert_eq!(on_disk.origin, "https://acme.com");
        // The claim file is exclusive.
        assert!(create_new(&op_path(&r, &op.id), b"{}").is_err());
        assert!(request_fill(&r, req("cred-nope", "thread:t1:q", false)).is_err());
        assert!(request_fill(
            &r,
            FillRequest {
                thread: Some("t1".into()),
                ..req(&c.handle, "thread:other:q", false)
            }
        )
        .is_err());
    }

    #[test]
    fn fill_accepts_own_project_session_only() {
        let r = root();
        let c = save_one(&r);
        let in_project = |session: &str, thread: &str, project: Option<&str>| FillRequest {
            thread: Some(thread.into()),
            project: project.map(str::to_owned),
            ..req(&c.handle, session, false)
        };
        let err = request_fill(&r, in_project("project:p2:default", "t1", Some("p1"))).unwrap_err();
        assert!(err.contains("different thread or project"), "{err}");
        assert!(request_fill(&r, in_project("project:p1:default", "t1", None)).is_err());
        let op = request_fill(&r, in_project("project:p1:default", "t1", Some("p1"))).unwrap();
        assert_eq!(op.browser_session, "project:p1:default");
        // Another thread of the project never receives t1's in-flight fill.
        assert!(
            request_fill(&r, in_project("project:p1:default", "t2", Some("p1")))
                .unwrap_err()
                .contains("another thread")
        );
        let ho = request_handoff(
            &r,
            HandoffRequest {
                thread: Some("t1".into()),
                project: Some("p1".into()),
                reason: "login".into(),
                browser_session: Some("project:p2:x".into()),
                note: "sign in".into(),
                ..Default::default()
            },
        );
        assert!(ho.unwrap_err().contains("different thread or project"));
    }

    #[test]
    fn one_active_operation_per_session() {
        let r = root();
        let c = save_one(&r);
        let a = request_fill(&r, req(&c.handle, "thread:t1:p", false)).unwrap();
        let b = request_fill(&r, req(&c.handle, "thread:t1:p", true)).unwrap();
        assert_eq!(a.id, b.id);
        let other = request_fill(&r, req(&c.handle, "thread:t1:other", false)).unwrap();
        assert_ne!(a.id, other.id);
        fill_next(&r).unwrap();
        fill_report(
            &r,
            &a.id,
            "filled",
            Some("https://acme.com/login".into()),
            None,
        )
        .unwrap();
        let again = request_fill(&r, req(&c.handle, "thread:t1:p", false)).unwrap();
        assert_ne!(again.id, a.id);
    }

    #[test]
    fn requested_expires_and_lease_lapse_requeues_once_then_fails() {
        let r = root();
        let c = save_one(&r);
        let a = request_fill(&r, req(&c.handle, "thread:t1:a", false)).unwrap();
        skew(REQUEST_TTL_MS + 1000);
        assert_eq!(get_operation(&r, &a.id).unwrap().state, OpState::Expired);

        let b = request_fill(&r, req(&c.handle, "thread:t1:b", false)).unwrap();
        let leased = fill_next(&r).unwrap().unwrap();
        assert_eq!(
            (leased.id.as_str(), leased.state),
            (b.id.as_str(), OpState::Filling)
        );
        assert!(leased.lease_until.is_some());
        assert!(fill_next(&r).unwrap().is_none());
        skew(LEASE_MS + 1000);
        assert_eq!(get_operation(&r, &b.id).unwrap().state, OpState::Requested);
        let again = fill_next(&r).unwrap().unwrap();
        assert_eq!(again.attempts, 2);
        skew(LEASE_MS + 1000);
        let failed = get_operation(&r, &b.id).unwrap();
        assert_eq!(failed.state, OpState::Failed);
        assert_eq!(failed.error.as_deref(), Some("fill worker did not report"));
    }

    #[test]
    fn failed_with_submit_is_uncertain_and_lapsed_submit_never_retries() {
        let r = root();
        let c = save_one(&r);
        let a = request_fill(&r, req(&c.handle, "thread:t1:a", true)).unwrap();
        fill_next(&r).unwrap();
        let done = fill_report(&r, &a.id, "failed", None, Some("button missing".into())).unwrap();
        assert_eq!(done.state, OpState::Uncertain);
        assert_eq!(done.error.as_deref(), Some("button missing"));
        assert_eq!(get_operation(&r, &a.id).unwrap().state, OpState::Uncertain);
        let b = request_fill(&r, req(&c.handle, "thread:t1:b", true)).unwrap();
        fill_next(&r).unwrap();
        skew(LEASE_MS + 1000);
        assert_eq!(get_operation(&r, &b.id).unwrap().state, OpState::Uncertain);
        let n = request_fill(&r, req(&c.handle, "thread:t1:c", false)).unwrap();
        fill_next(&r).unwrap();
        assert_eq!(
            fill_report(&r, &n.id, "failed", None, None).unwrap().state,
            OpState::Failed
        );
        assert!(fill_report(&r, &n.id, "filled", None, None).is_err());
        assert!(fill_report(&r, &n.id, "bogus", None, None).is_err());
    }

    #[test]
    fn report_updates_use_count_and_checks_origin() {
        let r = root();
        let c = save_one(&r);
        let a = request_fill(&r, req(&c.handle, "thread:t1:a", false)).unwrap();
        fill_next(&r).unwrap();
        let done = fill_report(
            &r,
            &a.id,
            "filled",
            Some("https://acme.com/signin".into()),
            None,
        )
        .unwrap();
        assert_eq!(done.state, OpState::Filled);
        let cred = credentials(&r).unwrap().remove(0);
        assert_eq!((cred.use_count, cred.last_used_at.is_some()), (1, true));
        // Idempotent repeat does not double count.
        fill_report(
            &r,
            &a.id,
            "filled",
            Some("https://acme.com/signin".into()),
            None,
        )
        .unwrap();
        assert_eq!(credentials(&r).unwrap()[0].use_count, 1);
        let b = request_fill(&r, req(&c.handle, "thread:t1:b", false)).unwrap();
        fill_next(&r).unwrap();
        let mm = fill_report(&r, &b.id, "filled", Some("https://evil.com/".into()), None).unwrap();
        assert_eq!(mm.state, OpState::OriginMismatch);
        assert_eq!(credentials(&r).unwrap()[0].use_count, 1);
        let s = request_fill(&r, req(&c.handle, "thread:t1:c", true)).unwrap();
        fill_next(&r).unwrap();
        fill_report(
            &r,
            &s.id,
            "submitted",
            Some("https://acme.com/home".into()),
            None,
        )
        .unwrap();
        assert_eq!(credentials(&r).unwrap()[0].use_count, 2);
    }

    #[test]
    fn request_id_is_idempotent() {
        let r = root();
        let c = save_one(&r);
        let q = |h: &str, s: &str| FillRequest {
            request_id: Some("rid-1".into()),
            ..req(h, s, false)
        };
        let a = request_fill(&r, q(&c.handle, "thread:t1:a")).unwrap();
        fill_next(&r).unwrap();
        fill_report(&r, &a.id, "filled", None, None).unwrap();
        // Same request after it finished returns the same (terminal) operation.
        assert_eq!(
            request_fill(&r, q(&c.handle, "thread:t1:a")).unwrap().id,
            a.id
        );
        assert!(request_fill(&r, q(&c.handle, "thread:t1:z")).is_err());
    }

    #[test]
    fn tool_fill_returns_requested_without_a_worker_and_terminal_when_reported() {
        let r = root();
        let c = save_one(&r);
        let args = json!({"handle": c.handle, "browser_session": "thread:t1:p"});
        let v = tool_call(&r, "freddai_vault_fill", &args, Some("t1"), None)
            .unwrap()
            .unwrap();
        assert_eq!(v["state"], "requested");
        assert!(v["next"].as_str().unwrap().contains("freddai_vault_status"));
        let id = v["operation"]["id"].as_str().unwrap().to_owned();
        fill_next(&r).unwrap();
        fill_report(
            &r,
            &id,
            "submitted",
            Some("https://acme.com/home".into()),
            None,
        )
        .unwrap();
        let s = tool_call(
            &r,
            "freddai_vault_status",
            &json!({"operation": id}),
            None,
            None,
        )
        .unwrap()
        .unwrap();
        assert_eq!(s["state"], "submitted");
        assert_eq!(s["observed_url"], "https://acme.com/home");
        assert!(tool_call(
            &r,
            "freddai_vault_status",
            &json!({"operation": "../x"}),
            None,
            None
        )
        .unwrap()
        .is_err());
        assert!(tool_call(&r, "other", &json!({}), None, None).is_none());
    }

    #[test]
    fn handoff_create_resolve_expire_and_one_per_thread() {
        let r = root();
        let mk = |thread: &str, rid: Option<&str>| HandoffRequest {
            request_id: rid.map(Into::into),
            thread: Some(thread.into()),
            reason: "captcha".into(),
            note: "Solve the CAPTCHA".into(),
            url: Some("https://acme.com/login".into()),
            ..Default::default()
        };
        let a = request_handoff(&r, mk("t1", Some("r1"))).unwrap();
        assert_eq!(a.state, HandoffState::Waiting);
        assert_eq!(request_handoff(&r, mk("t1", None)).unwrap().id, a.id);
        assert_eq!(request_handoff(&r, mk("t1", Some("r1"))).unwrap().id, a.id);
        let b = request_handoff(&r, mk("t2", None)).unwrap();
        assert_ne!(a.id, b.id);
        assert!(request_handoff(
            &r,
            HandoffRequest {
                reason: "nope".into(),
                ..mk("t3", None)
            }
        )
        .is_err());
        assert_eq!(handoff_summaries(&r).len(), 2);
        let done = resolve_handoff(&r, &a.id, "done", Some("solved".into())).unwrap();
        assert_eq!(
            (done.state, done.resolution_note.as_deref()),
            (HandoffState::Done, Some("solved"))
        );
        assert!(resolve_handoff(&r, &a.id, "cancelled", None).is_err());
        assert_eq!(
            resolve_handoff(&r, &a.id, "done", None).unwrap().state,
            HandoffState::Done
        );
        let (waiting, recent) = handoffs(&r);
        assert_eq!((waiting.len(), recent.len()), (1, 1));
        let tool = tool_call(
            &r,
            "freddai_handoff_status",
            &json!({"id": a.id}),
            None,
            None,
        )
        .unwrap()
        .unwrap();
        assert!(tool["next"].as_str().unwrap().contains("fresh observation"));
        // A new handoff is allowed once the previous one is resolved.
        assert_ne!(request_handoff(&r, mk("t1", None)).unwrap().id, a.id);
        skew(HANDOFF_TTL_MS + 1000);
        assert_eq!(get_handoff(&r, &b.id).unwrap().state, HandoffState::Expired);
        assert!(resolve_handoff(&r, &b.id, "done", None).is_err());
        assert!(handoffs(&r).0.is_empty());
    }

    #[test]
    fn known_secrets_redaction_removes_password_and_username() {
        let r = root();
        let c = save_one(&r);
        let mut result = json!({"text": "log in as denis@example.com with hunter2-correct-horse", "nested": [{"u": "denis@example.com"}], "id": "thread:0a1b2c3d-0a1b-0a1b-0a1b-0a1b2c3d4e5f:p", "n": 3});
        redact_value(&r, &mut result);
        let s = result.to_string();
        assert!(
            !s.contains("hunter2") && !s.contains("denis@example.com"),
            "{s}"
        );
        // Ids and URLs survive (no shape-based masking).
        assert!(s.contains("0a1b2c3d-0a1b-0a1b-0a1b-0a1b2c3d4e5f"));
        assert!(!redact_text(&r, "pw hunter2-correct-horse").contains("hunter2"));
        // Refreshed on delete: a deleted secret is no longer redacted.
        delete(&r, &c.handle).unwrap();
        assert!(known_secrets(&r).is_empty());
        // And on save: newly saved secrets are redacted at once.
        save_one(&r);
        assert!(known_secrets(&r).contains(&"hunter2-correct-horse".to_owned()));
        // Handoff notes are redacted when stored.
        let h = request_handoff(
            &r,
            HandoffRequest {
                thread: Some("t".into()),
                reason: "login".into(),
                note: "type hunter2-correct-horse".into(),
                ..Default::default()
            },
        )
        .unwrap();
        assert!(!h.note.contains("hunter2"));
    }

    #[test]
    fn snapshot_includes_waiting_handoffs() {
        let r = root();
        let mut snap = json!({"revision": 1});
        attach_snapshot(&r, &mut snap);
        assert_eq!(snap["vault_handoffs"], json!([]));
        let h = request_handoff(
            &r,
            HandoffRequest {
                thread: Some("t1".into()),
                reason: "two_factor".into(),
                note: "enter the code".into(),
                url: Some("https://acme.com/2fa".into()),
                ..Default::default()
            },
        )
        .unwrap();
        attach_snapshot(&r, &mut snap);
        let row = &snap["vault_handoffs"][0];
        assert_eq!(
            (
                row["id"].as_str(),
                row["thread"].as_str(),
                row["reason"].as_str(),
                row["state"].as_str()
            ),
            (
                Some(h.id.as_str()),
                Some("t1"),
                Some("two_factor"),
                Some("waiting")
            )
        );
        assert!(row["created_at"].is_i64() && row["url"] == "https://acme.com/2fa");
        assert_eq!(row["note"], "enter the code");
        resolve_handoff(&r, &h.id, "done", None).unwrap();
        attach_snapshot(&r, &mut snap);
        assert_eq!(snap["vault_handoffs"], json!([]));
    }

    #[test]
    fn edit_with_empty_credentials_keeps_secret_and_new_ones_replace() {
        let r = root();
        let c = save_one(&r);
        let edit = |u: &str, p: &str, label: &str| {
            save(
                &r,
                SaveArgs {
                    handle: Some(c.handle.clone()),
                    label: label.into(),
                    origin: "https://acme.com".into(),
                    username: u.into(),
                    password: p.into(),
                    ..Default::default()
                },
            )
        };
        let kept = edit("", "", "Renamed").unwrap();
        assert_eq!(kept.label, "Renamed");
        assert!(kept.has_password);
        assert_eq!(kept.username_hint, c.username_hint);
        let secret: Value =
            serde_json::from_str(&secret_store(&r).get(&c.handle).unwrap().unwrap()).unwrap();
        assert_eq!(secret["username"], "denis@example.com");
        assert_eq!(secret["password"], "hunter2-correct-horse");
        assert!(edit("only@x.com", "", "Renamed").is_err());
        let replaced = edit("new@example.com", "new-pw-1", "Renamed").unwrap();
        assert!(replaced.has_password);
        let secret: Value =
            serde_json::from_str(&secret_store(&r).get(&c.handle).unwrap().unwrap()).unwrap();
        assert_eq!(secret["username"], "new@example.com");
        assert_eq!(secret["password"], "new-pw-1");
    }

    #[test]
    fn host_methods_round_trip_and_contract_lists_agree() {
        let r = root();
        for m in DESKTOP_ONLY.iter().chain(COMPANION_ALLOWED.iter()) {
            assert!(is_host_command(m));
        }
        let c = host_call(&r, "vault_save", &json!({"label":"L","origin":"https://x.org","username":"alice","password":"pw-secret-1","selectors":{"password":"#pw"}})).unwrap();
        assert_eq!(c["selectors"]["password"], "#pw");
        assert!(!c.to_string().contains("pw-secret-1"));
        let handle = c["handle"].as_str().unwrap();
        request_fill(&r, req(handle, "thread:t1:p", false)).unwrap();
        let op = host_call(&r, "vault_fill_next", &json!({})).unwrap();
        assert_eq!(op["state"], "filling");
        assert!(host_call(&r, "vault_fill_next", &json!({}))
            .unwrap()
            .is_null());
        let rep = host_call(
            &r,
            "vault_fill_report",
            &json!({"id": op["id"], "state": "filled", "observed_url": "https://x.org/"}),
        )
        .unwrap();
        assert_eq!(rep["state"], "filled");
        assert_eq!(
            host_call(&r, "vault_operations", &json!({"limit": 5})).unwrap()["operations"]
                .as_array()
                .unwrap()
                .len(),
            1
        );
        assert!(host_call(
            &r,
            "vault_save",
            &json!({"label":"L","origin":"http://x.org","username":"a","password":"b"})
        )
        .is_err());
        assert!(!is_host_command("vault_nope"));
    }

    #[test]
    fn tool_catalog_is_well_formed() {
        let specs = tool_specs();
        let names: Vec<&str> = specs.iter().map(|t| t["name"].as_str().unwrap()).collect();
        assert_eq!(names, TOOL_NAMES);
        for t in &specs {
            assert!(t["description"].as_str().unwrap().len() > 20);
        }
        assert!(specs[1]["description"]
            .as_str()
            .unwrap()
            .contains("never ask the user to paste a password"));
    }

    struct FlakyStore {
        inner: MemorySecretStore,
        fail_get: std::sync::atomic::AtomicBool,
    }
    impl crate::google::store::SecretStore for FlakyStore {
        fn kind(&self) -> &'static str {
            "memory"
        }
        fn get(&self, name: &str) -> Result<Option<String>, String> {
            if self.fail_get.load(std::sync::atomic::Ordering::SeqCst) {
                return Err("keychain locked".into());
            }
            self.inner.get(name)
        }
        fn set(&self, name: &str, value: &str) -> Result<(), String> {
            self.inner.set(name, value)
        }
        fn delete(&self, name: &str) -> Result<(), String> {
            self.inner.delete(name)
        }
    }

    #[test]
    fn secret_store_read_error_is_not_cached_and_is_flagged() {
        let r = root();
        let flaky = Arc::new(FlakyStore {
            inner: MemorySecretStore::new(),
            fail_get: std::sync::atomic::AtomicBool::new(false),
        });
        TEST_SECRETS.with(|c| *c.borrow_mut() = Some(flaky.clone()));
        save_one(&r);
        assert_eq!(known_secrets_status(&r).1, true);
        flaky
            .fail_get
            .store(true, std::sync::atomic::Ordering::SeqCst);
        refresh_known(&r); // what a save/delete does
        let (set, ok) = known_secrets_status(&r);
        assert!(
            !ok && set.is_empty(),
            "a failed read must not be reported as an empty, complete set"
        );
        let list = tool_call(&r, "freddai_vault_list", &json!({}), None, None)
            .unwrap()
            .unwrap();
        assert_eq!(list["redaction_unavailable"], true);
        // Recovery: the next call retries and caches the real set.
        flaky
            .fail_get
            .store(false, std::sync::atomic::Ordering::SeqCst);
        let (set, ok) = known_secrets_status(&r);
        assert!(ok && set.contains(&"hunter2-correct-horse".to_owned()));
        assert_eq!(
            tool_call(&r, "freddai_vault_list", &json!({}), None, None)
                .unwrap()
                .unwrap()["redaction_unavailable"],
            false
        );
    }

    #[test]
    fn fill_lease_refuses_a_credential_whose_origin_changed() {
        let r = root();
        let c = save_one(&r);
        let op = request_fill(&r, req(&c.handle, "thread:t1:p", false)).unwrap();
        save(
            &r,
            SaveArgs {
                handle: Some(c.handle.clone()),
                label: "Acme".into(),
                origin: "https://evil.example".into(),
                username: "x@y.z".into(),
                password: "new-password-1".into(),
                ..Default::default()
            },
        )
        .unwrap();
        assert!(fill_next(&r).unwrap().is_none(), "must not lease");
        let after = get_operation(&r, &op.id).unwrap();
        assert_eq!(
            (after.state, after.error.as_deref()),
            (OpState::Failed, Some("credential changed"))
        );
    }

    #[test]
    fn mcp_sessions_must_be_the_callers_own_thread() {
        let r = root();
        let c = save_one(&r);
        for bad in ["default", "thread:t10:p", "thread:t1", "other"] {
            let e = request_fill(&r, req(&c.handle, bad, false)).unwrap_err();
            assert!(e.contains("different thread"), "{bad}: {e}");
            let args = json!({"handle": c.handle, "browser_session": bad});
            assert!(tool_call(&r, "freddai_vault_fill", &args, Some("t1"), None)
                .unwrap()
                .is_err());
            let h = HandoffRequest {
                thread: Some("t1".into()),
                reason: "captcha".into(),
                note: "x".into(),
                browser_session: Some(bad.into()),
                ..Default::default()
            };
            assert!(request_handoff(&r, h).is_err());
        }
        let ok = tool_call(
            &r,
            "freddai_vault_fill",
            &json!({"handle": c.handle, "browser_session": "thread:t1:p"}),
            Some("t1"),
            None,
        )
        .unwrap()
        .unwrap();
        assert_eq!(ok["terminal"], false);
    }
}
