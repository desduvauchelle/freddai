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
use std::{collections::BTreeMap, path::{Path, PathBuf}, sync::Arc, time::Duration};

const ID: &str = "composio";
const BASE: &str = "https://backend.composio.dev/api/v3.1";
const KEY_NAME: &str = "composio.api_key";
#[cfg(all(not(test), target_os = "macos"))]
const KEYCHAIN_SERVICE: &str = "com.freddai.connectors";

pub struct Composio {
    root: PathBuf,
    store: Arc<dyn SecretStore>,
    base: String,
}

fn default_store(root: &Path) -> Arc<dyn SecretStore> {
    #[cfg(test)]
    {
        let _ = root;
        Arc::new(crate::google::store::MemorySecretStore::new())
    }
    #[cfg(all(not(test), target_os = "macos"))]
    {
        let _ = root;
        Arc::new(crate::google::store::KeychainSecretStore::with_service(KEYCHAIN_SERVICE))
    }
    #[cfg(all(not(test), not(target_os = "macos")))]
    {
        Arc::new(crate::google::store::FileSecretStore::at(root.join("connectors").join("secrets.json")))
    }
}

fn tk(slug: &str, label: &str, kinds: &[&str]) -> ToolkitInfo {
    ToolkitInfo { slug: slug.into(), label: label.into(), kinds: kinds.iter().map(|k| (*k).into()).collect() }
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
    page["items"].as_array().map(|a| a.as_slice()).unwrap_or(&[]).iter().filter_map(|it| {
        let id = it["id"].as_str()?.to_owned();
        let toolkit = it["toolkit"]["slug"].as_str().unwrap_or_default().to_owned();
        let raw = it["status"].as_str().unwrap_or("UNKNOWN");
        let status = map_status(raw);
        let label = labels.iter().find(|t| t.slug == toolkit).map(|t| t.label.clone()).unwrap_or_else(|| toolkit.clone());
        let account = it["state"]["val"]["displayName"].as_str().or(it["alias"].as_str()).filter(|s| !s.is_empty()).map(str::to_owned);
        let last_error = (status != ServiceStatus::Active && status != ServiceStatus::Initiated).then(|| {
            match it["status_reason"].as_str().filter(|s| !s.is_empty()) {
                Some(r) => format!("{raw}: {r}"),
                None => raw.to_owned(),
            }
        });
        Some(ConnectedService { id, provider: ID.into(), toolkit, label, account, status, connected_at: it["created_at"].as_str().map(str::to_owned), last_error })
    }).collect()
}

/// Toolkit slugs with at least one `Active` connected account: deduplicated and sorted.
pub fn active_toolkits(services: &[ConnectedService]) -> Vec<String> {
    let mut slugs: Vec<String> = services.iter().filter(|s| s.status == ServiceStatus::Active && !s.toolkit.is_empty()).map(|s| s.toolkit.clone()).collect();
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
    "SEND", "CREATE", "DELETE", "UPDATE", "REPLY", "FORWARD", "POST", "MOVE", "TRASH", "ARCHIVE", "MODIFY", "ADD", "REMOVE", "UPLOAD", "PATCH", "INSERT", "SET", "MARK",
];
const READ_VERBS: [&str; 6] = ["GET", "LIST", "FETCH", "SEARCH", "FIND", "READ"];

/// First verb-like token decides. Unknown verbs count as writes (fail closed).
pub fn is_write_tool_name(name: &str) -> bool {
    let upper = name.to_ascii_uppercase();
    let bare = upper.strip_prefix("MCP__SERVICES__").unwrap_or(&upper);
    for token in bare.split(|c: char| c == '_' || c == '-').filter(|t| !t.is_empty()) {
        if READ_VERBS.iter().any(|v| token == *v) {
            return false;
        }
        if WRITE_VERBS.iter().any(|v| token.starts_with(v)) {
            return true;
        }
    }
    true
}

fn excerpt(body: &str) -> String {
    let t: String = body.chars().take(300).collect();
    if body.chars().count() > 300 { format!("{t}...") } else { t }
}

