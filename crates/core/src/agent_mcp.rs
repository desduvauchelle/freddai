//! A single server list translated to each harness's session-local transport.
use crate::connectors::{McpServerSpec, McpTransport, ToolAccess};
use serde_json::{json, Value};
use std::{
    path::{Path, PathBuf},
    process::Command,
};

/// A connector transport as a list entry. Stdio keeps the bundled-server shape; HTTP carries
/// `type`, `url` and ACP-style `[{name,value}]` headers (Claude/Codex convert them below).
fn spec_entry(spec: &McpServerSpec) -> Value {
    match &spec.transport {
        McpTransport::Stdio { command, args, env } => json!({
            "name": spec.name, "command": command, "args": args,
            "env": env.iter().map(|(k, v)| json!({"name": k, "value": v})).collect::<Vec<_>>(),
        }),
        McpTransport::Http { url, headers } => json!({
            "name": spec.name, "type": "http", "url": url,
            "headers": headers.iter().map(|(k, v)| json!({"name": k, "value": v})).collect::<Vec<_>>(),
        }),
    }
}
fn is_http(server: &Value) -> bool {
    server["type"] == "http"
}
fn env_map(server: &Value) -> serde_json::Map<String, Value> {
    server["env"]
        .as_array()
        .map(|a| a.as_slice())
        .unwrap_or(&[])
        .iter()
        .filter_map(|h| Some((h["name"].as_str()?.to_owned(), h["value"].clone())))
        .collect()
}
fn header_map(server: &Value) -> serde_json::Map<String, Value> {
    server["headers"]
        .as_array()
        .map(|a| a.as_slice())
        .unwrap_or(&[])
        .iter()
        .filter_map(|h| Some((h["name"].as_str()?.to_owned(), h["value"].clone())))
        .collect()
}

/// Why a launch that should carry the `services` server runs without it.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct ServicesOutage {
    pub provider: String,
    /// Plain words for the chat, e.g. "Composio had a server error (HTTP 500, request 9348...)".
    pub summary: String,
}

/// Per-thread outage state of this host process. `current`: the thread's latest launch ran without
/// `services`. `noticed`: the chat already carries the notice for this episode. `recent`: the last
/// provider failure, reused for a moment so the two or three lookups of one launch (and launches
/// queued right behind it) do not each wait for a provider that is down.
struct OutageState {
    current: std::collections::BTreeMap<String, ServicesOutage>,
    noticed: std::collections::BTreeSet<String>,
    recent: Option<(std::time::Instant, PathBuf, bool, String)>,
}
static OUTAGES: std::sync::Mutex<OutageState> = std::sync::Mutex::new(OutageState {
    current: std::collections::BTreeMap::new(),
    noticed: std::collections::BTreeSet::new(),
    recent: None,
});
const FAILURE_REUSE: std::time::Duration = std::time::Duration::from_secs(20);

fn outages() -> std::sync::MutexGuard<'static, OutageState> {
    OUTAGES.lock().unwrap_or_else(|e| e.into_inner())
}
/// The outage the thread's latest launch ran under, if any.
pub(crate) fn services_outage(thread: &str) -> Option<ServicesOutage> {
    outages().current.get(thread).cloned()
}
/// True once per outage episode of a thread: the caller then writes the chat notice.
pub(crate) fn outage_notice_due(thread: &str) -> bool {
    let mut state = outages();
    state.current.contains_key(thread) && state.noticed.insert(thread.to_owned())
}
pub(crate) fn outage_notice(outage: &ServicesOutage) -> String {
    format!("Connected services are unavailable right now: {}. This chat still works. Anything that needs mail, calendar or another connected service will fail until this is resolved. Freddai checks again on every new turn.", outage.summary)
}
/// Appended to the turn's prompt so the agent fails service work explicitly instead of guessing.
pub(crate) fn outage_prompt_note(outage: &ServicesOutage) -> String {
    format!("[Freddai host note, not written by the user: the connected-services tools (the `services` server: mail, calendar, files, chat apps) could not be attached to this turn: {}. Carry on with everything that does not need them. If part of this request needs one of those services, say plainly that it is unavailable right now and leave that part undone. Do not guess its result and do not report it as done.]", outage.summary)
}

fn provider_name(id: &str) -> &str {
    match id {
        "composio" => "Composio",
        "imap" => "IMAP mail",
        "google" => "Google",
        "apple_mail" => "Apple Mail",
        other => other,
    }
}
fn http_status(error: &str) -> Option<u16> {
    let rest = &error[error.find("HTTP ")? + 5..];
    rest.get(..3)?.parse().ok().filter(|s| (100..600).contains(s))
}
/// The provider's request id from a `request <id>` mention (hex and dashes only, so prose never matches).
fn request_id(error: &str) -> Option<&str> {
    error.match_indices("request ").find_map(|(at, word)| {
        let rest = &error[at + word.len()..];
        let end = rest
            .find(|c: char| !(c.is_ascii_hexdigit() || c == '-'))
            .unwrap_or(rest.len());
        (end >= 8).then(|| &rest[..end])
    })
}
/// `(kind, plain summary)` of a provider error text. The kind is for the log, the summary for people.
fn describe_outage(provider: &str, error: &str) -> (&'static str, String) {
    let status = http_status(error);
    let (kind, phrase) = match status {
        Some(401 | 403) => ("credential", "rejected Freddai's API key; check it in Settings, Connections"),
        Some(429) => ("rate_limited", "is limiting requests"),
        Some(s) if s >= 500 => ("server_error", "had a server error"),
        Some(_) => ("provider_error", "returned an error"),
        None if error.contains("(timeout)") => ("timeout", "did not answer in time"),
        None if error.contains("(connection failed)") => ("unreachable", "could not be reached"),
        None => ("error", "could not be loaded"),
    };
    let details: Vec<String> = [
        status.map(|s| format!("HTTP {s}")),
        request_id(error).map(|r| format!("request {r}")),
    ]
    .into_iter()
    .flatten()
    .collect();
    let name = provider_name(provider);
    if details.is_empty() {
        (kind, format!("{name} {phrase}"))
    } else {
        (kind, format!("{name} {phrase} ({})", details.join(", ")))
    }
}

