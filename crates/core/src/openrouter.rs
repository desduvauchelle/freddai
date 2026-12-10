//! OpenRouter: hosted models, run through Claude Code's Anthropic-compatible gateway.
//!
//! Docs (checked 2026-11-29):
//! - Claude Code integration: https://openrouter.ai/docs/guides/guides/claude-code-integration
//!   `ANTHROPIC_BASE_URL=https://openrouter.ai/api` (no `/v1`: Claude Code appends `/v1/messages`),
//!   `ANTHROPIC_AUTH_TOKEN=<key>`, `ANTHROPIC_API_KEY=""` (must be explicitly empty). The model is an
//!   OpenRouter slug (`vendor/model`); Freddai passes it with Claude Code's `--model`.
//! - Key check: `GET https://openrouter.ai/api/v1/key`, `Authorization: Bearer <key>`
//!   (https://openrouter.ai/docs/api/reference/limits).
//! - Catalog: `GET https://openrouter.ai/api/v1/models`, rows carry `id`, `name`, `supported_parameters`
//!   (contains `"tools"` for function calling) (https://openrouter.ai/docs/guides/overview/models).
//!
//! The key lives in the platform secret store and is never returned to the UI or logged.
use crate::google::store::SecretStore;
use crate::runtime::Runtime;
use serde_json::{json, Value};
use std::{path::Path, sync::Arc, time::Duration};

type Result<T> = std::result::Result<T, String>;

pub const PROVIDER: &str = "openrouter";
/// What Claude Code gets as `ANTHROPIC_BASE_URL`.
pub const ANTHROPIC_BASE: &str = "https://openrouter.ai/api";
const API_BASE: &str = "https://openrouter.ai/api/v1";
const KEY_NAME: &str = "openrouter.api_key";
#[cfg(all(not(test), target_os = "macos"))]
const KEYCHAIN_SERVICE: &str = "com.freddai.connectors";
pub const MISSING_KEY: &str = "Add an OpenRouter API key in Settings.";
/// Built-in chat model for free-text steps (Feed summary) when neither the step nor `settings.openrouterModel` names
/// one. Chosen 2026-12-07 from the public list `GET https://openrouter.ai/api/v1/models`: the newest Anthropic Claude
/// Haiku id in it (created 1791397883, text output, $0.10/M prompt, $0.50/M completion); `anthropic/claude-haiku-4.5`
/// is the older one. Never a decisions-only (Jev) model.
pub const DEFAULT_CHAT_MODEL: &str = "anthropic/claude-haiku-5.5";
pub const MISSING_MODEL: &str = "Choose an OpenRouter model in Settings.";

const HOST_COMMANDS: [&str; 4] = [
    "openrouter_status",
    "openrouter_set_key",
    "openrouter_check_model",
    "openrouter_decision_models",
];
pub fn is_host_command(method: &str) -> bool {
    HOST_COMMANDS.contains(&method)
}

#[cfg(test)]
fn default_store(root: &Path) -> Arc<dyn SecretStore> {
    // One persistent memory store per test root, so the runtime and the RPCs see the same key.
    use std::{collections::HashMap, path::PathBuf, sync::Mutex};
    static STORES: std::sync::OnceLock<
        Mutex<HashMap<PathBuf, Arc<crate::google::store::MemorySecretStore>>>,
    > = std::sync::OnceLock::new();
    let mut m = STORES.get_or_init(Default::default).lock().unwrap();
    m.entry(root.to_path_buf()).or_default().clone()
}
#[cfg(all(not(test), target_os = "macos"))]
fn default_store(_root: &Path) -> Arc<dyn SecretStore> {
    Arc::new(crate::google::store::KeychainSecretStore::with_service(
        KEYCHAIN_SERVICE,
    ))
}
#[cfg(all(not(test), not(target_os = "macos")))]
fn default_store(root: &Path) -> Arc<dyn SecretStore> {
    Arc::new(crate::google::store::FileSecretStore::at(
        root.join("connectors").join("secrets.json"),
    ))
}

/// Tests point `OpenRouter::new(root)` (as used by Scout's own steps) at a local server.
#[cfg(test)]
static TEST_BASES: std::sync::OnceLock<
    std::sync::Mutex<std::collections::HashMap<std::path::PathBuf, String>>,
> = std::sync::OnceLock::new();
#[cfg(test)]
pub(crate) fn set_test_base(root: &Path, base: &str) {
    TEST_BASES
        .get_or_init(Default::default)
        .lock()
        .unwrap()
        .insert(root.to_path_buf(), base.to_owned());
}
#[cfg(test)]
fn test_base(root: &Path) -> Option<String> {
    TEST_BASES.get()?.lock().unwrap().get(root).cloned()
}

fn excerpt(body: &str) -> String {
    let t: String = body.chars().take(300).collect();
    if body.chars().count() > 300 {
        format!("{t}...")
    } else {
        t
    }
}

fn event(name: &str, detail: Value) {
    let mut line = json!({"event": name});
    if let (Some(o), Some(d)) = (line.as_object_mut(), detail.as_object()) {
        for (k, v) in d {
            o.insert(k.clone(), v.clone());
        }
    }
    crate::scout_log::event(&line);
}

/// Model-id prefix of decisions-only models (Jev). They answer `/alpha/decisions` and are rejected by `chat/completions`.
pub const DECISIONS_ONLY_PREFIX: &str = "typesafe/jev";

/// Named error for a decisions-only model about to be sent to `chat/completions`; says which caller and which setting.
pub fn decisions_model_on_chat_error(caller: &str, model: &str) -> String {
    format!(
        "{caller}: model {model} is a decisions-only model (classifier) and cannot be used for chat/completions. \
         Set a chat model in Settings > Scout (settings.openrouterModel); settings.classifierModel is only for sorting mail into buckets."
    )
}

