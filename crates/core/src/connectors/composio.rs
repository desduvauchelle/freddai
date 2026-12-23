//! First connector backend. REST API v3.1, docs: https://docs.composio.dev/reference.md
//!
//! Endpoints (all `x-api-key`):
//! - GET    /toolkits?limit=1                       https://docs.composio.dev/reference/api-reference/toolkits/getToolkits.md
//! - GET    /connected_accounts?user_ids=..         https://docs.composio.dev/reference/api-reference/connected-accounts/getConnectedAccounts.md
//! - DELETE /connected_accounts/{id}                https://docs.composio.dev/reference/api-reference/connected-accounts/deleteConnectedAccountsByNanoid.md
//! - POST   /tool_router/session                    https://docs.composio.dev/reference/api-reference/tool-router/postToolRouterSession.md
//! - POST   /tool_router/session/{id}/link          https://docs.composio.dev/docs/authentication/manually-authenticating.md
//! - MCP auth + read-only tag filter:               https://docs.composio.dev/docs/sessions-via-mcp.md ,
//!                                                  https://docs.composio.dev/docs/configuring-sessions.md (Filtering tools by tags)
use super::types::*;
use crate::google::store::SecretStore;
use serde_json::{json, Value};
use std::{
    collections::BTreeMap,
    path::{Path, PathBuf},
    sync::Arc,
    time::Duration,
};

const ID: &str = "composio";
const BASE: &str = "https://backend.composio.dev/api/v3.1";
const KEY_NAME: &str = "composio.api_key";
#[cfg(all(not(test), target_os = "macos"))]
const KEYCHAIN_SERVICE: &str = "com.freddai.connectors";

pub struct Composio {
    root: PathBuf,
    store: Arc<dyn SecretStore>,
    base: String,
    timeout: Duration,
}
/// Whole-request budget for ordinary calls, and for the two calls that attach `services` to a turn.
const REQUEST_TIMEOUT: Duration = Duration::from_secs(30);
const LAUNCH_TIMEOUT: Duration = Duration::from_secs(10);

fn default_store(root: &Path) -> Arc<dyn SecretStore> {
    #[cfg(test)]
    {
        let _ = root;
        Arc::new(crate::google::store::MemorySecretStore::new())
    }
    #[cfg(all(not(test), target_os = "macos"))]
    {
        let _ = root;
        Arc::new(crate::google::store::KeychainSecretStore::with_service(
            KEYCHAIN_SERVICE,
        ))
    }
    #[cfg(all(not(test), not(target_os = "macos")))]
    {
        Arc::new(crate::google::store::FileSecretStore::at(
            root.join("connectors").join("secrets.json"),
        ))
    }
}

fn tk(slug: &str, label: &str, kinds: &[&str]) -> ToolkitInfo {
    ToolkitInfo {
        slug: slug.into(),
        label: label.into(),
        kinds: kinds.iter().map(|k| (*k).into()).collect(),
    }
}

pub fn toolkit_list() -> Vec<ToolkitInfo> {
    vec![
        tk("gmail", "Gmail", &["email"]),
        tk("googlecalendar", "Google Calendar", &["calendar"]),
        tk("slack", "Slack", &["chat"]),
        tk("googledrive", "Google Drive", &["files"]),
        tk("googlemeet", "Google Meet", &["calendar"]),
        tk("notion", "Notion", &["notes"]),
        tk("linear", "Linear", &["issues"]),
        tk("github", "GitHub", &["code", "issues"]),
    ]
}

pub fn map_status(s: &str) -> ServiceStatus {
    match s.to_ascii_uppercase().as_str() {
        "ACTIVE" => ServiceStatus::Active,
        "INITIALIZING" | "INITIATED" => ServiceStatus::Initiated,
        "EXPIRED" => ServiceStatus::Expired,
        // FAILED, INACTIVE and anything new: not usable, and `last_error` carries the raw status.
        _ => ServiceStatus::Failed,
    }
}

/// Parse a `GET /connected_accounts` page. Never reads `data`/token fields.
pub fn parse_accounts(page: &Value) -> Vec<ConnectedService> {
    let labels = toolkit_list();
    page["items"]
        .as_array()
        .map(|a| a.as_slice())
        .unwrap_or(&[])
        .iter()
        .filter_map(|it| {
            let id = it["id"].as_str()?.to_owned();
            let toolkit = it["toolkit"]["slug"]
                .as_str()
                .unwrap_or_default()
                .to_owned();
            let raw = it["status"].as_str().unwrap_or("UNKNOWN");
            let status = map_status(raw);
            let label = labels
                .iter()
                .find(|t| t.slug == toolkit)
                .map(|t| t.label.clone())
                .unwrap_or_else(|| toolkit.clone());
            let account = it["state"]["val"]["displayName"]
                .as_str()
                .or(it["alias"].as_str())
                .filter(|s| !s.is_empty())
                .map(str::to_owned);
            let last_error =
                (status != ServiceStatus::Active && status != ServiceStatus::Initiated).then(
                    || match it["status_reason"].as_str().filter(|s| !s.is_empty()) {
                        Some(r) => format!("{raw}: {r}"),
                        None => raw.to_owned(),
                    },
                );
            Some(ConnectedService {
                id,
                provider: ID.into(),
                toolkit,
                label,
                account,
                status,
                connected_at: it["created_at"].as_str().map(str::to_owned),
                last_error,
            })
        })
        .collect()
}

/// Toolkits the agent-facing `services` session never enables: Gmail is reached per account through `freddai_mail_*`
/// (the session cannot pick between several Gmail accounts). Host-side `execute_tool` and the connect flow do not
/// use the session toolkit list, so this only changes what agents can call.
const AGENT_HIDDEN_TOOLKITS: [&str; 1] = ["gmail"];

/// Toolkit slugs with at least one `Active` connected account, minus [`AGENT_HIDDEN_TOOLKITS`]: deduplicated and sorted.
pub fn active_toolkits(services: &[ConnectedService]) -> Vec<String> {
    let mut slugs: Vec<String> = services
        .iter()
        .filter(|s| {
            s.status == ServiceStatus::Active
                && !s.toolkit.is_empty()
                && !AGENT_HIDDEN_TOOLKITS.contains(&s.toolkit.as_str())
        })
        .map(|s| s.toolkit.clone())
        .collect();
    slugs.sort();
    slugs.dedup();
    slugs
}

/// Body for `POST /tool_router/session`. `toolkits` is the explicit enable list (the caller passes
/// only toolkits with an active connected account, never the `toolkit_list()` catalogue). ReadOnly blocks every tool whose hint is create, update or
/// destructive, and removes the workbench (code execution) and connection management.
pub fn session_body(user_id: &str, access: ToolAccess, toolkits: &[String]) -> Value {
    let mut body = json!({"user_id": user_id, "toolkits": {"enable": toolkits}});
    if access == ToolAccess::ReadOnly {
        body["tags"] = json!({"disable": ["createHint", "updateHint", "destructiveHint"]});
        body["workbench"] = json!({"enable": false});
        body["manage_connections"] = json!({"enable": false});
    }
    body
}