/// Test seam: a scripted connector for a root, so outage handling runs through real launches.
#[cfg(test)]
pub(crate) mod test_connector {
    use super::*;
    static SCRIPTS: std::sync::Mutex<Vec<(PathBuf, std::sync::Arc<Scripted>)>> = std::sync::Mutex::new(Vec::new());
    pub(crate) fn set(root: &Path, answers: Vec<Result<Option<McpServerSpec>, String>>) -> std::sync::Arc<Scripted> {
        let c = std::sync::Arc::new(Scripted::new(answers));
        let mut scripts = SCRIPTS.lock().unwrap();
        scripts.retain(|(r, _)| r != root);
        scripts.push((root.to_path_buf(), c.clone()));
        c
    }
    pub(crate) fn get(root: &Path) -> Option<std::sync::Arc<Scripted>> {
        SCRIPTS.lock().unwrap().iter().find(|(r, _)| r == root).map(|(_, c)| c.clone())
    }
    /// Ends the short failure-reuse window, as time passing would.
    pub(crate) fn forget_recent_failure() {
        outages().recent = None;
    }
/// A connector whose `mcp_server` answers from a script, one entry per call.
    pub(crate) struct Scripted {
        answers: std::sync::Mutex<Vec<Result<Option<McpServerSpec>, String>>>,
        calls: std::sync::atomic::AtomicUsize,
        pub(crate) read_only: bool,
    }
    impl Scripted {
        pub(crate) fn new(answers: Vec<Result<Option<McpServerSpec>, String>>) -> Self {
            Scripted { answers: std::sync::Mutex::new(answers), calls: Default::default(), read_only: true }
        }
        pub(crate) fn calls(&self) -> usize {
            self.calls.load(std::sync::atomic::Ordering::SeqCst)
        }
    }
    impl crate::connectors::ServiceConnector for Scripted {
        fn id(&self) -> &'static str { "composio" }
        fn configured(&self) -> bool { true }
        fn set_credential(&self, _: Option<&str>) -> Result<(), String> { Ok(()) }
        fn verify(&self) -> Result<(), String> { Ok(()) }
        fn toolkits(&self) -> Vec<crate::connectors::ToolkitInfo> { Vec::new() }
        fn list(&self) -> Result<Vec<crate::connectors::ConnectedService>, String> { Ok(Vec::new()) }
        fn connect(&self, _: &str) -> Result<crate::connectors::ConnectLink, String> { Err("unused".into()) }
        fn disconnect(&self, _: &str) -> Result<(), String> { Ok(()) }
        fn mcp_server(&self, _: ToolAccess) -> Result<Option<McpServerSpec>, String> {
            self.calls.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
            self.answers.lock().unwrap().remove(0)
        }
        fn is_write_tool(&self, _: &str) -> bool { false }
        fn enforces_read_only(&self) -> bool { self.read_only }
        fn secrets(&self) -> Result<Vec<String>, String> { Ok(vec!["key-abc".into()]) }
    }
}

/// Connector servers for a launch. Connected services are optional: when the provider cannot be
/// reached or answers with an error, the launch goes on without the `services` server, the failure
/// is logged (`connectors.mcp_unavailable`, secrets removed) and recorded for the thread so the
/// chat and the agent are told (`services_outage`). The next launch asks the provider again and
/// logs `connectors.mcp_recovered`. Only a policy refusal still fails the launch.
fn connector_servers(root: &Path, thread: &str, restricted: bool) -> Result<Vec<Value>, String> {
    #[cfg(test)]
    if let Some(scripted) = test_connector::get(root) {
        return services_or_outage(scripted.as_ref(), root, thread, restricted);
    }
    let connector = crate::connectors::active(root).filter(|c| c.configured());
    let Some(connector) = connector else {
        let mut state = outages();
        state.current.remove(thread);
        state.noticed.remove(thread);
        return Ok(Vec::new());
    };
    services_or_outage(connector.as_ref(), root, thread, restricted)
}
fn services_or_outage(
    connector: &dyn crate::connectors::ServiceConnector,
    root: &Path,
    thread: &str,
    restricted: bool,
) -> Result<Vec<Value>, String> {
    let provider = connector.id();
    if restricted && !connector.enforces_read_only() {
        let error = "this provider cannot restrict tools to read-only server-side, so it is not attached to restricted runs";
        eprintln!(
            "{}",
            json!({"event": "connectors.mcp_unavailable", "provider": provider, "thread": thread, "kind": "policy", "error": error})
        );
        return Err(format!("Service connectors ({provider}) unavailable: {error}"));
    }
    let access = if restricted {
        ToolAccess::ReadOnly
    } else {
        ToolAccess::Full
    };
    let reused = outages().recent.as_ref().and_then(|(at, r, ro, error)| {
        (at.elapsed() < FAILURE_REUSE && r == root && *ro == restricted).then(|| error.clone())
    });
    let fresh = reused.is_none();
    // The provider is asked outside the lock: it can take seconds.
    let result = match reused {
        Some(error) => Err(error),
        None => connector.mcp_server(access),
    };
    match result {
        Ok(spec) => {
            let mut state = outages();
            state.recent = None;
            state.noticed.remove(thread);
            if state.current.remove(thread).is_some() {
                eprintln!(
                    "{}",
                    json!({"event": "connectors.mcp_recovered", "provider": provider, "thread": thread})
                );
            }
            Ok(spec.map(|s| spec_entry(&s)).into_iter().collect())
        }
        Err(mut error) => {
            for secret in connector.secrets().unwrap_or_default() {
                if !secret.is_empty() {
                    error = error.replace(&secret, "[redacted]");
                }
            }
            let (kind, summary) = describe_outage(provider, &error);
            if fresh {
                let logged: String = error.chars().take(400).collect();
                eprintln!(
                    "{}",
                    json!({"event": "connectors.mcp_unavailable", "provider": provider, "thread": thread, "kind": kind,
                        "http_status": http_status(&error), "request_id": request_id(&error), "error": logged,
                        "launch": "continues_without_services"})
                );
            }
            let mut state = outages();
            if fresh {
                state.recent = Some((std::time::Instant::now(), root.to_path_buf(), restricted, error));
            }
            state.current.insert(
                thread.to_owned(),
                ServicesOutage {
                    provider: provider.to_owned(),
                    summary,
                },
            );
            Ok(Vec::new())
        }
    }
}

/// Freddai-owned list of extra MCP servers, injected into every agent launch.
pub(crate) const FREDDAI_SERVERS_FILE: &str = "mcp_servers.json";
const RESERVED_SERVER_NAMES: [&str; 3] = [
    "freddai",
    "freddai_computer",
    crate::connectors::SERVER_NAME,
];