impl Composio {
    pub fn new(root: &Path) -> Self {
        Self::with_store(root, default_store(root), BASE)
    }
    pub fn with_store(root: &Path, store: Arc<dyn SecretStore>, base: &str) -> Self {
        Composio { root: root.to_path_buf(), store, base: base.trim_end_matches('/').into() }
    }

    fn key(&self) -> Result<Option<String>> {
        self.store.get(KEY_NAME).map_err(|e| format!("composio: cannot read API key from {} store: {e}", self.store.kind()))
    }
    fn require_key(&self) -> Result<String> {
        self.key()?.ok_or_else(|| "composio: no API key configured. Add one in Settings, Connections.".to_string())
    }

    fn request(&self, method: &str, path: &str, query: &[(&str, &str)], body: Option<&Value>) -> Result<Value> {
        let key = self.require_key()?;
        let url = format!("{}{path}", self.base);
        let method_s = method.to_owned();
        let query: Vec<(String, String)> = query.iter().map(|(k, v)| ((*k).into(), (*v).into())).collect();
        let body = body.cloned();
        let ctx = format!("composio: {method} {path}");
        crate::google::off_runtime(move || {
            let client = reqwest::blocking::Client::builder()
                .connect_timeout(Duration::from_secs(15))
                .timeout(Duration::from_secs(30))
                .user_agent("freddai-connectors/1")
                .build()
                .map_err(|e| format!("{ctx}: cannot create HTTP client: {e}"))?;
            let mut req = client.request(method_s.parse().map_err(|e| format!("{ctx}: bad method: {e}"))?, &url).header("x-api-key", key);
            if !query.is_empty() {
                req = req.query(&query);
            }
            if let Some(b) = &body {
                req = req.json(b);
            }
            let resp = req.send().map_err(|e| format!("{ctx}: request failed: {e}"))?;
            let status = resp.status();
            let text = resp.text().map_err(|e| format!("{ctx}: HTTP {status}: cannot read body: {e}"))?;
            if !status.is_success() {
                return Err(format!("{ctx} -> HTTP {}: {}", status.as_u16(), excerpt(&text)));
            }
            if text.trim().is_empty() {
                return Ok(Value::Null);
            }
            serde_json::from_str(&text).map_err(|e| format!("{ctx} -> HTTP {}: response is not JSON ({e}): {}", status.as_u16(), excerpt(&text)))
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
            Some(v) => self.store.set(KEY_NAME, v).map_err(|e| format!("composio: cannot store API key in {} store: {e}", self.store.kind())),
            None => self.store.delete(KEY_NAME).map_err(|e| format!("composio: cannot delete API key from {} store: {e}", self.store.kind())),
        }
    }
    fn verify(&self) -> Result<()> {
        self.request("GET", "/toolkits", &[("limit", "1")], None).map(|_| ())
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
        let session = self.create_session(&json!({"user_id": user, "manage_connections": {"enable": false}}))?;
        let sid = session["session_id"].as_str().ok_or_else(|| format!("composio: POST /tool_router/session: response has no session_id: {}", excerpt(&session.to_string())))?;
        let link = self.request("POST", &format!("/tool_router/session/{sid}/link"), &[], Some(&json!({"toolkit": toolkit})))?;
        match (link["redirect_url"].as_str(), link["connected_account_id"].as_str()) {
            (Some(url), Some(id)) => Ok(ConnectLink { url: url.into(), connection_id: id.into() }),
            _ => Err(format!("composio: POST /tool_router/session/{{id}}/link: response lacks redirect_url or connected_account_id: {}", excerpt(&link.to_string()))),
        }
    }
    fn disconnect(&self, id: &str) -> Result<()> {
        if id.is_empty() || !id.chars().all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '-') {
            return Err(format!("composio: invalid connection id {id:?}"));
        }
        self.request("DELETE", &format!("/connected_accounts/{id}"), &[], None).map(|_| ())
    }
    /// Enables only toolkits that have an `Active` connected account (via `list()`), not the whole
    /// catalogue. A key with nothing connected returns `None` rather than attaching an empty
    /// `services` server, and an unverified catalogue slug can never break thread launch. A failing
    /// `list()` is propagated (no fallback to the catalogue).
    fn mcp_server(&self, access: ToolAccess) -> Result<Option<McpServerSpec>> {
        let Some(key) = self.key()? else { return Ok(None) };
        let user = super::user_id(&self.root)?;
        let slugs = active_toolkits(&self.list()?);
        if slugs.is_empty() {
            return Ok(None);
        }
        let session = self.create_session(&session_body(&user, access, &slugs))?;
        let url = session["mcp"]["url"].as_str().ok_or_else(|| format!("composio: POST /tool_router/session: response has no mcp.url: {}", excerpt(&session.to_string())))?;
        // The raw API returns only the URL; the MCP endpoint takes the same x-api-key header.
        let headers = BTreeMap::from([("x-api-key".to_owned(), key)]);
        Ok(Some(McpServerSpec { name: super::SERVER_NAME.into(), transport: McpTransport::Http { url: url.into(), headers } }))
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
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn write_tool_detection() {
        for w in ["GMAIL_SEND_EMAIL", "gmail_create_email_draft", "mcp__services__GMAIL_DELETE_MESSAGE", "GOOGLECALENDAR_UPDATE_EVENT", "GMAIL_REPLY_TO_THREAD", "GMAIL_FORWARD_MESSAGE", "SLACK_POST_MESSAGE", "GMAIL_MOVE_TO_TRASH", "GMAIL_ADD_LABEL_TO_EMAIL", "GMAIL_REMOVE_LABEL", "GOOGLEDRIVE_UPLOAD_FILE", "GITHUB_PATCH_ISSUE", "NOTION_INSERT_ROW", "SLACK_SET_STATUS", "GMAIL_MARK_AS_READ", "GMAIL_MODIFY_THREAD", "GMAIL_ARCHIVE_THREAD", "COMPOSIO_MULTI_EXECUTE_TOOL"] {
            assert!(is_write_tool_name(w), "{w}");
        }
        for r in ["GMAIL_GET_PROFILE", "GMAIL_LIST_THREADS", "GMAIL_FETCH_EMAILS", "mcp__services__SLACK_SEARCH_MESSAGES", "GOOGLECALENDAR_FIND_EVENT", "NOTION_READ_PAGE", "GITHUB_GET_ADDRESS_BOOK", "COMPOSIO_SEARCH_TOOLS"] {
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
        assert_eq!(ro["tags"]["disable"], json!(["createHint", "updateHint", "destructiveHint"]));
        assert_eq!(ro["workbench"]["enable"], false);
        assert_eq!(ro["toolkits"]["enable"], json!(["gmail"]));
    }

    fn svc(toolkit: &str, status: ServiceStatus) -> ConnectedService {
        ConnectedService { id: format!("ca_{toolkit}"), provider: ID.into(), toolkit: toolkit.into(), label: toolkit.into(), account: None, status, connected_at: None, last_error: None }
    }

    #[test]
    fn active_toolkits_dedup_and_sort() {
        let v = vec![svc("slack", ServiceStatus::Active), svc("gmail", ServiceStatus::Active), svc("slack", ServiceStatus::Active)];
        assert_eq!(active_toolkits(&v), vec!["gmail".to_string(), "slack".to_string()]);
    }

    #[test]
    fn active_toolkits_exclude_non_active() {
        let v = vec![svc("gmail", ServiceStatus::Failed), svc("slack", ServiceStatus::Expired), svc("notion", ServiceStatus::Initiated), svc("linear", ServiceStatus::Active)];
        assert_eq!(active_toolkits(&v), vec!["linear".to_string()]);
        // Another account of the same toolkit being active still enables it.
        let v = vec![svc("gmail", ServiceStatus::Failed), svc("gmail", ServiceStatus::Active)];
        assert_eq!(active_toolkits(&v), vec!["gmail".to_string()]);
    }

    #[test]
    fn active_toolkits_empty() {
        assert!(active_toolkits(&[]).is_empty());
    }

    #[test]
    fn session_body_enables_exactly_given_slugs() {
        let slugs = vec!["gmail".to_string(), "slack".to_string()];
        for access in [ToolAccess::Full, ToolAccess::ReadOnly] {
            assert_eq!(session_body("u", access, &slugs)["toolkits"]["enable"], json!(["gmail", "slack"]));
        }
    }

    #[test]
    fn credential_roundtrip_and_unconfigured() {
        let root = std::env::temp_dir().join(format!("freddai-composio-{}", uuid::Uuid::new_v4()));
        let c = Composio::with_store(&root, Arc::new(crate::google::store::MemorySecretStore::default()), "http://127.0.0.1:1");
        assert!(!c.configured());
        assert!(c.mcp_server(ToolAccess::Full).unwrap().is_none());
        assert!(c.verify().unwrap_err().contains("no API key"));
        c.set_credential(Some(" k123 ")).unwrap();
        assert!(c.configured());
        assert_eq!(c.secrets().unwrap(), vec!["k123".to_string()]);
        // Unreachable server: the failure is loud and names the request.
        assert!(c.verify().unwrap_err().starts_with("composio: GET /toolkits"));
        c.set_credential(None).unwrap();
        assert!(!c.configured());
        assert!(c.connect("nope").unwrap_err().contains("unsupported toolkit"));
        assert!(c.disconnect("../x").is_err());
    }

    // ---- HTTP-level tests against a tiny scripted local server ----

    type Seen = Arc<std::sync::Mutex<Vec<(String, String, String, Option<String>)>>>;

    /// Serves `(status, body)` per `(method, path-without-query)` on 127.0.0.1:0; records
    /// (method, full path, body, x-api-key) of every request. Unscripted routes get 404.
    fn serve(routes: Vec<(&'static str, &'static str, u16, &'static str)>) -> (String, Seen) {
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
                        let len = head.lines().find_map(|l| l.strip_prefix("content-length:")).and_then(|v| v.trim().parse::<usize>().ok()).unwrap_or(0);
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
                let (method, path) = (first.next().unwrap_or("").to_owned(), first.next().unwrap_or("").to_owned());
                let key = head.lines().find_map(|l| l.to_ascii_lowercase().strip_prefix("x-api-key:").map(|v| v.trim().to_owned()));
                let body = String::from_utf8_lossy(&buf[head_end.min(buf.len())..]).to_string();
                let bare = path.split('?').next().unwrap_or("").to_owned();
                let (status, resp) = routes.iter().find(|r| r.0 == method && r.1 == bare).map(|r| (r.2, r.3)).unwrap_or((404, "{}"));
                log.lock().unwrap().push((method, path, body, key));
                let _ = write!(s, "HTTP/1.1 {status} X\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{resp}", resp.len());
            }
        });
        (base, seen)
    }