const WRITE_VERBS: [&str; 18] = [
    "SEND", "CREATE", "DELETE", "UPDATE", "REPLY", "FORWARD", "POST", "MOVE", "TRASH", "ARCHIVE",
    "MODIFY", "ADD", "REMOVE", "UPLOAD", "PATCH", "INSERT", "SET", "MARK",
];
const READ_VERBS: [&str; 6] = ["GET", "LIST", "FETCH", "SEARCH", "FIND", "READ"];

/// First verb-like token decides. Unknown verbs count as writes (fail closed).
pub fn is_write_tool_name(name: &str) -> bool {
    let upper = name.to_ascii_uppercase();
    let bare = upper.strip_prefix("MCP__SERVICES__").unwrap_or(&upper);
    for token in bare
        .split(|c: char| c == '_' || c == '-')
        .filter(|t| !t.is_empty())
    {
        if READ_VERBS.iter().any(|v| token == *v) {
            return false;
        }
        if WRITE_VERBS.iter().any(|v| token.starts_with(v)) {
            return true;
        }
    }
    true
}

/// A provider error body as one plain line: its message plus the identifiers support asks for
/// (`slug`, `code`, `request_id`). Never the raw JSON: that text ends up in chats and notifications.
/// A body that is not the documented `{"error": ...}` shape falls back to a short excerpt.
pub fn error_summary(body: &str) -> String {
    let Ok(v) = serde_json::from_str::<Value>(body) else {
        return excerpt(body);
    };
    let e = &v["error"];
    if let Some(text) = e.as_str().or_else(|| v["message"].as_str()) {
        return excerpt(text);
    }
    let Some(message) = e["message"].as_str() else {
        return excerpt(body);
    };
    let text = |v: &Value| match v {
        Value::String(s) if !s.is_empty() => Some(s.clone()),
        Value::Number(n) => Some(n.to_string()),
        _ => None,
    };
    let ids: Vec<String> = [
        text(&e["slug"]),
        text(&e["code"]).map(|c| format!("code {c}")),
        text(&e["request_id"]).map(|r| format!("request {r}")),
    ]
    .into_iter()
    .flatten()
    .collect();
    let message: String = message.chars().take(200).collect();
    if ids.is_empty() {
        message
    } else {
        format!("{message} ({})", ids.join(", "))
    }
}

fn excerpt(body: &str) -> String {
    let t: String = body.chars().take(300).collect();
    if body.chars().count() > 300 {
        format!("{t}...")
    } else {
        t
    }
}

/// Largest attachment payload Composio/Gmail accept in one message (25 MB).
pub const MAX_UPLOAD_BYTES: u64 = 25 * 1024 * 1024;

/// MIME type guessed from the file extension; `application/octet-stream` when unknown.
pub fn guess_mime(path: &Path) -> &'static str {
    match path
        .extension()
        .and_then(|e| e.to_str())
        .map(str::to_ascii_lowercase)
        .as_deref()
    {
        Some("pdf") => "application/pdf",
        Some("png") => "image/png",
        Some("jpg" | "jpeg") => "image/jpeg",
        Some("gif") => "image/gif",
        Some("webp") => "image/webp",
        Some("svg") => "image/svg+xml",
        Some("heic") => "image/heic",
        Some("txt" | "log") => "text/plain",
        Some("md") => "text/markdown",
        Some("csv") => "text/csv",
        Some("html" | "htm") => "text/html",
        Some("json") => "application/json",
        Some("xml") => "application/xml",
        Some("zip") => "application/zip",
        Some("gz") => "application/gzip",
        Some("doc") => "application/msword",
        Some("docx") => "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
        Some("xls") => "application/vnd.ms-excel",
        Some("xlsx") => "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
        Some("ppt") => "application/vnd.ms-powerpoint",
        Some("pptx") => "application/vnd.openxmlformats-officedocument.presentationml.presentation",
        Some("mp3") => "audio/mpeg",
        Some("wav") => "audio/wav",
        Some("mp4") => "video/mp4",
        Some("mov") => "video/quicktime",
        Some("ics") => "text/calendar",
        _ => "application/octet-stream",
    }
}

/// MD5 (RFC 1321) as lowercase hex. Composio's upload request wants the file's MD5; no crate is
/// pulled in for one integrity field.
pub fn md5_hex(data: &[u8]) -> String {
    const S: [u32; 64] = [
        7, 12, 17, 22, 7, 12, 17, 22, 7, 12, 17, 22, 7, 12, 17, 22, 5, 9, 14, 20, 5, 9, 14, 20, 5,
        9, 14, 20, 5, 9, 14, 20, 4, 11, 16, 23, 4, 11, 16, 23, 4, 11, 16, 23, 4, 11, 16, 23, 6, 10,
        15, 21, 6, 10, 15, 21, 6, 10, 15, 21, 6, 10, 15, 21,
    ];
    let k: Vec<u32> = (0..64)
        .map(|i| ((i as f64 + 1.0).sin().abs() * 4294967296.0) as u32)
        .collect();
    let (mut a0, mut b0, mut c0, mut d0) =
        (0x67452301u32, 0xefcdab89u32, 0x98badcfeu32, 0x10325476u32);
    let mut msg = data.to_vec();
    msg.push(0x80);
    while msg.len() % 64 != 56 {
        msg.push(0);
    }
    msg.extend_from_slice(&((data.len() as u64).wrapping_mul(8)).to_le_bytes());
    for chunk in msg.chunks(64) {
        let m: Vec<u32> = chunk
            .chunks(4)
            .map(|w| u32::from_le_bytes([w[0], w[1], w[2], w[3]]))
            .collect();
        let (mut a, mut b, mut c, mut d) = (a0, b0, c0, d0);
        for i in 0..64 {
            let (f, g) = match i / 16 {
                0 => ((b & c) | (!b & d), i),
                1 => ((d & b) | (!d & c), (5 * i + 1) % 16),
                2 => (b ^ c ^ d, (3 * i + 5) % 16),
                _ => (c ^ (b | !d), (7 * i) % 16),
            };
            let f2 = f.wrapping_add(a).wrapping_add(k[i]).wrapping_add(m[g]);
            a = d;
            d = c;
            c = b;
            b = b.wrapping_add(f2.rotate_left(S[i]));
        }
        a0 = a0.wrapping_add(a);
        b0 = b0.wrapping_add(b);
        c0 = c0.wrapping_add(c);
        d0 = d0.wrapping_add(d);
    }
    [a0, b0, c0, d0]
        .iter()
        .flat_map(|v| v.to_le_bytes())
        .map(|b| format!("{b:02x}"))
        .collect()
}