pub(crate) fn freddai_servers_path(root: &Path) -> PathBuf {
    root.join(FREDDAI_SERVERS_FILE)
}

/// The whole `mcp_servers.json` object (unknown keys included). Missing or empty file = empty object.
pub(crate) fn read_freddai_file(root: &Path) -> Result<serde_json::Map<String, Value>, String> {
    let text = match std::fs::read_to_string(freddai_servers_path(root)) {
        Ok(t) => t,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(Default::default()),
        Err(e) => return Err(format!("{FREDDAI_SERVERS_FILE}: cannot read ({e})")),
    };
    if text.trim().is_empty() {
        return Ok(Default::default());
    }
    let Value::Object(doc) = serde_json::from_str::<Value>(&text)
        .map_err(|e| format!("{FREDDAI_SERVERS_FILE}: invalid JSON ({e})"))?
    else {
        return Err(format!(
            "{FREDDAI_SERVERS_FILE}: expected a JSON object at the top level"
        ));
    };
    if doc.get("mcpServers").is_some_and(|v| !v.is_object()) {
        return Err(format!(
            "{FREDDAI_SERVERS_FILE}: mcpServers: must be an object"
        ));
    }
    Ok(doc)
}

/// Atomic write (private temp file + rename), mode 0600 because headers and env may hold secrets.
pub(crate) fn write_freddai_file(
    root: &Path,
    doc: &serde_json::Map<String, Value>,
) -> Result<(), String> {
    use std::io::Write;
    let path = freddai_servers_path(root);
    std::fs::create_dir_all(root).map_err(|e| format!("Cannot create {}: {e}", root.display()))?;
    let tmp = root.join(format!(
        ".{FREDDAI_SERVERS_FILE}.{}.tmp",
        std::process::id()
    ));
    let mut text = serde_json::to_string_pretty(doc).map_err(|e| e.to_string())?;
    text.push('\n');
    let result = (|| -> std::io::Result<()> {
        let mut opts = std::fs::OpenOptions::new();
        opts.write(true).create(true).truncate(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            opts.mode(0o600);
        }
        let mut f = opts.open(&tmp)?;
        f.write_all(text.as_bytes())?;
        f.sync_all()?;
        std::fs::rename(&tmp, &path)
    })();
    if let Err(e) = result {
        let _ = std::fs::remove_file(&tmp);
        return Err(format!("{}: write failed ({e})", path.display()));
    }
    Ok(())
}

/// Check one entry; errors name the field path, e.g. `mcpServers.livecase.command: required`.
pub(crate) fn validate_freddai_entry(name: &str, entry: &Value) -> Result<(), String> {
    let at = |field: &str| {
        format!(
            "mcpServers.{name}{}{field}",
            if field.is_empty() { "" } else { "." }
        )
    };
    if RESERVED_SERVER_NAMES
        .iter()
        .any(|r| r.eq_ignore_ascii_case(name))
    {
        return Err(format!("{}: reserved name", at("")));
    }
    if name.is_empty()
        || !name
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '-')
    {
        return Err(format!(
            "{}: name may only use letters, numbers, - and _",
            at("")
        ));
    }
    let o = entry
        .as_object()
        .ok_or_else(|| format!("{}: must be an object", at("")))?;
    let text = |k: &str| {
        o.get(k)
            .and_then(Value::as_str)
            .map(str::trim)
            .unwrap_or("")
    };
    match o.get("type") {
        None | Some(Value::Null) => {}
        Some(Value::String(t)) if t == "stdio" || t == "http" => {}
        Some(Value::String(t)) if t == "sse" => {
            return Err(format!(
                "{}: sse is not supported here, use http",
                at("type")
            ))
        }
        Some(_) => return Err(format!("{}: must be stdio or http", at("type"))),
    }
    let http = o.get("type").and_then(Value::as_str) == Some("http");
    if http {
        let url = text("url");
        if url.is_empty() {
            return Err(format!("{}: required", at("url")));
        }
        if !(url.starts_with("http://") || url.starts_with("https://")) {
            return Err(format!(
                "{}: must start with http:// or https://",
                at("url")
            ));
        }
    } else if text("command").is_empty() {
        return Err(format!("{}: required", at("command")));
    }
    if let Some(args) = o.get("args").filter(|v| !v.is_null()) {
        let list = args
            .as_array()
            .ok_or_else(|| format!("{}: must be a list", at("args")))?;
        if let Some(i) = list.iter().position(|x| !x.is_string()) {
            return Err(format!("{}[{i}]: must be text", at("args")));
        }
    }
    for key in ["env", "headers"] {
        if let Some(map) = o.get(key).filter(|v| !v.is_null()) {
            let map = map
                .as_object()
                .ok_or_else(|| format!("{}: must be an object", at(key)))?;
            if let Some(k) = map.iter().find(|(_, v)| !v.is_string()).map(|(k, _)| k) {
                return Err(format!("{}.{k}: must be text", at(key)));
            }
        }
    }
    if o.get("enabled").is_some_and(|v| !v.is_boolean()) {
        return Err(format!("{}: must be true or false", at("enabled")));
    }
    Ok(())
}

fn pairs(map: Option<&Value>) -> Vec<Value> {
    map.and_then(Value::as_object)
        .map(|m| {
            m.iter()
                .map(|(k, v)| json!({"name": k, "value": v}))
                .collect()
        })
        .unwrap_or_default()
}

/// Enabled Freddai-wide servers in the internal list shape (see [`spec_entry`]). Invalid files are
/// errors (and a structured event), never silently dropped.
pub(crate) fn freddai_servers(root: &Path) -> Result<Vec<Value>, String> {
    let fail = |error: String| {
        eprintln!(
            "{}",
            json!({"event": "mcp.freddai_servers_invalid", "file": freddai_servers_path(root), "error": error})
        );
        error
    };
    let doc = read_freddai_file(root).map_err(fail)?;
    let mut out = Vec::new();
    for (name, entry) in doc
        .get("mcpServers")
        .and_then(Value::as_object)
        .into_iter()
        .flatten()
    {
        validate_freddai_entry(name, entry)
            .map_err(|e| fail(format!("{FREDDAI_SERVERS_FILE}: {e}")))?;
        if entry["enabled"] == false {
            continue;
        }
        out.push(if entry["type"] == "http" {
            json!({"name": name, "type": "http", "url": entry["url"].as_str().unwrap_or_default().trim(),
                   "headers": pairs(entry.get("headers"))})
        } else {
            json!({"name": name, "command": entry["command"].as_str().unwrap_or_default().trim(),
                   "args": entry.get("args").filter(|a| a.is_array()).cloned().unwrap_or(json!([])),
                   "env": pairs(entry.get("env"))})
        });
    }
    Ok(out)
}