    fn connector(base: &str) -> (Composio, PathBuf) {
        let root = std::env::temp_dir().join(format!("freddai-composio-{}", uuid::Uuid::new_v4()));
        let c = Composio::with_store(&root, Arc::new(crate::google::store::MemorySecretStore::default()), base);
        c.set_credential(Some("key-abc")).unwrap();
        (c, root)
    }

    const ACCOUNTS: &str = r#"{"items":[{"id":"ca_1","toolkit":{"slug":"gmail"},"status":"ACTIVE"},{"id":"ca_2","toolkit":{"slug":"github"},"status":"ACTIVE"},{"id":"ca_3","toolkit":{"slug":"slack"},"status":"INITIATED"}],"next_cursor":null}"#;
    const SESSION: &str = r#"{"session_id":"s1","mcp":{"url":"http://127.0.0.1/mcp/s1","type":"http"}}"#;

    fn session_requests(seen: &Seen) -> Vec<Value> {
        seen.lock().unwrap().iter().filter(|r| r.0 == "POST" && r.1 == "/tool_router/session").map(|r| serde_json::from_str(&r.2).unwrap()).collect()
    }

    #[test]
    fn mcp_server_enables_only_active_toolkits() {
        let (base, seen) = serve(vec![("GET", "/connected_accounts", 200, ACCOUNTS), ("POST", "/tool_router/session", 200, SESSION)]);
        let (c, root) = connector(&base);
        let user = super::super::user_id(&root).unwrap();
        let spec = c.mcp_server(ToolAccess::Full).unwrap().expect("server attached");
        assert_eq!(spec.name, "services");
        let McpTransport::Http { url, headers } = spec.transport else { panic!("expected Http transport") };
        assert_eq!(url, "http://127.0.0.1/mcp/s1");
        assert_eq!(headers.get("x-api-key").map(String::as_str), Some("key-abc"));
        let reqs = session_requests(&seen);
        assert_eq!(reqs.len(), 1);
        assert_eq!(reqs[0]["toolkits"]["enable"], json!(["github", "gmail"]));
        assert_eq!(reqs[0]["user_id"], json!(user));
        for k in ["tags", "workbench", "manage_connections"] {
            assert!(reqs[0].get(k).is_none(), "Full must not set {k}");
        }
        // The list request carried the key and the user id.
        let list = seen.lock().unwrap().iter().find(|r| r.0 == "GET").cloned().unwrap();
        assert_eq!(list.3.as_deref(), Some("key-abc"));
        assert!(list.1.contains(&format!("user_ids={user}")), "{}", list.1);

        c.mcp_server(ToolAccess::ReadOnly).unwrap().unwrap();
        let ro = &session_requests(&seen)[1];
        assert_eq!(ro["toolkits"]["enable"], json!(["github", "gmail"]));
        assert_eq!(ro["tags"]["disable"], json!(["createHint", "updateHint", "destructiveHint"]));
        assert_eq!(ro["workbench"]["enable"], false);
        assert_eq!(ro["manage_connections"]["enable"], false);
    }