/// Jev takes at most this many options per question.
pub const MAX_DECISION_OPTIONS: usize = 255;

/// One answered multiple-choice decision. `refused`: the model declined to answer (never a verdict).
#[derive(Debug, Clone, PartialEq)]
pub struct Decision {
    pub choice: Option<String>,
    /// `(option key, probability)`, most probable first.
    pub probabilities: Vec<(String, f64)>,
    pub confidence: f64,
    pub refused: bool,
    /// `usage.cost` of the call in USD (0 when absent).
    pub cost_usd: f64,
}

pub struct OpenRouter {
    store: Arc<dyn SecretStore>,
    base: String,
}

impl OpenRouter {
    pub fn new(root: &Path) -> Self {
        #[cfg(test)]
        if let Some(base) = test_base(root) {
            return Self::with_store(default_store(root), &base);
        }
        Self::with_store(default_store(root), API_BASE)
    }
    pub fn with_store(store: Arc<dyn SecretStore>, base: &str) -> Self {
        OpenRouter {
            store,
            base: base.trim_end_matches('/').into(),
        }
    }

    pub fn key(&self) -> Result<Option<String>> {
        self.store
            .get(KEY_NAME)
            .map(|k| k.filter(|k| !k.trim().is_empty()))
            .map_err(|e| {
                format!(
                    "openrouter: cannot read API key from {} store: {e}",
                    self.store.kind()
                )
            })
    }

    pub fn set_key(&self, key: Option<&str>) -> Result<()> {
        match key.map(str::trim).filter(|k| !k.is_empty()) {
            Some(k) => self.store.set(KEY_NAME, k).map_err(|e| {
                format!(
                    "openrouter: cannot store API key in {} store: {e}",
                    self.store.kind()
                )
            }),
            None => self.store.delete(KEY_NAME).map_err(|e| {
                format!(
                    "openrouter: cannot delete API key from {} store: {e}",
                    self.store.kind()
                )
            }),
        }
    }

    /// GET `<base><path>`. `Err((status, text))`: status 0 is a transport failure. The key is
    /// scrubbed from every error text.
    fn get(&self, path: &str, key: Option<&str>) -> std::result::Result<Value, (u16, String)> {
        let url = format!("{}{path}", self.base);
        let key = key.map(str::to_owned);
        let ctx = format!("openrouter: GET {path}");
        let scrub_key = key.clone();
        let scrub = move |s: String| match &scrub_key {
            Some(k) if !k.is_empty() => s.replace(k.as_str(), "[redacted]"),
            _ => s,
        };
        let result = crate::google::off_runtime(move || {
            let client = reqwest::blocking::Client::builder()
                .connect_timeout(Duration::from_secs(15))
                .timeout(Duration::from_secs(30))
                .user_agent("freddai-openrouter/1")
                .build()
                .map_err(|e| (0, format!("{ctx}: cannot create HTTP client: {e}")))?;
            let mut req = client.get(&url);
            if let Some(k) = &key {
                req = req.bearer_auth(k);
            }
            let resp = req
                .send()
                .map_err(|e| (0, format!("{ctx}: request failed: {e}")))?;
            let status = resp.status();
            let text = resp.text().map_err(|e| {
                (
                    status.as_u16(),
                    format!("{ctx}: HTTP {status}: cannot read body: {e}"),
                )
            })?;
            if !status.is_success() {
                return Err((
                    status.as_u16(),
                    format!("{ctx} -> HTTP {}: {}", status.as_u16(), excerpt(&text)),
                ));
            }
            serde_json::from_str(&text).map_err(|e| {
                (
                    status.as_u16(),
                    format!(
                        "{ctx} -> HTTP {}: response is not JSON ({e}): {}",
                        status.as_u16(),
                        excerpt(&text)
                    ),
                )
            })
        });
        result.map_err(|(s, e)| (s, scrub(e)))
    }

    /// POST `url` with a JSON body. Same timeouts, scrubbing and error shape as `get`; when the error body is JSON with
    /// `error.message`, the message is kept in full (it is often actionable, e.g. an allowed-providers hint).
    fn post(
        &self,
        url: &str,
        key: Option<&str>,
        body: &Value,
    ) -> std::result::Result<Value, (u16, String)> {
        let url = url.to_owned();
        let key = key.map(str::to_owned);
        let body = body.clone();
        let shown = url
            .find("://")
            .and_then(|i| url[i + 3..].find('/').map(|j| url[i + 3 + j..].to_owned()))
            .unwrap_or_else(|| url.clone());
        let ctx = format!("openrouter: POST {shown}");
        let scrub_key = key.clone();
        let scrub = move |s: String| match &scrub_key {
            Some(k) if !k.is_empty() => s.replace(k.as_str(), "[redacted]"),
            _ => s,
        };
        let result = crate::google::off_runtime(move || {
            let client = reqwest::blocking::Client::builder()
                .connect_timeout(Duration::from_secs(15))
                .timeout(Duration::from_secs(30))
                .user_agent("freddai-openrouter/1")
                .build()
                .map_err(|e| (0, format!("{ctx}: cannot create HTTP client: {e}")))?;
            let mut req = client.post(&url).json(&body);
            if let Some(k) = &key {
                req = req.bearer_auth(k);
            }
            let resp = req
                .send()
                .map_err(|e| (0, format!("{ctx}: request failed: {e}")))?;
            let status = resp.status();
            let text = resp.text().map_err(|e| {
                (
                    status.as_u16(),
                    format!("{ctx}: HTTP {status}: cannot read body: {e}"),
                )
            })?;
            if !status.is_success() {
                let detail = serde_json::from_str::<Value>(&text)
                    .ok()
                    .and_then(|v| v["error"]["message"].as_str().map(str::to_owned))
                    .filter(|m| !m.trim().is_empty())
                    .unwrap_or_else(|| excerpt(&text));
                return Err((
                    status.as_u16(),
                    format!("{ctx} -> HTTP {}: {detail}", status.as_u16()),
                ));
            }
            serde_json::from_str(&text).map_err(|e| {
                (
                    status.as_u16(),
                    format!(
                        "{ctx} -> HTTP {}: response is not JSON ({e}): {}",
                        status.as_u16(),
                        excerpt(&text)
                    ),
                )
            })
        });
        result.map_err(|(s, e)| (s, scrub(e)))
    }