/// Attach the Freddai-wide list, except where read-only/guarded/manager scope cannot be enforced
/// on arbitrary servers (logged once with the count).
fn attach_freddai_servers(root: &Path, skip_reason: Option<&str>) -> Result<Vec<Value>, String> {
    let servers = freddai_servers(root);
    match skip_reason {
        None => servers,
        Some(reason) => {
            // A broken file was already logged by the loader; this run does not use it.
            let count = servers.map(|s| s.len()).unwrap_or(0);
            if count > 0 {
                eprintln!(
                    "{}",
                    json!({"event": "mcp.freddai_servers_skipped", "reason": reason, "count": count})
                );
            }
            Ok(Vec::new())
        }
    }
}

/// `manager`: a project manager never gets the user's connected services (mail, calendar, chat, files).
pub(crate) fn servers_for(
    root: &Path,
    project: &str,
    thread: &str,
    restricted: bool,
    manager: bool,
) -> Result<Vec<Value>, String> {
    servers_for_scoped(root, project, thread, restricted, manager, false)
}
/// [`servers_for`] for a Scout skill or chat thread when `guarded`: the `services` server is the read-only form
/// (as for restricted runs) and the computer-control server is never attached.
pub(crate) fn servers_for_scoped(
    root: &Path,
    project: &str,
    thread: &str,
    restricted: bool,
    manager: bool,
    guarded: bool,
) -> Result<Vec<Value>, String> {
    let Ok(exe) = std::env::current_exe() else {
        return Ok(Vec::new());
    };
    let mut servers = local_servers(
        &exe,
        root,
        project,
        thread,
        crate::computer_use::helper(&exe),
        guarded,
    );
    if manager {
        let mut state = outages();
        state.current.remove(thread);
        state.noticed.remove(thread);
    } else {
        crate::runtime::call_mark("mcp.connectors_start");
        servers.extend(connector_servers(root, thread, restricted || guarded)?);
        crate::runtime::call_mark("mcp.connectors_ready");
    }
    let skip = if manager {
        Some("manager")
    } else if guarded {
        Some("guarded")
    } else if restricted {
        Some("restricted")
    } else {
        None
    };
    servers.extend(attach_freddai_servers(root, skip)?);
    Ok(servers)
}
#[cfg(test)]
pub(crate) fn add_args_for_test(
    cmd: &mut Command,
    provider: &str,
    servers: &[Value],
    dir: &Path,
    thread: &str,
    guarded: bool,
) {
    add_args_scoped(cmd, provider, servers, dir, thread, false, guarded).unwrap();
}
#[cfg(test)]
pub(crate) fn local_servers_for_test(helper: Option<PathBuf>, guarded: bool) -> Vec<Value> {
    local_servers(
        Path::new("/app"),
        Path::new("/root"),
        "p",
        "t",
        helper,
        guarded,
    )
}
/// The bundled servers: Freddai's own tools and, unless the thread is guarded, the computer-control helper.
fn local_servers(
    exe: &Path,
    root: &Path,
    project: &str,
    thread: &str,
    computer_helper: Option<PathBuf>,
    guarded: bool,
) -> Vec<Value> {
    let mut servers =
        vec![json!({"name":"freddai","command":exe,"args":["--mcp",root,project,thread],"env":[]})];
    if let Some(helper) = computer_helper.filter(|_| !guarded) {
        servers.push(json!({"name":"freddai_computer","command":helper,"args":[],"env":[]}));
    }
    servers
}
#[allow(clippy::too_many_arguments)]
pub(crate) fn configure(
    cmd: &mut Command,
    provider: &str,
    root: &Path,
    project: &str,
    thread: &str,
    restricted: bool,
    commander: bool,
    manager: bool,
    guarded: bool,
) -> Result<(), String> {
    // Changing the bundled helper must also invalidate detached host caches.
    cmd.env("FREDDAI_COMPUTER_BUILD", crate::computer_use::fingerprint());
    add_args_scoped(
        cmd,
        provider,
        &servers_for_scoped(root, project, thread, restricted, manager, guarded)?,
        &root.join("connectors"),
        thread,
        commander,
        guarded,
    )
}
/// Env var carrying one header value to Codex (`env_http_headers`), so secrets never reach argv.
fn header_env(server: &str, header: &str) -> String {
    if header.eq_ignore_ascii_case("x-api-key") {
        return format!("FREDDAI_{}_KEY", server.to_ascii_uppercase());
    }
    let clean: String = header
        .chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() {
                c.to_ascii_uppercase()
            } else {
                '_'
            }
        })
        .collect();
    format!("FREDDAI_{}_HDR_{clean}", server.to_ascii_uppercase())
}
#[cfg(test)]
fn add_args(
    cmd: &mut Command,
    provider: &str,
    servers: &[Value],
    dir: &Path,
    thread: &str,
    commander: bool,
) -> Result<(), String> {
    add_args_scoped(cmd, provider, servers, dir, thread, commander, false)
}
/// `guarded` (Scout skill / chat thread): Claude gets no blanket `--allowedTools mcp__services` (Freddai answers
/// the narrow reads itself and everything else prompts); Codex keeps no standing approval for any server tool.
fn add_args_scoped(
    cmd: &mut Command,
    provider: &str,
    servers: &[Value],
    dir: &Path,
    thread: &str,
    commander: bool,
    guarded: bool,
) -> Result<(), String> {
    match provider {
        "codex" => {
            for server in servers {
                let name = server["name"].as_str().unwrap();
                if is_http(server) {
                    cmd.arg("-c")
                        .arg(format!("mcp_servers.{name}.url={}", server["url"]));
                    // `env_http_headers` maps header name to an env var; values go in the process
                    // environment, never argv.
                    let mut table = Vec::new();
                    for (header, value) in header_map(server) {
                        let var = header_env(name, &header);
                        cmd.env(&var, value.as_str().unwrap_or_default());
                        table.push(format!("{}={}", Value::String(header), Value::String(var)));
                    }
                    if !table.is_empty() {
                        cmd.arg("-c").arg(format!(
                            "mcp_servers.{name}.env_http_headers={{{}}}",
                            table.join(",")
                        ));
                    }
                    // Composio filters writes server-side for read-only sessions, so its tools may
                    // run without a prompt (non-interactive runs cannot answer one). A guarded Scout
                    // thread prompts instead: Freddai answers the reads it can classify, the owner the rest.
                    let mode = if guarded { "prompt" } else { "approve" };
                    cmd.arg("-c").arg(format!(
                        "mcp_servers.{name}.default_tools_approval_mode=\"{mode}\""
                    ));
                } else {
                    for key in ["command", "args"] {
                        cmd.arg("-c")
                            .arg(format!("mcp_servers.{name}.{key}={}", server[key]));
                    }
                    // Env values are secrets: forward them through Codex's own process
                    // environment (`env_vars` names), never argv.
                    let env = env_map(server);
                    if !env.is_empty() {
                        let mut names = Vec::new();
                        for (key, value) in env {
                            cmd.env(&key, value.as_str().unwrap_or_default());
                            names.push(Value::String(key).to_string());
                        }
                        cmd.arg("-c")
                            .arg(format!("mcp_servers.{name}.env_vars=[{}]", names.join(",")));
                    }
                }
                cmd.arg("-c")
                    .arg(format!("mcp_servers.{name}.enabled=true"));
                // The commander gets the whole freddai server pre-approved, matching Claude's
                // `--allowedTools mcp__freddai`: Codex's own prompt would be a redundant second
                // layer, because outward actions are still held by Freddai's host action gate.
                // Other threads only get standing permission for local bookkeeping; outward
                // actions and other servers retain their provider approval policy.
                if name == "freddai" {
                    if commander {
                        cmd.arg("-c")
                            .arg("mcp_servers.freddai.default_tools_approval_mode=\"approve\"");
                    } else {
                        for tool in crate::commander::TODO_BOOKKEEPING_TOOLS {
                            cmd.arg("-c").arg(format!(
                                "mcp_servers.freddai.tools.{tool}.approval_mode=\"approve\""
                            ));
                        }
                    }
                }
            }
        }
        "claude" | "ollama" | "openrouter" => {
            let configs: serde_json::Map<String, Value> = servers
                .iter()
                .map(|s| {
                    let config = if is_http(s) {
                        json!({"type":"http","url":s["url"],"headers":header_map(s)})
                    } else {
                        let env = env_map(s);
                        if env.is_empty() {
                            json!({"command":s["command"],"args":s["args"]})
                        } else {
                            json!({"command":s["command"],"args":s["args"],"env":env})
                        }
                    };
                    (s["name"].as_str().unwrap().into(), config)
                })
                .collect();
            let config = json!({"mcpServers":configs}).to_string();
            let secret_bearing = servers
                .iter()
                .any(|s| (is_http(s) && !header_map(s).is_empty()) || !env_map(s).is_empty());
            if secret_bearing {
                // Header values are secrets: pass a 0600 file path, not inline JSON (argv is
                // visible to `ps`). Overwritten on every launch of the thread.
                let path = write_private(dir, &format!("mcp-{thread}.json"), &config)?;
                cmd.arg("--mcp-config").arg(path);
                // Composio filters writes server-side for ReadOnly (restricted) sessions, so allowing
                // the whole server is safe; a non-interactive run cannot answer a permission prompt.
                // A guarded Scout thread is the exception: a tool the provider has no read-only hint for
                // would pass that filter, so every call goes through Freddai's own read check.
                if !guarded
                    && servers
                        .iter()
                        .any(|s| s["name"] == crate::connectors::SERVER_NAME)
                {
                    cmd.arg("--allowedTools").arg("mcp__services");
                }
            } else {
                cmd.arg("--mcp-config").arg(config);
            }
        }
        // ACP receives this exact list in session/new AND session/load, not CLI flags.
        _ => {}
    }
    Ok(())
}
fn write_private(dir: &Path, file: &str, content: &str) -> Result<PathBuf, String> {
    use std::io::Write;
    let file: String = file
        .chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || "-_.".contains(c) {
                c
            } else {
                '_'
            }
        })
        .collect();
    std::fs::create_dir_all(dir).map_err(|e| format!("Cannot create {}: {e}", dir.display()))?;
    let path = dir.join(file);
    let mut opts = std::fs::OpenOptions::new();
    opts.write(true).create(true).truncate(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        opts.mode(0o600);
    }
    let mut f = opts
        .open(&path)
        .map_err(|e| format!("Cannot write {}: {e}", path.display()))?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = f.set_permissions(std::fs::Permissions::from_mode(0o600));
    }
    f.write_all(content.as_bytes())
        .map_err(|e| format!("Cannot write {}: {e}", path.display()))?;
    Ok(path)
}
#[cfg(test)]
mod tests {
    use super::*;