impl Composio {
    /// Composio file upload (docs: `POST /api/v3.1/files/upload/request`, body `{toolkit_slug,
    /// tool_slug, filename, mimetype, md5}` -> `{key, new_presigned_url, metadata.storage_backend}`),
    /// then a `PUT` of the raw bytes to the presigned URL. `key` is the `s3key` of a tool file argument.
    fn upload_file_impl(&self, toolkit: &str, tool: &str, path: &Path) -> Result<(String, String)> {
        let meta = std::fs::metadata(path)
            .map_err(|e| format!("composio: cannot read attachment {}: {e}", path.display()))?;
        if !meta.is_file() {
            return Err(format!(
                "composio: attachment {} is not a file",
                path.display()
            ));
        }
        if meta.len() > MAX_UPLOAD_BYTES {
            return Err(format!(
                "composio: attachment {} is {} bytes, over the 25 MB limit",
                path.display(),
                meta.len()
            ));
        }
        let bytes = std::fs::read(path)
            .map_err(|e| format!("composio: cannot read attachment {}: {e}", path.display()))?;
        let name = path.file_name().and_then(|n| n.to_str()).ok_or_else(|| {
            format!(
                "composio: attachment {} has no usable file name",
                path.display()
            )
        })?;
        let mime = guess_mime(path);
        let req = json!({"toolkit_slug": toolkit, "tool_slug": tool, "filename": name, "mimetype": mime, "md5": md5_hex(&bytes)});
        let resp = self.request("POST", "/files/upload/request", &[], Some(&req))?;
        let key = resp["key"]
            .as_str()
            .filter(|k| !k.is_empty())
            .ok_or_else(|| {
                format!(
                    "composio: upload request for {name} returned no key: {}",
                    excerpt(&resp.to_string())
                )
            })?
            .to_owned();
        let url = resp["new_presigned_url"]
            .as_str()
            .or_else(|| resp["newPresignedUrl"].as_str())
            .filter(|u| !u.is_empty())
            .ok_or_else(|| {
                format!(
                    "composio: upload request for {name} returned no presigned URL: {}",
                    excerpt(&resp.to_string())
                )
            })?
            .to_owned();
        let azure = resp["metadata"]["storage_backend"].as_str() == Some("azure_blob_storage");
        let ctx = format!("composio: upload of {name}");
        let mime_owned = mime.to_owned();
        crate::google::off_runtime(move || {
            let client = reqwest::blocking::Client::builder()
                .connect_timeout(Duration::from_secs(15))
                .timeout(Duration::from_secs(120))
                .user_agent("freddai-connectors/1")
                .build()
                .map_err(|e| format!("{ctx}: cannot create HTTP client: {e}"))?;
            let mut put = client
                .put(&url)
                .header("Content-Type", mime_owned)
                .body(bytes);
            if azure {
                put = put.header("x-ms-blob-type", "BlockBlob");
            }
            let r = put
                .send()
                .map_err(|e| format!("{ctx}: PUT to presigned URL failed: {e}"))?;
            let status = r.status();
            if !status.is_success() {
                let text = r.text().unwrap_or_default();
                return Err(format!(
                    "{ctx}: presigned PUT -> HTTP {}: {}",
                    status.as_u16(),
                    excerpt(&text)
                ));
            }
            Ok(())
        })?;
        Ok((key, mime.to_owned()))
    }
}

impl Composio {
    pub fn new(root: &Path) -> Self {
        Self::with_store(root, default_store(root), BASE)
    }
    pub fn with_store(root: &Path, store: Arc<dyn SecretStore>, base: &str) -> Self {
        Composio {
            root: root.to_path_buf(),
            store,
            base: base.trim_end_matches('/').into(),
            timeout: REQUEST_TIMEOUT,
        }
    }
    /// The same client with the short launch budget: attaching `services` to a turn must never
    /// hold an ordinary chat for the full request timeout while the provider is down.
    fn for_launch(&self) -> Self {
        Composio {
            root: self.root.clone(),
            store: self.store.clone(),
            base: self.base.clone(),
            timeout: LAUNCH_TIMEOUT,
        }
    }

    fn key(&self) -> Result<Option<String>> {
        self.store.get(KEY_NAME).map_err(|e| {
            format!(
                "composio: cannot read API key from {} store: {e}",
                self.store.kind()
            )
        })
    }
    fn require_key(&self) -> Result<String> {
        self.key()?.ok_or_else(|| {
            "composio: no API key configured. Add one in Settings, Connections.".to_string()
        })
    }

    fn request(
        &self,
        method: &str,
        path: &str,
        query: &[(&str, &str)],
        body: Option<&Value>,
    ) -> Result<Value> {
        self.request_at(&self.base, method, path, query, body)
    }

    /// Tool execution lives on API v3 (`/api/v3/tools/execute/{slug}`, verified live); the rest of
    /// this client talks to v3.1. A test base without a version suffix is used as is.
    fn exec_base(&self) -> String {
        match self.base.strip_suffix("/api/v3.1") {
            Some(prefix) => format!("{prefix}/api/v3"),
            None => self.base.clone(),
        }
    }

    fn request_at(
        &self,
        base: &str,
        method: &str,
        path: &str,
        query: &[(&str, &str)],
        body: Option<&Value>,
    ) -> Result<Value> {
        let key = self.require_key()?;
        let url = format!("{base}{path}");
        let method_s = method.to_owned();
        let query: Vec<(String, String)> = query
            .iter()
            .map(|(k, v)| ((*k).into(), (*v).into()))
            .collect();
        let body = body.cloned();
        let ctx = format!("composio: {method} {path}");
        let timeout = self.timeout;
        crate::google::off_runtime(move || {
            let client = reqwest::blocking::Client::builder()
                .connect_timeout(timeout.min(Duration::from_secs(15)))
                .timeout(timeout)
                .user_agent("freddai-connectors/1")
                .build()
                .map_err(|e| format!("{ctx}: cannot create HTTP client: {e}"))?;
            let mut req = client
                .request(
                    method_s
                        .parse()
                        .map_err(|e| format!("{ctx}: bad method: {e}"))?,
                    &url,
                )
                .header("x-api-key", key);
            if !query.is_empty() {
                req = req.query(&query);
            }
            if let Some(b) = &body {
                req = req.json(b);
            }
            let resp = req
                .send()
                .map_err(|e| {
                    let kind = if e.is_timeout() {
                        "timeout"
                    } else if e.is_connect() {
                        "connection failed"
                    } else {
                        "transport error"
                    };
                    let hint = if ctx == "composio: GET /connected_accounts" {
                        " Could not load connected services. Check connectivity and retry."
                    } else {
                        ""
                    };
                    format!("{ctx}: request failed ({kind}): {}.{hint}", e.without_url())
                })?;
            let status = resp.status();
            let text = resp
                .text()
                .map_err(|e| format!("{ctx}: HTTP {status}: cannot read body: {e}"))?;
            if !status.is_success() {
                return Err(format!(
                    "{ctx} -> HTTP {}: {}",
                    status.as_u16(),
                    error_summary(&text)
                ));
            }
            if text.trim().is_empty() {
                return Ok(Value::Null);
            }
            serde_json::from_str(&text).map_err(|e| {
                format!(
                    "{ctx} -> HTTP {}: response is not JSON ({e}): {}",
                    status.as_u16(),
                    excerpt(&text)
                )
            })
        })
    }

    fn create_session(&self, body: &Value) -> Result<Value> {
        self.request("POST", "/tool_router/session", &[], Some(body))
    }
}