    /// The Decisions endpoint lives under `/api/alpha`, not `/api/v1`: swap a trailing `/v1` of the base.
    fn decisions_url(&self) -> String {
        let root = self.base.strip_suffix("/v1").unwrap_or(&self.base);
        format!("{root}/alpha/decisions")
    }

    /// Ask a decision model (Jev) one multiple-choice question about `state`. `criteria` is `(option key, description)`;
    /// keys must be 1-64 chars of ASCII letters, digits, `_`, `-`. No key stored: `MISSING_KEY`, no request. Never falls
    /// back to another model.
    pub fn decide_choice(
        &self,
        model: &str,
        state: &str,
        instructions: &str,
        criteria: &[(String, String)],
    ) -> Result<Decision> {
        let Some(key) = self.key()? else {
            return Err(MISSING_KEY.into());
        };
        if criteria.is_empty() {
            return Err("openrouter decisions: no options to choose from".into());
        }
        if criteria.len() > MAX_DECISION_OPTIONS {
            return Err(format!(
                "Jev accepts at most {MAX_DECISION_OPTIONS} options; got {}",
                criteria.len()
            ));
        }
        let mut crit = serde_json::Map::new();
        for (k, d) in criteria {
            crit.insert(k.clone(), json!(d));
        }
        let body = json!({"model": model, "state": state, "questions": {"bucket": {"type": "choice", "instructions": instructions, "criteria": crit}}});
        let resp = self
            .post(&self.decisions_url(), Some(&key), &body)
            .map_err(|(_, e)| e)?;
        let cost_usd = resp["usage"]["cost"].as_f64().unwrap_or(0.0);
        let ans = &resp["answers"]["bucket"];
        if !ans.is_object() {
            return Err(format!(
                "openrouter: decisions response for {model} has no answers.bucket: {}",
                excerpt(&resp.to_string())
            ));
        }
        if ans["type"] == "refusal" {
            return Ok(Decision {
                choice: None,
                probabilities: vec![],
                confidence: 0.0,
                refused: true,
                cost_usd,
            });
        }
        let choice = ans["choice"].as_str().ok_or_else(|| {
            format!(
                "openrouter: decisions answer for {model} has no choice: {}",
                excerpt(&ans.to_string())
            )
        })?;
        if !criteria.iter().any(|(k, _)| k == choice) {
            return Err(format!("openrouter: decisions answer for {model} chose {choice:?}, which was not one of the options sent"));
        }
        let mut probabilities: Vec<(String, f64)> = ans["probabilities"]
            .as_object()
            .map(|o| {
                o.iter()
                    .filter_map(|(k, v)| Some((k.clone(), v.as_f64()?)))
                    .collect()
            })
            .unwrap_or_default();
        probabilities.sort_by(|a, b| b.1.partial_cmp(&a.1).unwrap_or(std::cmp::Ordering::Equal));
        let confidence = ans["confidence"]
            .as_f64()
            .or_else(|| probabilities.iter().find(|(k, _)| k == choice).map(|p| p.1))
            .unwrap_or(0.0);
        Ok(Decision {
            choice: Some(choice.to_owned()),
            probabilities,
            confidence,
            refused: false,
            cost_usd,
        })
    }

    /// One single-shot chat completion (system + user) returning the assistant text. No key: `MISSING_KEY`, no request.
    /// Never falls back to another model; every failure is an Err naming what failed.
    /// `caller` names the feature (e.g. `feed summary`) in the guard error. A decisions-only model id
    /// ([`DECISIONS_ONLY_PREFIX`]) is refused before any request.
    pub fn complete_text(
        &self,
        caller: &str,
        model: &str,
        system: &str,
        user: &str,
        max_tokens: u32,
    ) -> Result<String> {
        if model.trim().starts_with(DECISIONS_ONLY_PREFIX) {
            let e = decisions_model_on_chat_error(caller, model.trim());
            event(
                "openrouter.decisions_model_on_chat",
                json!({"caller": caller, "model": model.trim()}),
            );
            return Err(e);
        }
        let Some(key) = self.key()? else {
            return Err(MISSING_KEY.into());
        };
        if model.trim().is_empty() {
            return Err(MISSING_MODEL.into());
        }
        let body = json!({
            "model": model,
            "messages": [{"role": "system", "content": system}, {"role": "user", "content": user}],
            "temperature": 0.2,
            "max_tokens": max_tokens,
            "response_format": {"type": "json_object"}
        });
        let resp = self
            .post(
                &format!("{}/chat/completions", self.base),
                Some(&key),
                &body,
            )
            .map_err(|(_, e)| e)?;
        resp["choices"][0]["message"]["content"]
            .as_str()
            .map(str::to_owned)
            .filter(|t| !t.trim().is_empty())
            .ok_or_else(|| {
                format!(
                    "openrouter: {model} returned no message content: {}",
                    excerpt(&resp.to_string())
                )
            })
    }