    use super::test_connector::Scripted;
    fn services_spec() -> McpServerSpec {
        McpServerSpec {
            name: crate::connectors::SERVER_NAME.into(),
            transport: McpTransport::Http { url: "https://mcp.example/s".into(), headers: Default::default() },
        }
    }
    const OUTAGE_500: &str = "composio: GET /connected_accounts -> HTTP 500: Failed to fetch API key information from DB (APIKey_InternalServerError, code 809, request 93480f4d-07a6-45f5-ba0d-62be20ae6f5a)";

    /// The 2026-12-21 failure: the provider answers 500 while a turn is launched. The launch goes on
    /// without `services`, the thread carries the outage once, and the next launch recovers.
    #[test]
    fn provider_500_degrades_the_launch_then_recovers() {
        let root = std::env::temp_dir().join(format!("freddai-outage-{}", uuid::Uuid::new_v4()));
        let c = Scripted::new(vec![Err(OUTAGE_500.into()), Ok(Some(services_spec()))]);
        let thread = "t-outage-500";

        assert_eq!(services_or_outage(&c, &root, thread, false), Ok(Vec::new()), "the launch must not fail");
        let outage = services_outage(thread).expect("the outage is recorded for the thread");
        assert_eq!(outage.summary, "Composio had a server error (HTTP 500, request 93480f4d-07a6-45f5-ba0d-62be20ae6f5a)");
        assert!(outage_notice_due(thread), "first affected turn writes the notice");
        assert!(!outage_notice_due(thread), "one notice per episode");
        for text in [outage_notice(&outage), outage_prompt_note(&outage)] {
            assert!(!text.contains('{') && !text.contains("suggested_fix"), "{text}");
        }

        // The lookups of the same launch reuse the failure instead of asking a provider that is down.
        assert_eq!(services_or_outage(&c, &root, thread, false), Ok(Vec::new()));
        assert_eq!(c.calls(), 1);

        // Recovery: once the reuse window is over the provider is asked again and the server is attached.
        outages().recent = None;
        let servers = services_or_outage(&c, &root, thread, false).unwrap();
        assert_eq!(servers.len(), 1);
        assert_eq!(servers[0]["name"], "services");
        assert_eq!(services_outage(thread), None);
        // A later outage is a new episode and is noticed again.
        outages().current.insert(thread.into(), outage);
        assert!(outage_notice_due(thread));
        outages().current.remove(thread);
        outages().noticed.remove(thread);
    }