impl ServiceConnector for Composio {
    fn id(&self) -> &'static str {
        ID
    }
    fn configured(&self) -> bool {
        // An unreadable store is not "unconfigured": it is an error, surfaced by verify().
        !matches!(self.key(), Ok(None))
    }
    fn set_credential(&self, value: Option<&str>) -> Result<()> {
        match value.map(str::trim).filter(|v| !v.is_empty()) {
            Some(v) => self.store.set(KEY_NAME, v).map_err(|e| {
                format!(
                    "composio: cannot store API key in {} store: {e}",
                    self.store.kind()
                )
            }),
            None => self.store.delete(KEY_NAME).map_err(|e| {
                format!(
                    "composio: cannot delete API key from {} store: {e}",
                    self.store.kind()
                )
            }),
        }
    }
    fn verify(&self) -> Result<()> {
        self.request("GET", "/toolkits", &[("limit", "1")], None)
            .map(|_| ())
    }
    fn toolkits(&self) -> Vec<ToolkitInfo> {
        toolkit_list()
    }
    fn list(&self) -> Result<Vec<ConnectedService>> {
        let user = super::user_id(&self.root)?;
        let mut out = Vec::new();
        let mut cursor: Option<String> = None;
        for _ in 0..10 {
            let mut q = vec![("user_ids", user.as_str()), ("limit", "100")];
            if let Some(c) = &cursor {
                q.push(("cursor", c));
            }
            let page = self.request("GET", "/connected_accounts", &q, None)?;
            out.extend(parse_accounts(&page));
            match page["next_cursor"].as_str().filter(|s| !s.is_empty()) {
                Some(c) => cursor = Some(c.to_owned()),
                None => break,
            }
        }
        Ok(out)
    }
    fn connect(&self, toolkit: &str) -> Result<ConnectLink> {
        if !toolkit_list().iter().any(|t| t.slug == toolkit) {
            return Err(format!("composio: unsupported toolkit {toolkit:?}"));
        }
        let user = super::user_id(&self.root)?;
        let session = self
            .create_session(&json!({"user_id": user, "manage_connections": {"enable": false}}))?;
        let sid = session["session_id"].as_str().ok_or_else(|| {
            format!(
                "composio: POST /tool_router/session: response has no session_id: {}",
                excerpt(&session.to_string())
            )
        })?;
        let link = self.request(
            "POST",
            &format!("/tool_router/session/{sid}/link"),
            &[],
            Some(&json!({"toolkit": toolkit})),
        )?;
        match (link["redirect_url"].as_str(), link["connected_account_id"].as_str()) {
            (Some(url), Some(id)) => Ok(ConnectLink { url: url.into(), connection_id: id.into() }),
            _ => Err(format!("composio: POST /tool_router/session/{{id}}/link: response lacks redirect_url or connected_account_id: {}", excerpt(&link.to_string()))),
        }
    }
    fn disconnect(&self, id: &str) -> Result<()> {
        if id.is_empty()
            || !id
                .chars()
                .all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '-')
        {
            return Err(format!("composio: invalid connection id {id:?}"));
        }
        self.request("DELETE", &format!("/connected_accounts/{id}"), &[], None)
            .map(|_| ())
    }
    /// Enables only toolkits that have an `Active` connected account (via `list()`), not the whole
    /// catalogue. A key with nothing connected returns `None` rather than attaching an empty
    /// `services` server, and an unverified catalogue slug can never break thread launch. A failing
    /// `list()` is propagated (no fallback to the catalogue).
    fn mcp_server(&self, access: ToolAccess) -> Result<Option<McpServerSpec>> {
        let Some(key) = self.key()? else {
            return Ok(None);
        };
        let user = super::user_id(&self.root)?;
        let quick = self.for_launch();
        let slugs = active_toolkits(&quick.list()?);
        if slugs.is_empty() {
            return Ok(None);
        }
        let session = quick.create_session(&session_body(&user, access, &slugs))?;
        let url = session["mcp"]["url"].as_str().ok_or_else(|| {
            format!(
                "composio: POST /tool_router/session: response has no mcp.url: {}",
                excerpt(&session.to_string())
            )
        })?;
        // The raw API returns only the URL; the MCP endpoint takes the same x-api-key header.
        let headers = BTreeMap::from([("x-api-key".to_owned(), key)]);
        Ok(Some(McpServerSpec {
            name: super::SERVER_NAME.into(),
            transport: McpTransport::Http {
                url: url.into(),
                headers,
            },
        }))
    }
    fn is_write_tool(&self, tool_name: &str) -> bool {
        is_write_tool_name(tool_name)
    }
    fn enforces_read_only(&self) -> bool {
        true
    }
    fn secrets(&self) -> Result<Vec<String>> {
        Ok(self.key()?.into_iter().collect())
    }
    fn execute_tool(
        &self,
        toolkit: &str,
        slug: &str,
        connected_account_id: Option<&str>,
        arguments: Value,
    ) -> Result<Value> {
        if slug.is_empty() || !slug.chars().all(|c| c.is_ascii_alphanumeric() || c == '_') {
            return Err(format!("composio: invalid tool slug {slug:?}"));
        }
        let user = super::user_id(&self.root)?;
        let account = match connected_account_id {
            Some(id) => id.to_owned(),
            None => self
                .list()?
                .into_iter()
                .find(|s| s.toolkit == toolkit && s.status == ServiceStatus::Active)
                .map(|s| s.id)
                .ok_or_else(|| format!("composio: no active {toolkit} account is connected"))?,
        };
        // The execute validator requires the key even on replies. Composio documents
        // a nonempty subject as starting a new thread. Keep this wire quirk local.
        let mut arguments = arguments;
        if slug == "GMAIL_CREATE_EMAIL_DRAFT"
            && arguments["thread_id"].as_str().is_some_and(|id| !id.is_empty())
            && arguments["subject"].is_null()
        {
            arguments["subject"] = json!("");
        }
        let body =
            json!({"user_id": user, "connected_account_id": account, "arguments": arguments});
        let path = format!("/tools/execute/{slug}");
        let resp = self.request_at(&self.exec_base(), "POST", &path, &[], Some(&body))?;
        if resp["successful"].as_bool() == Some(true) {
            return Ok(resp.get("data").cloned().unwrap_or(Value::Null));
        }
        let err = match &resp["error"] {
            Value::String(s) if !s.is_empty() => s.clone(),
            Value::Null => "no error text".to_owned(),
            other => other.to_string(),
        };
        Err(format!(
            "composio: POST {path} -> HTTP 200: tool reported failure: {}",
            excerpt(&err)
        ))
    }
    fn upload_file(&self, toolkit: &str, tool: &str, path: &Path) -> Result<(String, String)> {
        self.upload_file_impl(toolkit, tool, path)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn write_tool_detection() {
        for w in [
            "GMAIL_SEND_EMAIL",
            "gmail_create_email_draft",
            "mcp__services__GMAIL_DELETE_MESSAGE",
            "GOOGLECALENDAR_UPDATE_EVENT",
            "GMAIL_REPLY_TO_THREAD",
            "GMAIL_FORWARD_MESSAGE",
            "SLACK_POST_MESSAGE",
            "GMAIL_MOVE_TO_TRASH",
            "GMAIL_ADD_LABEL_TO_EMAIL",
            "GMAIL_REMOVE_LABEL",
            "GOOGLEDRIVE_UPLOAD_FILE",
            "GITHUB_PATCH_ISSUE",
            "NOTION_INSERT_ROW",
            "SLACK_SET_STATUS",
            "GMAIL_MARK_AS_READ",
            "GMAIL_MODIFY_THREAD",
            "GMAIL_ARCHIVE_THREAD",
            "COMPOSIO_MULTI_EXECUTE_TOOL",
        ] {
            assert!(is_write_tool_name(w), "{w}");
        }
        for r in [
            "GMAIL_GET_PROFILE",
            "GMAIL_LIST_THREADS",
            "GMAIL_FETCH_EMAILS",
            "mcp__services__SLACK_SEARCH_MESSAGES",
            "GOOGLECALENDAR_FIND_EVENT",
            "NOTION_READ_PAGE",
            "GITHUB_GET_ADDRESS_BOOK",
            "COMPOSIO_SEARCH_TOOLS",
        ] {
            assert!(!is_write_tool_name(r), "{r}");
        }
    }

    #[test]
    fn status_mapping() {
        assert_eq!(map_status("ACTIVE"), ServiceStatus::Active);
        assert_eq!(map_status("INITIALIZING"), ServiceStatus::Initiated);
        assert_eq!(map_status("INITIATED"), ServiceStatus::Initiated);
        assert_eq!(map_status("EXPIRED"), ServiceStatus::Expired);
        assert_eq!(map_status("FAILED"), ServiceStatus::Failed);
        assert_eq!(map_status("INACTIVE"), ServiceStatus::Failed);
        assert_eq!(map_status("whatever"), ServiceStatus::Failed);
    }

    #[test]
    fn accounts_parse_without_reading_tokens() {
        let page = json!({"items":[
            {"id":"ca_1","toolkit":{"slug":"gmail"},"status":"ACTIVE","created_at":"2026-01-02T03:04:05Z","state":{"val":{"displayName":"me@x.org","oauth_token":"SECRET"}},"data":{"access_token":"SECRET"},"alias":null},
            {"id":"ca_2","toolkit":{"slug":"slack"},"status":"FAILED","status_reason":"revoked","alias":"work"},
            {"toolkit":{"slug":"x"},"status":"ACTIVE"}
        ],"next_cursor":null});
        let v = parse_accounts(&page);
        assert_eq!(v.len(), 2);
        assert_eq!(v[0].account.as_deref(), Some("me@x.org"));
        assert_eq!(v[0].label, "Gmail");
        assert_eq!(v[0].last_error, None);
        assert_eq!(v[1].status, ServiceStatus::Failed);
        assert_eq!(v[1].last_error.as_deref(), Some("FAILED: revoked"));
        assert_eq!(v[1].account.as_deref(), Some("work"));
        assert!(!json!(v).to_string().contains("SECRET"));
    }

    #[test]
    fn read_only_session_blocks_writes_server_side() {
        let slugs = vec!["gmail".to_string()];
        let full = session_body("u", ToolAccess::Full, &slugs);
        assert!(full.get("tags").is_none() && full.get("workbench").is_none());
        let ro = session_body("u", ToolAccess::ReadOnly, &slugs);
        assert_eq!(
            ro["tags"]["disable"],
            json!(["createHint", "updateHint", "destructiveHint"])
        );
        assert_eq!(ro["workbench"]["enable"], false);
        assert_eq!(ro["toolkits"]["enable"], json!(["gmail"]));
    }

    fn svc(toolkit: &str, status: ServiceStatus) -> ConnectedService {
        ConnectedService {
            id: format!("ca_{toolkit}"),
            provider: ID.into(),
            toolkit: toolkit.into(),
            label: toolkit.into(),
            account: None,
            status,
            connected_at: None,
            last_error: None,
        }
    }

    #[test]
    fn active_toolkits_dedup_and_sort() {
        let v = vec![
            svc("slack", ServiceStatus::Active),
            svc("gmail", ServiceStatus::Active),
            svc("slack", ServiceStatus::Active),
        ];
        assert_eq!(
            active_toolkits(&v),
            vec!["slack".to_string()],
            "gmail is never enabled for agents (freddai_mail_* reaches it per account)"
        );
        let v = vec![
            svc("slack", ServiceStatus::Active),
            svc("notion", ServiceStatus::Active),
            svc("slack", ServiceStatus::Active),
        ];
        assert_eq!(
            active_toolkits(&v),
            vec!["notion".to_string(), "slack".to_string()]
        );
    }

    #[test]
    fn active_toolkits_exclude_non_active() {
        let v = vec![
            svc("gmail", ServiceStatus::Failed),
            svc("slack", ServiceStatus::Expired),
            svc("notion", ServiceStatus::Initiated),
            svc("linear", ServiceStatus::Active),
        ];
        assert_eq!(active_toolkits(&v), vec!["linear".to_string()]);
        // Another account of the same toolkit being active still enables it.
        let v = vec![
            svc("slack", ServiceStatus::Failed),
            svc("slack", ServiceStatus::Active),
        ];
        assert_eq!(active_toolkits(&v), vec!["slack".to_string()]);
        // Gmail never reaches the agent-facing session, active or not.
        let v = vec![
            svc("gmail", ServiceStatus::Failed),
            svc("gmail", ServiceStatus::Active),
        ];
        assert!(active_toolkits(&v).is_empty());
    }

    #[test]
    fn active_toolkits_empty() {
        assert!(active_toolkits(&[]).is_empty());
    }

    #[test]
    fn session_body_enables_exactly_given_slugs() {
        let slugs = vec!["gmail".to_string(), "slack".to_string()];
        for access in [ToolAccess::Full, ToolAccess::ReadOnly] {
            assert_eq!(
                session_body("u", access, &slugs)["toolkits"]["enable"],
                json!(["gmail", "slack"])
            );
        }
    }

    #[test]
    fn credential_roundtrip_and_unconfigured() {
        let root = std::env::temp_dir().join(format!("freddai-composio-{}", uuid::Uuid::new_v4()));
        let c = Composio::with_store(
            &root,
            Arc::new(crate::google::store::MemorySecretStore::default()),
            "http://127.0.0.1:1",
        );
        assert!(!c.configured());
        assert!(c.mcp_server(ToolAccess::Full).unwrap().is_none());
        assert!(c.verify().unwrap_err().contains("no API key"));
        c.set_credential(Some(" k123 ")).unwrap();
        assert!(c.configured());
        assert_eq!(c.secrets().unwrap(), vec!["k123".to_string()]);
        // Unreachable server: the failure is loud and names the request.
        assert!(c
            .verify()
            .unwrap_err()
            .starts_with("composio: GET /toolkits"));
        c.set_credential(None).unwrap();
        assert!(!c.configured());
        assert!(c
            .connect("nope")
            .unwrap_err()
            .contains("unsupported toolkit"));
        assert!(c.disconnect("../x").is_err());
    }

    // ---- HTTP-level tests against a tiny scripted local server ----

    type Seen = Arc<std::sync::Mutex<Vec<(String, String, String, Option<String>)>>>;

    /// Serves `(status, body)` per `(method, path-without-query)` on 127.0.0.1:0; records
    /// (method, full path, body, x-api-key) of every request. Unscripted routes get 404.
    fn serve(mut routes: Vec<(&'static str, &'static str, u16, &'static str)>) -> (String, Seen) {
        use std::io::{Read, Write};
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let base = format!("http://{}", listener.local_addr().unwrap());
        let seen: Seen = Arc::default();
        let log = seen.clone();
        std::thread::spawn(move || {
            for stream in listener.incoming() {
                let Ok(mut s) = stream else { break };
                let mut buf = Vec::new();
                let mut chunk = [0u8; 4096];
                let (head_end, len) = loop {
                    let n = s.read(&mut chunk).unwrap_or(0);
                    buf.extend_from_slice(&chunk[..n]);
                    if let Some(i) = buf.windows(4).position(|w| w == b"\r\n\r\n") {
                        let head = String::from_utf8_lossy(&buf[..i]).to_ascii_lowercase();
                        let len = head
                            .lines()
                            .find_map(|l| l.strip_prefix("content-length:"))
                            .and_then(|v| v.trim().parse::<usize>().ok())
                            .unwrap_or(0);
                        break (i + 4, len);
                    }
                    if n == 0 {
                        break (buf.len(), 0);
                    }
                };
                while buf.len() < head_end + len {
                    let n = s.read(&mut chunk).unwrap_or(0);
                    if n == 0 {
                        break;
                    }
                    buf.extend_from_slice(&chunk[..n]);
                }
                let head = String::from_utf8_lossy(&buf[..head_end.min(buf.len())]).to_string();
                let mut first = head.lines().next().unwrap_or("").split_whitespace();
                let (method, path) = (
                    first.next().unwrap_or("").to_owned(),
                    first.next().unwrap_or("").to_owned(),
                );
                let key = head.lines().find_map(|l| {
                    l.to_ascii_lowercase()
                        .strip_prefix("x-api-key:")
                        .map(|v| v.trim().to_owned())
                });
                let body = String::from_utf8_lossy(&buf[head_end.min(buf.len())..]).to_string();
                let bare = path.split('?').next().unwrap_or("").to_owned();
                let (status, resp) = routes
                    .iter()
                    .find(|r| r.0 == method && r.1 == bare)
                    .map(|r| (r.2, r.3))
                    .unwrap_or((404, "{}"));
                log.lock().unwrap().push((method, path, body, key));
                if status == 0 {
                    // Simulate a transport failure once, then serve the next matching route.
                    routes.remove(routes.iter().position(|r| r.2 == 0 && r.1 == bare).unwrap());
                    continue;
                }
                let _ = write!(s, "HTTP/1.1 {status} X\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{resp}", resp.len());
            }
        });
        (base, seen)
    }

    fn connector(base: &str) -> (Composio, PathBuf) {
        let root = std::env::temp_dir().join(format!("freddai-composio-{}", uuid::Uuid::new_v4()));
        let c = Composio::with_store(
            &root,
            Arc::new(crate::google::store::MemorySecretStore::default()),
            base,
        );
        c.set_credential(Some("key-abc")).unwrap();
        (c, root)
    }

    const ACCOUNTS: &str = r#"{"items":[{"id":"ca_1","toolkit":{"slug":"gmail"},"status":"ACTIVE"},{"id":"ca_2","toolkit":{"slug":"github"},"status":"ACTIVE"},{"id":"ca_3","toolkit":{"slug":"slack"},"status":"INITIATED"}],"next_cursor":null}"#;
    const SESSION: &str =
        r#"{"session_id":"s1","mcp":{"url":"http://127.0.0.1/mcp/s1","type":"http"}}"#;

    fn session_requests(seen: &Seen) -> Vec<Value> {
        seen.lock()
            .unwrap()
            .iter()
            .filter(|r| r.0 == "POST" && r.1 == "/tool_router/session")
            .map(|r| serde_json::from_str(&r.2).unwrap())
            .collect()
    }

    #[test]
    fn mcp_server_enables_only_active_toolkits() {
        let (base, seen) = serve(vec![
            ("GET", "/connected_accounts", 200, ACCOUNTS),
            ("POST", "/tool_router/session", 200, SESSION),
        ]);
        let (c, root) = connector(&base);
        let user = super::super::user_id(&root).unwrap();
        let spec = c
            .mcp_server(ToolAccess::Full)
            .unwrap()
            .expect("server attached");
        assert_eq!(spec.name, "services");
        let McpTransport::Http { url, headers } = spec.transport else {
            panic!("expected Http transport")
        };
        assert_eq!(url, "http://127.0.0.1/mcp/s1");
        assert_eq!(
            headers.get("x-api-key").map(String::as_str),
            Some("key-abc")
        );
        let reqs = session_requests(&seen);
        assert_eq!(reqs.len(), 1);
        assert_eq!(reqs[0]["toolkits"]["enable"], json!(["github"]));
        assert_eq!(reqs[0]["user_id"], json!(user));
        for k in ["tags", "workbench", "manage_connections"] {
            assert!(reqs[0].get(k).is_none(), "Full must not set {k}");
        }
        // The list request carried the key and the user id.
        let list = seen
            .lock()
            .unwrap()
            .iter()
            .find(|r| r.0 == "GET")
            .cloned()
            .unwrap();
        assert_eq!(list.3.as_deref(), Some("key-abc"));
        assert!(list.1.contains(&format!("user_ids={user}")), "{}", list.1);

        c.mcp_server(ToolAccess::ReadOnly).unwrap().unwrap();
        let ro = &session_requests(&seen)[1];
        assert_eq!(ro["toolkits"]["enable"], json!(["github"]));
        assert_eq!(
            ro["tags"]["disable"],
            json!(["createHint", "updateHint", "destructiveHint"])
        );
        assert_eq!(ro["workbench"]["enable"], false);
        assert_eq!(ro["manage_connections"]["enable"], false);
    }

    #[test]
    fn mcp_server_never_enables_gmail_for_agents() {
        let gmail_only = r#"{"items":[{"id":"ca_1","toolkit":{"slug":"gmail"},"status":"ACTIVE"}],"next_cursor":null}"#;
        let (base, seen) = serve(vec![
            ("GET", "/connected_accounts", 200, gmail_only),
            ("POST", "/tool_router/session", 200, SESSION),
        ]);
        let (c, _root) = connector(&base);
        assert_eq!(
            c.mcp_server(ToolAccess::Full).unwrap(),
            None,
            "a Gmail-only key attaches no services server"
        );
        assert!(session_requests(&seen).is_empty());
        // Host-side REST execution does not depend on the session toolkit list.
        assert_eq!(c.list().unwrap().len(), 1);
    }

    #[test]
    fn mcp_server_without_active_accounts_attaches_nothing() {
        let only_initiated = r#"{"items":[{"id":"ca_3","toolkit":{"slug":"slack"},"status":"INITIATED"}],"next_cursor":null}"#;
        let (base, seen) = serve(vec![
            ("GET", "/connected_accounts", 200, only_initiated),
            ("POST", "/tool_router/session", 200, SESSION),
        ]);
        let (c, _root) = connector(&base);
        assert_eq!(c.mcp_server(ToolAccess::Full).unwrap(), None);
        assert!(session_requests(&seen).is_empty());
    }

    #[test]
    fn mcp_server_propagates_list_failure() {
        let (base, seen) = serve(vec![
            (
                "GET",
                "/connected_accounts",
                401,
                r#"{"error":"invalid api key"}"#,
            ),
            ("POST", "/tool_router/session", 200, SESSION),
        ]);
        let (c, _root) = connector(&base);
        let err = c.mcp_server(ToolAccess::Full).unwrap_err();
        for needle in ["composio", "401", "invalid api key"] {
            assert!(err.contains(needle), "{needle} missing from: {err}");
        }
        assert!(session_requests(&seen).is_empty());
    }

    /// The 2026-12-21 outage body: the error is one plain line with the support identifiers, no JSON.
    #[test]
    fn provider_500_is_one_plain_line() {
        const BODY: &str = r#"{"error":{"message":"Failed to fetch API key information from DB","code":809,"slug":"APIKey_InternalServerError","status":500,"request_id":"93480f4d-07a6-45f5-ba0d-62be20ae6f5a","suggested_fix":"Please retry the request. If the issue persists, contact support."}}"#;
        let (base, seen) = serve(vec![
            ("GET", "/connected_accounts", 500, BODY),
            ("POST", "/tool_router/session", 200, SESSION),
        ]);
        let (c, _) = connector(&base);
        let err = c.mcp_server(ToolAccess::Full).unwrap_err();
        assert_eq!(err, "composio: GET /connected_accounts -> HTTP 500: Failed to fetch API key information from DB (APIKey_InternalServerError, code 809, request 93480f4d-07a6-45f5-ba0d-62be20ae6f5a)");
        assert!(!err.contains('{') && !err.contains("suggested_fix") && !err.contains("key-abc"), "{err}");
        assert!(session_requests(&seen).is_empty());
    }

    #[test]
    fn error_summary_shapes() {
        assert_eq!(error_summary(r#"{"error":"invalid api key"}"#), "invalid api key");
        assert_eq!(error_summary(r#"{"error":{"message":"Nope"}}"#), "Nope");
        assert_eq!(error_summary("<html>Bad gateway</html>"), "<html>Bad gateway</html>");
        assert_eq!(error_summary(r#"{"unexpected":true}"#), r#"{"unexpected":true}"#);
    }

    #[test]
    fn account_transport_error_is_redacted_and_next_launch_recovers() {
        let (base, seen) = serve(vec![
            ("GET", "/connected_accounts", 0, ""),
            ("GET", "/connected_accounts", 200, ACCOUNTS),
            ("POST", "/tool_router/session", 200, SESSION),
        ]);
        let (c, _) = connector(&base);
        let err = c.mcp_server(ToolAccess::Full).unwrap_err();
        assert!(err.contains("GET /connected_accounts") && err.contains("retry"), "{err}");
        assert!(!err.contains("user_ids") && !err.contains("http://"));
        assert!(session_requests(&seen).is_empty());
        assert!(c.mcp_server(ToolAccess::Full).unwrap().is_some());
    }

    #[test]
    fn threaded_draft_wire_body_keeps_attachment_and_empty_subject() {
        let ok = r#"{"data":{"id":"d1","message":{"id":"m1"}},"error":null,"successful":true}"#;
        let (base, seen) = serve(vec![(
            "POST",
            "/tools/execute/GMAIL_CREATE_EMAIL_DRAFT",
            200,
            ok,
        )]);
        let (c, root) = connector(&base);
        let data = c
            .execute_tool(
                "gmail",
                "GMAIL_CREATE_EMAIL_DRAFT",
                Some("ca_1"),
                crate::scout_mail::draft_call(
                    &crate::scout_mail::parse_outgoing(&json!({
                        "mode":"reply","thread_id":"abc","subject":"Re: Example",
                        "to":["b@example.com"],"body":"Hello"
                    }), true).unwrap(),
                    Some("abc"),
                    &[json!({"name":"image.png","s3key":"mock","mimetype":"image/png"})],
                ),
            )
            .unwrap();
        assert_eq!(data["id"], "d1");
        let r = seen.lock().unwrap()[0].clone();
        assert_eq!(r.3.as_deref(), Some("key-abc"));
        let body: Value = serde_json::from_str(&r.2).unwrap();
        assert_eq!(
            body,
            json!({"user_id": super::super::user_id(&root).unwrap(), "connected_account_id": "ca_1", "arguments": {
                "thread_id":"abc","subject":"","body":"Hello","user_id":"me","is_html":false,
                "include_signature":true,"recipient_email":"b@example.com",
                "extra_recipients":[],"cc":[],"bcc":[],
                "attachment":{"name":"image.png","s3key":"mock","mimetype":"image/png"}
            }})
        );
    }

    /// Send and forward need nothing special in the connector: `execute_tool` posts any `GMAIL_*` slug, so the Scout
    /// Send / Forward steps (`scout_mail::send_call`) reach Composio's own send, reply and forward actions.
    #[test]
    fn execute_tool_carries_send_reply_and_forward_slugs() {
        let ok = r#"{"data":{"id":"m9","threadId":"t9"},"error":null,"successful":true}"#;
        let (base, seen) = serve(vec![
            ("POST", "/tools/execute/GMAIL_REPLY_TO_THREAD", 200, ok),
            ("POST", "/tools/execute/GMAIL_FORWARD_MESSAGE", 200, ok),
        ]);
        let (c, _root) = connector(&base);
        let reply = json!({"thread_id": "1a", "message_body": "Thanks", "recipient_email": "bob@x.com", "user_id": "me"});
        let fwd = json!({"message_id": "1b", "recipients": ["boss@x.com"], "additional_text": "FYI", "user_id": "me"});
        assert_eq!(
            c.execute_tool(
                "gmail",
                "GMAIL_REPLY_TO_THREAD",
                Some("ca_1"),
                reply.clone()
            )
            .unwrap()["id"],
            "m9"
        );
        assert_eq!(
            c.execute_tool("gmail", "GMAIL_FORWARD_MESSAGE", Some("ca_1"), fwd.clone())
                .unwrap()["id"],
            "m9"
        );
        let posts: Vec<Value> = seen
            .lock()
            .unwrap()
            .iter()
            .filter(|r| r.0 == "POST")
            .map(|r| serde_json::from_str::<Value>(&r.2).unwrap()["arguments"].clone())
            .collect();
        assert_eq!(posts, vec![reply, fwd]);
    }

    #[test]
    fn execute_tool_resolves_the_active_account_when_none_given() {
        let ok = r#"{"data":{},"error":null,"successful":true}"#;
        let (base, seen) = serve(vec![
            ("GET", "/connected_accounts", 200, ACCOUNTS),
            ("POST", "/tools/execute/GITHUB_X", 200, ok),
        ]);
        let (c, _root) = connector(&base);
        c.execute_tool("github", "GITHUB_X", None, json!({}))
            .unwrap();
        let post = seen
            .lock()
            .unwrap()
            .iter()
            .find(|r| r.0 == "POST")
            .cloned()
            .unwrap();
        assert_eq!(
            serde_json::from_str::<Value>(&post.2).unwrap()["connected_account_id"],
            "ca_2"
        );
        assert!(c
            .execute_tool("notion", "GITHUB_X", None, json!({}))
            .unwrap_err()
            .contains("no active notion account"));
    }

    #[test]
    fn draft_validation_failure_surfaces_once_even_on_http_success() {
        let (base, seen) = serve(vec![(
            "POST",
            "/tools/execute/GMAIL_CREATE_EMAIL_DRAFT",
            200,
            r#"{"successful":false,"error":"Invalid request data provided\n- Following fields are missing: {'subject'}"}"#,
        )]);
        let (c, _) = connector(&base);
        let err = c.execute_tool("gmail", "GMAIL_CREATE_EMAIL_DRAFT", Some("ca_1"),
            json!({"thread_id":"abc"})).unwrap_err();
        for part in ["GMAIL_CREATE_EMAIL_DRAFT", "HTTP 200", "missing", "subject"] {
            assert!(err.contains(part), "{err}");
        }
        assert_eq!(seen.lock().unwrap().len(), 1);
    }

    #[test]
    fn execute_tool_surfaces_provider_failure() {
        let bad = r#"{"data":{},"error":"Requested entity was not found.","successful":false}"#;
        let (base, _seen) = serve(vec![(
            "POST",
            "/tools/execute/GMAIL_DELETE_DRAFT",
            200,
            bad,
        )]);
        let (c, _root) = connector(&base);
        let err = c
            .execute_tool(
                "gmail",
                "GMAIL_DELETE_DRAFT",
                Some("ca_1"),
                json!({"draft_id":"r1"}),
            )
            .unwrap_err();
        for needle in [
            "composio",
            "GMAIL_DELETE_DRAFT",
            "HTTP 200",
            "Requested entity was not found.",
        ] {
            assert!(err.contains(needle), "{needle} missing from: {err}");
        }
    }

    #[test]
    fn execute_tool_surfaces_http_4xx() {
        let (base, _seen) = serve(vec![(
            "POST",
            "/tools/execute/GMAIL_SEND_EMAIL",
            400,
            r#"{"error":{"message":"bad arguments"}}"#,
        )]);
        let (c, _root) = connector(&base);
        let err = c
            .execute_tool("gmail", "GMAIL_SEND_EMAIL", Some("ca_1"), json!({}))
            .unwrap_err();
        for needle in [
            "composio",
            "/tools/execute/GMAIL_SEND_EMAIL",
            "HTTP 400",
            "bad arguments",
        ] {
            assert!(err.contains(needle), "{needle} missing from: {err}");
        }
        assert!(c
            .execute_tool("gmail", "../x", Some("ca_1"), json!({}))
            .unwrap_err()
            .contains("invalid tool slug"));
    }

    #[test]
    fn md5_matches_known_vectors() {
        assert_eq!(md5_hex(b""), "d41d8cd98f00b204e9800998ecf8427e");
        assert_eq!(md5_hex(b"abc"), "900150983cd24fb0d6963f7d28e17f72");
        assert_eq!(
            md5_hex(b"The quick brown fox jumps over the lazy dog"),
            "9e107d9d372bb6826bd81d3542a419d6"
        );
    }

    #[test]
    fn upload_file_requests_presigned_url_then_puts_bytes() {
        // Storage server (PUT target) first, then the API server whose response points at it.
        let (storage, seen_put) = serve(vec![("PUT", "/bucket/obj", 200, "{}")]);
        let resp: &'static str = Box::leak(format!(r#"{{"id":"f1","key":"123/gmail/SEND/file-1","new_presigned_url":"{storage}/bucket/obj","metadata":{{"storage_backend":"s3"}}}}"#).into_boxed_str());
        let (base3, seen3) = serve(vec![("POST", "/files/upload/request", 200, resp)]);
        let (c, root) = connector(&base3);
        let f = root.join("note.pdf");
        std::fs::create_dir_all(&root).unwrap();
        std::fs::write(&f, b"abc").unwrap();
        let (key, mime) = c.upload_file("gmail", "GMAIL_SEND_EMAIL", &f).unwrap();
        assert_eq!(
            (key.as_str(), mime.as_str()),
            ("123/gmail/SEND/file-1", "application/pdf")
        );
        let put = seen_put.lock().unwrap().clone();
        assert_eq!(
            (put[0].0.as_str(), put[0].1.as_str(), put[0].2.as_str()),
            ("PUT", "/bucket/obj", "abc")
        );
        let seen = seen3.lock().unwrap().clone();
        assert_eq!(seen[0].1, "/files/upload/request");
        assert_eq!(seen[0].3.as_deref(), Some("key-abc"));
        let body: Value = serde_json::from_str(&seen[0].2).unwrap();
        assert_eq!(
            body,
            json!({"toolkit_slug":"gmail","tool_slug":"GMAIL_SEND_EMAIL","filename":"note.pdf","mimetype":"application/pdf","md5":"900150983cd24fb0d6963f7d28e17f72"})
        );
    }

    #[test]
    fn upload_file_errors_are_loud() {
        let (base, _) = serve(vec![(
            "POST",
            "/files/upload/request",
            200,
            r#"{"key":"k"}"#,
        )]);
        let (c, root) = connector(&base);
        std::fs::create_dir_all(&root).unwrap();
        let f = root.join("a.txt");
        std::fs::write(&f, b"x").unwrap();
        assert!(c
            .upload_file("gmail", "GMAIL_SEND_EMAIL", &f)
            .unwrap_err()
            .contains("no presigned URL"));
        assert!(c
            .upload_file("gmail", "GMAIL_SEND_EMAIL", &root.join("missing.txt"))
            .unwrap_err()
            .contains("cannot read attachment"));
        let (base, _) = serve(vec![]);
        let (c, _) = connector(&base);
        assert!(c
            .upload_file("gmail", "GMAIL_SEND_EMAIL", &f)
            .unwrap_err()
            .contains("HTTP 404"));
    }

    #[test]
    fn exec_base_targets_v3() {
        let root = std::env::temp_dir();
        let c = Composio::with_store(
            &root,
            Arc::new(crate::google::store::MemorySecretStore::default()),
            BASE,
        );
        assert_eq!(c.exec_base(), "https://backend.composio.dev/api/v3");
    }

    #[test]
    fn connect_uses_tool_router_link_flow() {
        let link = r#"{"redirect_url":"https://connect.example/x","connected_account_id":"ca_1"}"#;
        let (base, seen) = serve(vec![
            ("POST", "/tool_router/session", 200, SESSION),
            ("POST", "/tool_router/session/s1/link", 200, link),
        ]);
        let (c, root) = connector(&base);
        let out = c.connect("github").unwrap();
        assert_eq!(
            (out.url.as_str(), out.connection_id.as_str()),
            ("https://connect.example/x", "ca_1")
        );
        let reqs = session_requests(&seen);
        assert_eq!(reqs.len(), 1);
        assert_eq!(reqs[0]["manage_connections"]["enable"], false);
        assert_eq!(
            reqs[0]["user_id"],
            json!(super::super::user_id(&root).unwrap())
        );
        let l = seen
            .lock()
            .unwrap()
            .iter()
            .find(|r| r.1 == "/tool_router/session/s1/link")
            .cloned()
            .unwrap();
        assert_eq!(
            serde_json::from_str::<Value>(&l.2).unwrap(),
            json!({"toolkit": "github"})
        );
    }
}