    /// `{"configured", "verified", "error"}`; a failing check rides in `error`, never fails the call.
    pub fn status(&self) -> Value {
        let key = match self.key() {
            Ok(k) => k,
            Err(e) => {
                event("openrouter.status_failed", json!({"error": e}));
                return json!({"configured": false, "verified": null, "error": e});
            }
        };
        let Some(key) = key else {
            return json!({"configured": false, "verified": null, "error": null});
        };
        match self.get("/key", Some(&key)) {
            Ok(_) => json!({"configured": true, "verified": true, "error": null}),
            Err((status, e)) => {
                let name = if matches!(status, 401 | 403) {
                    "openrouter.key_rejected"
                } else {
                    "openrouter.status_failed"
                };
                event(name, json!({"status": status, "error": e}));
                json!({"configured": true, "verified": false, "error": e})
            }
        }
    }

    fn rows(&self) -> Result<Vec<Value>> {
        self.rows_at("/models")
    }

    fn rows_at(&self, path: &str) -> Result<Vec<Value>> {
        let key = self.key()?;
        let catalog = self.get(path, key.as_deref()).map_err(|(status, e)| {
            event(
                "openrouter.catalog_failed",
                json!({"status": status, "error": e}),
            );
            e
        })?;
        catalog["data"]
            .as_array()
            .cloned()
            .ok_or_else(|| format!("openrouter: GET {path}: response has no data array"))
    }

    /// Account model picker rows, same shape as the Ollama catalog.
    pub fn catalog(&self) -> Result<Value> {
        Ok(Value::Array(
            self.rows()?
                .iter()
                .filter_map(|r| {
                    let id = r["id"].as_str()?;
                    let name = r["name"]
                        .as_str()
                        .filter(|n| !n.trim().is_empty())
                        .unwrap_or(id);
                    Some(json!({"model": id, "displayName": name, "supportedReasoningEfforts": []}))
                })
                .collect(),
        ))
    }

    /// Decision models (`/models?output_modalities=decisions`) as `[{"id", "name"}]`, sorted by display name.
    /// Any failure (no key, HTTP status, missing data array) is an Err, never an empty list.
    pub fn decision_models(&self) -> Result<Value> {
        let rows = self
            .rows_at("/models?output_modalities=decisions")
            .map_err(|e| {
                event("openrouter.decision_catalog_failed", json!({"error": e}));
                e
            })?;
        let mut models: Vec<(String, String)> = rows
            .iter()
            .filter_map(|r| {
                let id = r["id"].as_str().filter(|i| !i.trim().is_empty())?;
                let name = r["name"]
                    .as_str()
                    .filter(|n| !n.trim().is_empty())
                    .unwrap_or(id);
                Some((id.to_string(), name.to_string()))
            })
            .collect();
        models.sort_by(|a, b| {
            a.1.to_lowercase()
                .cmp(&b.1.to_lowercase())
                .then_with(|| a.0.cmp(&b.0))
        });
        Ok(Value::Array(
            models
                .into_iter()
                .map(|(id, name)| json!({"id": id, "name": name}))
                .collect(),
        ))
    }

    /// `{"ok", "error"}`: is `model` one of the decision models (`/models?output_modalities=decisions`)?
    pub fn check_decision_model(&self, model: &str) -> Value {
        let model = model.trim();
        if model.is_empty() {
            return json!({"ok": false, "error": MISSING_MODEL});
        }
        match self.rows_at("/models?output_modalities=decisions") {
            Err(e) => {
                event("openrouter.decision_catalog_failed", json!({"error": e}));
                json!({"ok": false, "error": e})
            }
            Ok(rows) if rows.iter().any(|r| r["id"].as_str() == Some(model)) => {
                json!({"ok": true, "error": null})
            }
            Ok(_) => {
                event(
                    "openrouter.model_unknown",
                    json!({"model": model, "kind": "decisions"}),
                );
                json!({"ok": false, "error": format!("OpenRouter has no decision model named {model}.")})
            }
        }
    }

    /// `{"ok", "supportsTools", "error"}`.
    pub fn check_model(&self, model: &str) -> Value {
        let model = model.trim();
        if model.is_empty() {
            return json!({"ok": false, "supportsTools": false, "error": MISSING_MODEL});
        }
        let rows = match self.rows() {
            Ok(r) => r,
            Err(e) => return json!({"ok": false, "supportsTools": false, "error": e}),
        };
        match rows.iter().find(|r| r["id"].as_str() == Some(model)) {
            Some(r) => {
                let tools = r["supported_parameters"]
                    .as_array()
                    .is_some_and(|p| p.iter().any(|x| x == "tools"));
                json!({"ok": true, "supportsTools": tools, "error": null})
            }
            None => {
                event("openrouter.model_unknown", json!({"model": model}));
                json!({"ok": false, "supportsTools": false, "error": format!("OpenRouter has no model named {model}.")})
            }
        }
    }
}

/// The stored key, for launches and redaction.
pub fn stored_key(root: &Path) -> Result<Option<String>> {
    OpenRouter::new(root).key()
}

pub fn host_call(rt: &Runtime, method: &str, p: &Value) -> Result<Value> {
    call(rt, &OpenRouter::new(&rt.root_dir()), method, p)
}