    #[test]
    fn outage_words_by_failure_kind() {
        let d = |e: &str| describe_outage("composio", e);
        assert_eq!(d(OUTAGE_500).0, "server_error");
        assert_eq!(d("composio: GET /connected_accounts: request failed (timeout): error sending request. Could not load connected services. Check connectivity and retry."),
            ("timeout", "Composio did not answer in time".to_string()));
        assert_eq!(d("composio: GET /connected_accounts: request failed (connection failed): x.").1, "Composio could not be reached");
        assert_eq!(d("composio: GET /connected_accounts -> HTTP 401: invalid api key"),
            ("credential", "Composio rejected Freddai's API key; check it in Settings, Connections (HTTP 401)".to_string()));
        assert_eq!(d("composio: POST /tool_router/session -> HTTP 429: slow down").0, "rate_limited");
        assert_eq!(d("something else").1, "Composio could not be loaded");
    }

    #[test]
    fn outage_text_never_carries_the_api_key() {
        let root = std::env::temp_dir().join(format!("freddai-outage-{}", uuid::Uuid::new_v4()));
        let c = Scripted::new(vec![Err("composio: GET /x -> HTTP 500: echo key-abc".into())]);
        services_or_outage(&c, &root, "t-outage-secret", true).unwrap();
        let state = outages();
        let (_, _, _, error) = state.recent.as_ref().unwrap();
        assert!(!error.contains("key-abc") && error.contains("[redacted]"), "{error}");
        drop(state);
        outages().current.remove("t-outage-secret");
        outages().recent = None;
    }