    #[test]
    fn mcp_server_without_active_accounts_attaches_nothing() {
        let only_initiated = r#"{"items":[{"id":"ca_3","toolkit":{"slug":"slack"},"status":"INITIATED"}],"next_cursor":null}"#;
        let (base, seen) = serve(vec![("GET", "/connected_accounts", 200, only_initiated), ("POST", "/tool_router/session", 200, SESSION)]);
        let (c, _root) = connector(&base);
        assert_eq!(c.mcp_server(ToolAccess::Full).unwrap(), None);
        assert!(session_requests(&seen).is_empty());
    }

    #[test]
    fn mcp_server_propagates_list_failure() {
        let (base, seen) = serve(vec![("GET", "/connected_accounts", 401, r#"{"error":"invalid api key"}"#), ("POST", "/tool_router/session", 200, SESSION)]);
        let (c, _root) = connector(&base);
        let err = c.mcp_server(ToolAccess::Full).unwrap_err();
        for needle in ["composio", "401", "invalid api key"] {
            assert!(err.contains(needle), "{needle} missing from: {err}");
        }
        assert!(session_requests(&seen).is_empty());
    }

    #[test]
    fn connect_uses_tool_router_link_flow() {
        let link = r#"{"redirect_url":"https://connect.example/x","connected_account_id":"ca_1"}"#;
        let (base, seen) = serve(vec![("POST", "/tool_router/session", 200, SESSION), ("POST", "/tool_router/session/s1/link", 200, link)]);
        let (c, root) = connector(&base);
        let out = c.connect("github").unwrap();
        assert_eq!((out.url.as_str(), out.connection_id.as_str()), ("https://connect.example/x", "ca_1"));
        let reqs = session_requests(&seen);
        assert_eq!(reqs.len(), 1);
        assert_eq!(reqs[0]["manage_connections"]["enable"], false);
        assert_eq!(reqs[0]["user_id"], json!(super::super::user_id(&root).unwrap()));
        let l = seen.lock().unwrap().iter().find(|r| r.1 == "/tool_router/session/s1/link").cloned().unwrap();
        assert_eq!(serde_json::from_str::<Value>(&l.2).unwrap(), json!({"toolkit": "github"}));
    }
}