fn call(rt: &Runtime, or: &OpenRouter, method: &str, p: &Value) -> Result<Value> {
    let root = rt.root_dir();
    match method {
        "openrouter_status" => {
            // A key seeded straight into the Keychain (not through `openrouter_set_key`) still gets its account.
            if or.key()?.is_some() {
                rt.ensure_openrouter_account()?;
            }
            Ok(or.status())
        }
        "openrouter_set_key" => {
            let key = p["key"].as_str().map(str::trim).filter(|k| !k.is_empty());
            or.set_key(key)?;
            crate::known_secrets::refresh_known_secrets(&root);
            // A saved key makes the OpenRouter account exist; clearing it keeps the account and threads.
            if key.is_some() {
                rt.ensure_openrouter_account()?;
            }
            Ok(or.status())
        }
        "openrouter_check_model" => {
            let model = p["model"].as_str().ok_or("Missing model")?;
            if p["kind"].as_str() == Some("decisions") {
                return Ok(or.check_decision_model(model));
            }
            Ok(or.check_model(model))
        }
        "openrouter_decision_models" => or.decision_models(),
        _ => Err(format!("Unknown OpenRouter command {method}")),
    }
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;
    use crate::google::store::MemorySecretStore;

    pub(crate) type Seen = Arc<std::sync::Mutex<Vec<(String, Option<String>)>>>;
    /// Method, request target (with query) and body of each request.
    pub(crate) type Reqs = Arc<std::sync::Mutex<Vec<(String, String, String)>>>;

    /// Serves `(status, body)` per path on 127.0.0.1:0 and records each request's Authorization header.
    fn serve(routes: Vec<(&'static str, u16, &'static str)>) -> (String, Seen) {
        let (base, seen, _) = serve_full(routes);
        (base, seen)
    }

    /// Like `serve`, also recording method, target and body (read by Content-Length). A route matches the full request
    /// target (query included), or just the path when the route has no query.
    pub(crate) fn serve_full(
        routes: Vec<(&'static str, u16, &'static str)>,
    ) -> (String, Seen, Reqs) {
        use std::io::{Read, Write};
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let base = format!("http://{}", listener.local_addr().unwrap());
        let seen: Seen = Arc::default();
        let reqs: Reqs = Arc::default();
        let (log, rlog) = (seen.clone(), reqs.clone());
        std::thread::spawn(move || {
            for stream in listener.incoming() {
                let Ok(mut s) = stream else { break };
                let mut buf = Vec::new();
                let mut chunk = [0u8; 4096];
                let head_end = loop {
                    let n = s.read(&mut chunk).unwrap_or(0);
                    buf.extend_from_slice(&chunk[..n]);
                    if let Some(i) = buf.windows(4).position(|w| w == b"\r\n\r\n") {
                        break i + 4;
                    }
                    if n == 0 {
                        break buf.len();
                    }
                };
                let head = String::from_utf8_lossy(&buf[..head_end.min(buf.len())]).to_string();
                let want: usize = head
                    .lines()
                    .find_map(|l| {
                        let (k, v) = l.split_once(':')?;
                        k.eq_ignore_ascii_case("content-length")
                            .then(|| v.trim().parse().ok())
                            .flatten()
                    })
                    .unwrap_or(0);
                while buf.len() < head_end + want {
                    let n = s.read(&mut chunk).unwrap_or(0);
                    if n == 0 {
                        break;
                    }
                    buf.extend_from_slice(&chunk[..n]);
                }
                let body = String::from_utf8_lossy(&buf[head_end.min(buf.len())..]).to_string();
                let mut first = head.lines().next().unwrap_or("").split_whitespace();
                let method = first.next().unwrap_or("").to_owned();
                let target = first.next().unwrap_or("").to_owned();
                let path = target.split('?').next().unwrap_or("").to_owned();
                let auth = head.lines().find_map(|l| {
                    let (k, v) = l.split_once(':')?;
                    k.eq_ignore_ascii_case("authorization")
                        .then(|| v.trim().to_owned())
                });
                let (status, resp) = routes
                    .iter()
                    .find(|r| r.0 == target)
                    .or_else(|| routes.iter().find(|r| !r.0.contains('?') && r.0 == path))
                    .map(|r| (r.1, r.2))
                    .unwrap_or((404, "{}"));
                log.lock().unwrap().push((path, auth));
                rlog.lock().unwrap().push((method, target, body));
                let _ = write!(s, "HTTP/1.1 {status} X\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{resp}", resp.len());
            }
        });
        (base, seen, reqs)
    }

    const KEY: &str = "sk-or-v1-secret-test-key";
    const MODELS: &str = r#"{"data":[{"id":"vendor/tooled","name":"Tooled","supported_parameters":["tools","temperature"]},{"id":"vendor/plain","name":"","supported_parameters":["temperature"]}]}"#;

    fn client(base: &str) -> OpenRouter {
        OpenRouter::with_store(Arc::new(MemorySecretStore::new()), base)
    }

    #[test]
    fn unconfigured_status_does_not_call_out() {
        let (base, seen) = serve(vec![]);
        let s = client(&base).status();
        assert_eq!(
            s,
            json!({"configured": false, "verified": null, "error": null})
        );
        assert!(seen.lock().unwrap().is_empty());
    }

    #[test]
    fn valid_key_verifies_with_bearer_auth() {
        let (base, seen) = serve(vec![("/key", 200, r#"{"data":{"label":"x"}}"#)]);
        let c = client(&base);
        c.set_key(Some(&format!("  {KEY}  "))).unwrap();
        let s = c.status();
        assert_eq!(
            s,
            json!({"configured": true, "verified": true, "error": null})
        );
        assert_eq!(
            seen.lock().unwrap()[0],
            ("/key".into(), Some(format!("Bearer {KEY}")))
        );
        assert!(!s.to_string().contains(KEY));
    }

    #[test]
    fn rejected_key_reports_status_without_the_key() {
        // A hostile body echoing the key must not leak it either.
        let body: &'static str = Box::leak(
            format!(
                r#"{{"error":{{"message":"No auth credentials found for {KEY}","code":401}}}}"#
            )
            .into_boxed_str(),
        );
        let (base, _) = serve(vec![("/key", 401, body)]);
        let c = client(&base);
        c.set_key(Some(KEY)).unwrap();
        let s = c.status();
        assert_eq!(s["configured"], true);
        assert_eq!(s["verified"], false);
        let e = s["error"].as_str().unwrap();
        assert!(e.contains("HTTP 401"), "{e}");
        assert!(e.contains("openrouter"), "{e}");
        assert!(!s.to_string().contains(KEY), "{s}");
    }

    #[test]
    fn network_failure_is_reported_not_raised() {
        let c = client("http://127.0.0.1:1");
        c.set_key(Some(KEY)).unwrap();
        let s = c.status();
        assert_eq!(s["verified"], false);
        assert!(s["error"].as_str().unwrap().contains("request failed"));
        assert!(!s.to_string().contains(KEY));
    }

    #[test]
    fn clearing_the_key_unconfigures() {
        let c = client("http://127.0.0.1:1");
        c.set_key(Some(KEY)).unwrap();
        assert!(c.key().unwrap().is_some());
        c.set_key(None).unwrap();
        assert_eq!(c.key().unwrap(), None);
        c.set_key(Some("   ")).unwrap();
        assert_eq!(c.key().unwrap(), None);
        assert_eq!(c.status()["configured"], false);
    }

    #[test]
    fn model_check_finds_tools_support_and_unknown_slugs() {
        let (base, _) = serve(vec![("/models", 200, MODELS)]);
        let c = client(&base);
        c.set_key(Some(KEY)).unwrap();
        assert_eq!(
            c.check_model("vendor/tooled"),
            json!({"ok": true, "supportsTools": true, "error": null})
        );
        assert_eq!(
            c.check_model(" vendor/plain "),
            json!({"ok": true, "supportsTools": false, "error": null})
        );
        let unknown = c.check_model("vendor/nope");
        assert_eq!(
            unknown,
            json!({"ok": false, "supportsTools": false, "error": "OpenRouter has no model named vendor/nope."})
        );
        assert_eq!(c.check_model("")["error"], MISSING_MODEL);
        let catalog = c.catalog().unwrap();
        assert_eq!(
            catalog[0],
            json!({"model": "vendor/tooled", "displayName": "Tooled", "supportedReasoningEfforts": []})
        );
        assert_eq!(catalog[1]["displayName"], "vendor/plain");
    }

    #[test]
    fn catalog_failure_fails_the_model_check() {
        let (base, _) = serve(vec![("/models", 500, r#"{"error":"down"}"#)]);
        let c = client(&base);
        c.set_key(Some(KEY)).unwrap();
        let r = c.check_model("vendor/tooled");
        assert_eq!(r["ok"], false);
        assert!(r["error"].as_str().unwrap().contains("HTTP 500"), "{r}");
        assert!(!r.to_string().contains(KEY));
    }

    #[test]
    fn host_rpcs_store_key_create_one_account_and_keep_it_on_clear() {
        let root =
            std::env::temp_dir().join(format!("freddai-openrouter-{}", uuid::Uuid::new_v4()));
        let rt = Runtime::open(root.clone()).unwrap();
        let (base, _) = serve(vec![("/key", 200, r#"{"data":{}}"#)]);
        // Same per-root store the runtime's launch path reads.
        let or = OpenRouter::with_store(default_store(&root), &base);
        assert_eq!(
            call(&rt, &or, "openrouter_status", &json!({})).unwrap()["configured"],
            false
        );
        for _ in 0..2 {
            let s = call(&rt, &or, "openrouter_set_key", &json!({"key": KEY})).unwrap();
            assert_eq!(
                s,
                json!({"configured": true, "verified": true, "error": null})
            );
            assert!(!s.to_string().contains(KEY));
        }
        let accounts: Vec<_> = rt
            .snapshot()
            .accounts
            .into_iter()
            .filter(|a| a.provider == PROVIDER)
            .collect();
        assert_eq!(accounts.len(), 1);
        assert_eq!(accounts[0].name, "OpenRouter");
        assert_eq!(stored_key(&root).unwrap().as_deref(), Some(KEY));
        assert!(crate::known_secrets::known_secrets(&root)
            .iter()
            .any(|s| s == KEY));
        let cleared = call(&rt, &or, "openrouter_set_key", &json!({"key": null})).unwrap();
        assert_eq!(
            cleared,
            json!({"configured": false, "verified": null, "error": null})
        );
        assert_eq!(
            rt.snapshot()
                .accounts
                .iter()
                .filter(|a| a.provider == PROVIDER)
                .count(),
            1
        );
        assert!(!crate::known_secrets::known_secrets(&root)
            .iter()
            .any(|s| s == KEY));
        drop(rt);
        let _ = std::fs::remove_dir_all(&root);
    }

    const OPTS: fn() -> Vec<(String, String)> = || {
        vec![
            ("b0".into(), "Finance mail".into()),
            ("none".into(), "Fits none of the other buckets.".into()),
        ]
    };
    const OK_ANSWER: &str = r#"{"id":"x","answers":{"bucket":{"type":"choice","choice":"b0","probabilities":{"none":0.0142,"b0":0.9821},"confidence":0.9821}},"usage":{"input_tokens":12,"output_tokens":0,"cost":0.000005}}"#;

    #[test]
    fn decide_choice_posts_to_the_alpha_path_and_sorts_probabilities() {
        let (base, _, reqs) = serve_full(vec![("/alpha/decisions", 200, OK_ANSWER)]);
        let c = client(&format!("{base}/v1"));
        c.set_key(Some(KEY)).unwrap();
        let d = c
            .decide_choice(
                "typesafe/jev-1.14",
                "From: a\nSubject: b",
                "Which?",
                &OPTS(),
            )
            .unwrap();
        assert_eq!(d.choice.as_deref(), Some("b0"));
        assert_eq!(
            d.probabilities,
            vec![("b0".to_string(), 0.9821), ("none".to_string(), 0.0142)]
        );
        assert_eq!(d.confidence, 0.9821);
        assert!(!d.refused);
        assert!((d.cost_usd - 0.000005).abs() < 1e-12);
        let r = reqs.lock().unwrap();
        assert_eq!(
            (r[0].0.as_str(), r[0].1.as_str()),
            ("POST", "/alpha/decisions")
        );
        let body: Value = serde_json::from_str(&r[0].2).unwrap();
        assert_eq!(
            body,
            json!({"model": "typesafe/jev-1.14", "state": "From: a\nSubject: b", "questions": {"bucket": {"type": "choice", "instructions": "Which?", "criteria": {"b0": "Finance mail", "none": "Fits none of the other buckets."}}}})
        );
    }

    #[test]
    fn complete_text_rejects_a_jev_model_with_a_named_error_and_no_request() {
        let (base, _, reqs) = serve_full(vec![("/chat/completions", 200, "{}")]);
        let c = client(&base);
        c.set_key(Some(KEY)).unwrap();
        let e = c
            .complete_text("feed summary", " typesafe/jev-1.14 ", "s", "u", 10)
            .unwrap_err();
        assert!(
            e.starts_with("feed summary: model typesafe/jev-1.14 is a decisions-only model"),
            "{e}"
        );
        assert!(
            e.contains("settings.openrouterModel") && e.contains("settings.classifierModel"),
            "{e}"
        );
        assert!(reqs.lock().unwrap().is_empty(), "no request may be sent");
    }

    #[test]
    fn complete_text_posts_a_chat_model_to_chat_completions() {
        let (base, _, reqs) = serve_full(vec![(
            "/chat/completions",
            200,
            r#"{"choices":[{"message":{"content":"{\"summary\":\"x\"}"}}]}"#,
        )]);
        let c = client(&base);
        c.set_key(Some(KEY)).unwrap();
        assert_eq!(
            c.complete_text("feed summary", "vendor/chat", "s", "u", 10)
                .unwrap(),
            r#"{"summary":"x"}"#
        );
        let r = reqs.lock().unwrap();
        assert_eq!(
            (r[0].0.as_str(), r[0].1.as_str()),
            ("POST", "/chat/completions")
        );
        assert_eq!(
            serde_json::from_str::<Value>(&r[0].2).unwrap()["model"],
            "vendor/chat"
        );
    }

    #[test]
    fn decide_choice_sends_the_bearer_key() {
        let (base, seen, _) = serve_full(vec![("/alpha/decisions", 200, OK_ANSWER)]);
        let c = client(&base);
        c.set_key(Some(KEY)).unwrap();
        c.decide_choice("m", "s", "q", &OPTS()).unwrap();
        assert_eq!(
            seen.lock().unwrap()[0],
            ("/alpha/decisions".into(), Some(format!("Bearer {KEY}")))
        );
    }

    #[test]
    fn decide_choice_refusal_is_not_a_verdict() {
        let (base, _, _) = serve_full(vec![(
            "/alpha/decisions",
            200,
            r#"{"answers":{"bucket":{"type":"refusal"}}}"#,
        )]);
        let c = client(&base);
        c.set_key(Some(KEY)).unwrap();
        let d = c.decide_choice("m", "s", "q", &OPTS()).unwrap();
        assert!(d.refused);
        assert_eq!(d.choice, None);
    }

    #[test]
    fn decide_choice_keeps_the_full_error_message_and_never_the_key() {
        let long = "No allowed providers are available for the selected model. Providers serving typesafe/jev-1.14-20261014: typesafe, but your account's allowed-providers setting permits only: aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa. To change your allowed providers, visit: https://openrouter.ai/settings/privacy.";
        let body: &'static str = Box::leak(
            format!(r#"{{"error":{{"message":"{long} key {KEY}","code":404}}}}"#).into_boxed_str(),
        );
        let (base, _, _) = serve_full(vec![("/alpha/decisions", 404, body)]);
        let c = client(&base);
        c.set_key(Some(KEY)).unwrap();
        let e = c.decide_choice("m", "s", "q", &OPTS()).unwrap_err();
        assert!(e.contains(long), "{e}");
        assert!(e.contains("HTTP 404"), "{e}");
        assert!(!e.contains(KEY), "{e}");
    }

    #[test]
    fn decide_choice_rejects_bad_input_without_a_request() {
        let (base, _, reqs) = serve_full(vec![]);
        let c = client(&base);
        // No key.
        assert_eq!(
            c.decide_choice("m", "s", "q", &OPTS()).unwrap_err(),
            MISSING_KEY
        );
        c.set_key(Some(KEY)).unwrap();
        let many: Vec<(String, String)> = (0..256).map(|i| (format!("b{i}"), "d".into())).collect();
        let e = c.decide_choice("m", "s", "q", &many).unwrap_err();
        assert_eq!(e, "Jev accepts at most 255 options; got 256");
        assert!(c.decide_choice("m", "s", "q", &[]).is_err());
        assert!(reqs.lock().unwrap().is_empty());
    }

    #[test]
    fn decide_choice_fails_on_malformed_answers() {
        for body in [
            r#"{"answers":{}}"#,
            r#"{"answers":{"bucket":{"type":"choice","choice":"zzz","probabilities":{}}}}"#,
        ] {
            let (base, _, _) = serve_full(vec![("/alpha/decisions", 200, body)]);
            let c = client(&base);
            c.set_key(Some(KEY)).unwrap();
            assert!(c.decide_choice("m", "s", "q", &OPTS()).is_err(), "{body}");
        }
    }

    #[test]
    fn decision_model_check_uses_the_decisions_catalog() {
        let (base, _, reqs) = serve_full(vec![
            (
                "/models?output_modalities=decisions",
                200,
                r#"{"data":[{"id":"typesafe/jev-1.14"}]}"#,
            ),
            ("/models", 200, MODELS),
        ]);
        let c = client(&base);
        c.set_key(Some(KEY)).unwrap();
        assert_eq!(
            c.check_decision_model("typesafe/jev-1.14"),
            json!({"ok": true, "error": null})
        );
        let nope = c.check_decision_model("vendor/tooled");
        assert_eq!(nope["ok"], false);
        assert!(nope["error"].as_str().unwrap().contains("vendor/tooled"));
        assert!(reqs
            .lock()
            .unwrap()
            .iter()
            .all(|r| r.1 == "/models?output_modalities=decisions"));
    }

    #[test]
    fn decision_models_lists_id_and_name_sorted_by_name() {
        let (base, _, reqs) = serve_full(vec![(
            "/models?output_modalities=decisions",
            200,
            r#"{"data":[{"id":"z/last","name":"Zed"},{"id":"typesafe/jev-1.14","name":"Jev 1.14"},{"id":"a/noname"},{"name":"no id"},{"id":"b/first","name":"alpha"}]}"#,
        )]);
        let c = client(&base);
        c.set_key(Some(KEY)).unwrap();
        assert_eq!(
            c.decision_models().unwrap(),
            json!([{"id": "a/noname", "name": "a/noname"}, {"id": "b/first", "name": "alpha"}, {"id": "typesafe/jev-1.14", "name": "Jev 1.14"}, {"id": "z/last", "name": "Zed"}])
        );
        assert_eq!(
            reqs.lock().unwrap()[0].1,
            "/models?output_modalities=decisions"
        );
    }

    #[test]
    fn decision_models_errors_are_loud_not_an_empty_list() {
        let (base, _, _) = serve_full(vec![(
            "/models?output_modalities=decisions",
            500,
            r#"{"error":{"message":"boom"}}"#,
        )]);
        let c = client(&base);
        c.set_key(Some(KEY)).unwrap();
        let e = c.decision_models().unwrap_err();
        assert!(e.contains("500"), "{e}");
        let (base, _, _) = serve_full(vec![(
            "/models?output_modalities=decisions",
            200,
            r#"{"nope":1}"#,
        )]);
        let c = client(&base);
        c.set_key(Some(KEY)).unwrap();
        assert!(c.decision_models().unwrap_err().contains("no data array"));
    }

    #[test]
    fn check_model_rpc_routes_on_kind() {
        let root =
            std::env::temp_dir().join(format!("freddai-openrouter-{}", uuid::Uuid::new_v4()));
        let rt = Runtime::open(root.clone()).unwrap();
        let (base, _, reqs) = serve_full(vec![
            (
                "/models?output_modalities=decisions",
                200,
                r#"{"data":[{"id":"typesafe/jev-1.14"}]}"#,
            ),
            ("/models", 200, MODELS),
        ]);
        let or = OpenRouter::with_store(default_store(&root), &base);
        or.set_key(Some(KEY)).unwrap();
        let r = call(
            &rt,
            &or,
            "openrouter_check_model",
            &json!({"model": "typesafe/jev-1.14", "kind": "decisions"}),
        )
        .unwrap();
        assert_eq!(r, json!({"ok": true, "error": null}));
        let r = call(
            &rt,
            &or,
            "openrouter_check_model",
            &json!({"model": "vendor/tooled"}),
        )
        .unwrap();
        assert_eq!(r, json!({"ok": true, "supportsTools": true, "error": null}));
        assert_eq!(reqs.lock().unwrap().len(), 2);
        drop(rt);
        let _ = std::fs::remove_dir_all(&root);
    }

    /// Real call (not part of the normal run): `cargo test -p freddai-core -- --ignored real_default_model_summary --nocapture`.
    /// Reads the key from the app's keychain item, summarises a made-up email with the built-in default model. Prints no key.
    #[test]
    #[ignore]
    #[cfg(target_os = "macos")]
    fn real_default_model_summary() {
        let store: Arc<dyn SecretStore> = Arc::new(
            crate::google::store::KeychainSecretStore::with_service("com.freddai.connectors"),
        );
        let or = OpenRouter::with_store(store, API_BASE);
        let have_key = or.key().expect("keychain read").is_some();
        println!("key present in keychain: {have_key}");
        assert!(
            have_key,
            "no OpenRouter key in the keychain item com.freddai.connectors"
        );
        let user = crate::scout_feed::user_prompt(Some("amounts and dates"), "Acme Billing <billing@acme.example>", "Invoice 1042 due Friday", "2026-12-07", "Hi, invoice 1042 for $120.00 is due this Friday, 11 December. Pay online at the usual link. Thanks, Acme Billing.");
        let out = or.complete_text(
            "feed summary",
            DEFAULT_CHAT_MODEL,
            crate::scout_feed::SYSTEM_PROMPT,
            &user,
            700,
        );
        println!("model: {DEFAULT_CHAT_MODEL}\nresult: {out:?}");
        let text = out.expect("completion failed");
        assert!(crate::scout_feed::parse_reply(&text).is_ok());
    }
}