    /// Unchanged: a provider that cannot filter writes server-side is refused on restricted runs.
    #[test]
    fn read_only_policy_refusal_still_fails_the_launch() {
        let mut c = Scripted::new(vec![]);
        c.read_only = false;
        let err = services_or_outage(&c, Path::new("/nonexistent"), "t-policy", true).unwrap_err();
        assert!(err.contains("cannot restrict tools to read-only"), "{err}");
        assert_eq!(c.calls(), 0);
    }
    #[test]
    fn todo_tools_have_standing_permission_only_on_bundled_server() {
        let servers = vec![
            json!({"name":"freddai","command":"/app","args":["--mcp"]}),
            json!({"name":"freddai_computer","command":"/computer","args":[]}),
        ];
        let mut cmd = Command::new("unused");
        add_args(
            &mut cmd,
            "codex",
            &servers,
            Path::new("/nonexistent"),
            "t",
            false,
        )
        .unwrap();
        let args: Vec<_> = cmd.get_args().map(|a| a.to_str().unwrap()).collect();
        let config = args.chunks(2).map(|p| p[1]).collect::<Vec<_>>().join("\n");
        let doc: toml_edit::DocumentMut = config.parse().unwrap();
        for name in [
            "freddai_todo_add",
            "freddai_todo_update",
            "freddai_review_result",
        ] {
            assert_eq!(
                doc.get("mcp_servers")
                    .and_then(|v| v.get("freddai"))
                    .and_then(|v| v.get("tools"))
                    .and_then(|v| v.get(name))
                    .and_then(|v| v.get("approval_mode"))
                    .and_then(|v| v.as_str()),
                Some("approve")
            );
        }
        assert!(!config.contains("default_tools_approval_mode"));
        assert!(!config.contains("freddai_computer.tools"));
        assert!(!config.contains("freddai_start_task.approval_mode"));
    }
    #[test]
    fn commander_gets_server_wide_approval_on_codex() {
        let servers = vec![
            json!({"name":"freddai","command":"/app","args":["--mcp"]}),
            json!({"name":"freddai_computer","command":"/computer","args":[]}),
        ];
        let mut cmd = Command::new("unused");
        add_args(
            &mut cmd,
            "codex",
            &servers,
            Path::new("/nonexistent"),
            "t",
            true,
        )
        .unwrap();
        let args: Vec<_> = cmd.get_args().map(|a| a.to_str().unwrap()).collect();
        let doc: toml_edit::DocumentMut = args
            .chunks(2)
            .map(|p| p[1])
            .collect::<Vec<_>>()
            .join("\n")
            .parse()
            .unwrap();
        assert_eq!(
            doc["mcp_servers"]["freddai"]["default_tools_approval_mode"].as_str(),
            Some("approve")
        );
        assert!(doc["mcp_servers"]["freddai"].get("tools").is_none());
        assert!(doc["mcp_servers"]["freddai_computer"]
            .get("default_tools_approval_mode")
            .is_none());
    }
    #[test]
    fn non_commander_codex_keeps_per_tool_bookkeeping_approval_only() {
        let servers = vec![json!({"name":"freddai","command":"/app","args":["--mcp"]})];
        let mut cmd = Command::new("unused");
        add_args(
            &mut cmd,
            "codex",
            &servers,
            Path::new("/nonexistent"),
            "t",
            false,
        )
        .unwrap();
        let args: Vec<_> = cmd.get_args().map(|a| a.to_str().unwrap()).collect();
        let doc: toml_edit::DocumentMut = args
            .chunks(2)
            .map(|p| p[1])
            .collect::<Vec<_>>()
            .join("\n")
            .parse()
            .unwrap();
        assert!(doc["mcp_servers"]["freddai"]
            .get("default_tools_approval_mode")
            .is_none());
        assert_eq!(
            doc["mcp_servers"]["freddai"]["tools"]["freddai_todo_add"]["approval_mode"].as_str(),
            Some("approve")
        );
    }
    fn http_spec() -> McpServerSpec {
        McpServerSpec {
            name: "services".into(),
            transport: McpTransport::Http {
                url: "https://mcp.example/s/1".into(),
                headers: [("x-api-key".to_string(), "k\"1".to_string())].into(),
            },
        }
    }
    #[test]
    fn http_server_is_translated_for_claude_codex_and_acp() {
        let entry = spec_entry(&http_spec());
        let list = vec![
            json!({"name":"freddai","command":"/app","args":["--mcp"],"env":[]}),
            entry.clone(),
        ];
        let mut claude = Command::new("unused");
        let dir = std::env::temp_dir().join(format!("freddai-mcp-{}", uuid::Uuid::new_v4()));
        add_args(&mut claude, "claude", &list, &dir, "th1", false).unwrap();
        let args: Vec<_> = claude.get_args().map(|a| a.to_str().unwrap()).collect();
        // The key is in a 0600 file, never in argv.
        assert!(
            args.iter()
                .all(|a| !a.contains("k\"1") && !a.contains("k\\\"1")),
            "{args:?}"
        );
        assert_eq!(args[0], "--mcp-config");
        let path = Path::new(args[1]);
        assert_eq!(path, dir.join("mcp-th1.json"));
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            assert_eq!(
                std::fs::metadata(path).unwrap().permissions().mode() & 0o777,
                0o600
            );
        }
        assert_eq!(&args[2..], ["--allowedTools", "mcp__services"]);
        let v: Value = serde_json::from_str(&std::fs::read_to_string(path).unwrap()).unwrap();
        assert_eq!(
            v["mcpServers"]["services"],
            json!({"type":"http","url":"https://mcp.example/s/1","headers":{"x-api-key":"k\"1"}})
        );
        assert_eq!(
            v["mcpServers"]["freddai"],
            json!({"command":"/app","args":["--mcp"]})
        );
        let mut codex = Command::new("unused");
        add_args(
            &mut codex,
            "codex",
            &list,
            Path::new("/nonexistent"),
            "th1",
            false,
        )
        .unwrap();
        let args: Vec<_> = codex.get_args().map(|a| a.to_str().unwrap()).collect();
        assert!(
            args.iter()
                .all(|a| !a.contains("k\"1") && !a.contains("k\\\"1")),
            "{args:?}"
        );
        let envs: Vec<_> = codex
            .get_envs()
            .filter_map(|(k, v)| Some((k.to_str()?, v?.to_str()?)))
            .collect();
        assert!(envs.contains(&("FREDDAI_SERVICES_KEY", "k\"1")));
        let doc: toml_edit::DocumentMut = args
            .chunks(2)
            .map(|p| p[1])
            .collect::<Vec<_>>()
            .join("\n")
            .parse()
            .unwrap();
        assert_eq!(
            doc["mcp_servers"]["services"]["url"].as_str(),
            Some("https://mcp.example/s/1")
        );
        assert_eq!(
            doc["mcp_servers"]["services"]["env_http_headers"]["x-api-key"].as_str(),
            Some("FREDDAI_SERVICES_KEY")
        );
        assert_eq!(
            doc["mcp_servers"]["services"]["default_tools_approval_mode"].as_str(),
            Some("approve")
        );
        assert!(doc["mcp_servers"]["services"].get("command").is_none());
        assert_eq!(
            doc["mcp_servers"]["services"]["enabled"].as_bool(),
            Some(true)
        );
        assert!(doc["mcp_servers"]["freddai"]
            .get("default_tools_approval_mode")
            .is_none());
        let acp =
            crate::acp::session_with_mcp("/cwd", None, &json!({"protocolVersion":1}), list.clone())
                .unwrap();
        assert_eq!(
            acp["params"]["mcpServers"][1],
            json!({"name":"services","type":"http","url":"https://mcp.example/s/1","headers":[{"name":"x-api-key","value":"k\"1"}]})
        );
    }
    #[test]
    fn stdio_spec_entry_matches_the_bundled_shape() {
        let spec = McpServerSpec {
            name: "x".into(),
            transport: McpTransport::Stdio {
                command: "/c".into(),
                args: vec!["a".into()],
                env: vec![],
            },
        };
        assert_eq!(
            spec_entry(&spec),
            json!({"name":"x","command":"/c","args":["a"],"env":[]})
        );
    }
    #[test]
    fn all_harnesses_receive_the_same_session_scoped_server_list() {
        let list = vec![
            json!({"name":"freddai","command":"/Apps/odd \" name.app/native","args":["--mcp","/workspace with spaces","p","thread"],"env":[]}),
        ];
        for provider in [
            "codex",
            "claude",
            "gemini",
            "antigravity",
            "grok",
            "opencode",
            "cursor",
            "copilot",
        ] {
            let mut cmd = Command::new("unused");
            cmd.arg("existing");
            add_args(
                &mut cmd,
                provider,
                &list,
                Path::new("/nonexistent"),
                "t",
                false,
            )
            .unwrap();
            let args: Vec<_> = cmd.get_args().map(|a| a.to_str().unwrap()).collect();
            assert_eq!(args[0], "existing");
            if provider == "codex" {
                let mut combined = String::new();
                for pair in args[1..].chunks(2) {
                    assert_eq!(pair[0], "-c");
                    combined.push_str(pair[1]);
                    combined.push('\n');
                }
                let doc: toml_edit::DocumentMut = combined.parse().unwrap();
                assert_eq!(
                    doc["mcp_servers"]["freddai"]["command"].as_str(),
                    list[0]["command"].as_str()
                );
                assert_eq!(
                    doc["mcp_servers"]["freddai"]["args"]
                        .as_array()
                        .unwrap()
                        .len(),
                    4
                );
            } else if provider == "claude" {
                let v: Value = serde_json::from_str(args[2]).unwrap();
                assert_eq!(v["mcpServers"]["freddai"]["args"], list[0]["args"]);
            } else {
                assert_eq!(args.len(), 1);
                for resume in [None, Some("existing-thread")] {
                    let v = crate::acp::session_with_mcp(
                        "/cwd",
                        resume,
                        &json!({"protocolVersion":1,"agentCapabilities":{"loadSession":true}}),
                        list.clone(),
                    )
                    .unwrap();
                    assert_eq!(v["params"]["mcpServers"], json!(list));
                    assert_eq!(
                        v["method"],
                        if resume.is_some() {
                            "session/load"
                        } else {
                            "session/new"
                        }
                    );
                }
            }
        }
    }
    fn temp_root() -> PathBuf {
        let root = std::env::temp_dir().join(format!("freddai-mcp-root-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&root).unwrap();
        root
    }
    fn write_file(root: &Path, doc: Value) {
        std::fs::write(freddai_servers_path(root), doc.to_string()).unwrap();
    }
    fn sample() -> Value {
        json!({"mcpServers":{
            "lc": {"type":"http","url":"https://lc.example/mcp","headers":{"Authorization":"Bearer s3\"cret"}},
            "tool": {"command":"/bin/tool","args":["--x"],"env":{"TOKEN":"abc"}},
            "off": {"command":"/bin/off","enabled":false}
        }})
    }
    fn names(list: &[Value]) -> Vec<&str> {
        list.iter().map(|s| s["name"].as_str().unwrap()).collect()
    }
    #[test]
    fn freddai_servers_load_in_internal_shape_and_skip_disabled() {
        let root = temp_root();
        assert!(freddai_servers(&root).unwrap().is_empty());
        write_file(&root, sample());
        let list = freddai_servers(&root).unwrap();
        assert_eq!(names(&list), ["lc", "tool"]);
        assert_eq!(
            list[0],
            json!({"name":"lc","type":"http","url":"https://lc.example/mcp","headers":[{"name":"Authorization","value":"Bearer s3\"cret"}]})
        );
        assert_eq!(
            list[1],
            json!({"name":"tool","command":"/bin/tool","args":["--x"],"env":[{"name":"TOKEN","value":"abc"}]})
        );
    }
    #[test]
    fn freddai_servers_attach_to_normal_and_commander_but_not_scoped_runs() {
        let root = temp_root();
        write_file(&root, sample());
        // `servers_for_scoped` serves normal and commander launches alike.
        let normal = servers_for_scoped(&root, "p", "t", false, false, false).unwrap();
        assert!(names(&normal).contains(&"lc") && names(&normal).contains(&"tool"));
        assert!(!names(&normal).contains(&"off"));
        for (restricted, manager, guarded) in [
            (true, false, false),
            (false, true, false),
            (false, false, true),
        ] {
            let list = servers_for_scoped(&root, "p", "t", restricted, manager, guarded).unwrap();
            assert!(
                !names(&list).contains(&"lc") && !names(&list).contains(&"tool"),
                "{list:?}"
            );
        }
    }
    #[test]
    fn freddai_servers_reject_invalid_entries_naming_the_field() {
        let root = temp_root();
        let cases = [
            (
                json!({"mcpServers":{"livecase":{"type":"stdio"}}}),
                "mcp_servers.json: mcpServers.livecase.command: required",
            ),
            (
                json!({"mcpServers":{"h":{"type":"http"}}}),
                "mcpServers.h.url: required",
            ),
            (
                json!({"mcpServers":{"freddai":{"command":"x"}}}),
                "mcpServers.freddai: reserved name",
            ),
            (
                json!({"mcpServers":{"Services":{"command":"x"}}}),
                "mcpServers.Services: reserved name",
            ),
            (
                json!({"mcpServers":{"freddai_computer":{"command":"x"}}}),
                "reserved name",
            ),
            (
                json!({"mcpServers":{"a":{"command":"x","env":{"K":1}}}}),
                "mcpServers.a.env.K: must be text",
            ),
            (
                json!({"mcpServers":{"a":{"command":"x","args":["ok",2]}}}),
                "mcpServers.a.args[1]: must be text",
            ),
        ];
        for (doc, want) in cases {
            write_file(&root, doc);
            let err = freddai_servers(&root).unwrap_err();
            assert!(err.contains(want), "{err}");
            assert!(servers_for_scoped(&root, "p", "t", false, false, false)
                .unwrap_err()
                .contains(want));
        }
        std::fs::write(freddai_servers_path(&root), "{nope").unwrap();
        assert!(freddai_servers(&root)
            .unwrap_err()
            .starts_with("mcp_servers.json: invalid JSON"));
    }
    #[test]
    fn freddai_servers_translate_for_claude_and_codex_without_secrets_in_argv() {
        let root = temp_root();
        write_file(&root, sample());
        let list = freddai_servers(&root).unwrap();
        let dir = root.join("connectors");
        let mut claude = Command::new("unused");
        add_args(&mut claude, "claude", &list, &dir, "th", false).unwrap();
        let args: Vec<_> = claude.get_args().map(|a| a.to_str().unwrap()).collect();
        assert_eq!(
            args,
            ["--mcp-config", dir.join("mcp-th.json").to_str().unwrap(),]
        );
        let v: Value = serde_json::from_str(&std::fs::read_to_string(args[1]).unwrap()).unwrap();
        assert_eq!(
            v["mcpServers"]["lc"]["headers"]["Authorization"],
            "Bearer s3\"cret"
        );
        assert_eq!(
            v["mcpServers"]["tool"],
            json!({"command":"/bin/tool","args":["--x"],"env":{"TOKEN":"abc"}})
        );
        let mut codex = Command::new("unused");
        add_args(&mut codex, "codex", &list, &dir, "th", false).unwrap();
        let args: Vec<_> = codex
            .get_args()
            .map(|a| a.to_str().unwrap().to_owned())
            .collect();
        assert!(
            args.iter().all(|a| !a.contains("abc") && !a.contains("s3")),
            "{args:?}"
        );
        let doc: toml_edit::DocumentMut = args
            .chunks(2)
            .map(|p| p[1].as_str())
            .collect::<Vec<_>>()
            .join("\n")
            .parse()
            .unwrap();
        assert_eq!(
            doc["mcp_servers"]["lc"]["url"].as_str(),
            Some("https://lc.example/mcp")
        );
        assert_eq!(
            doc["mcp_servers"]["lc"]["env_http_headers"]["Authorization"].as_str(),
            Some("FREDDAI_LC_HDR_AUTHORIZATION")
        );
        assert_eq!(
            doc["mcp_servers"]["tool"]["command"].as_str(),
            Some("/bin/tool")
        );
        assert_eq!(
            doc["mcp_servers"]["tool"]["env_vars"][0].as_str(),
            Some("TOKEN")
        );
        let envs: Vec<_> = codex.get_envs().collect();
        assert!(envs
            .iter()
            .any(|(k, v)| *k == "TOKEN" && *v == Some(std::ffi::OsStr::new("abc"))));
    }
}
