//! Provider-agnostic service connectors: connect Gmail, Calendar, Slack, ... through a pluggable
//! backend and expose them to agent threads as one MCP server named `services`.
//!
//! Files: `<root>/connectors.json` (`{"provider":"..."}`), `<root>/connectors/user_id` (stable
//! uuid, 0600). Failures are loud: no fallback to another provider. One exception: a turn is
//! still launched while the provider is down, without `services`, flagged in the chat and to the
//! agent (`agent_mcp::connector_servers`).
pub mod apple_mail;
pub mod composio;
pub mod gmail_imap;
pub mod google_direct;
pub mod types;

pub use types::*;

use serde_json::{json, Value};
use std::{
    fs,
    path::{Path, PathBuf},
};

pub const DEFAULT_PROVIDER: &str = "composio";
pub const PROVIDERS: [&str; 5] = [DEFAULT_PROVIDER, "imap", "google", "apple_mail", "none"];
/// MCP server name the agents see. Tool names become `mcp__services__*`.
pub const SERVER_NAME: &str = "services";

fn config_path(root: &Path) -> PathBuf {
    root.join("connectors.json")
}

/// Configured provider id (`"none"` disables connectors). Missing file means the default.
pub fn provider(root: &Path) -> Result<String> {
    let path = config_path(root);
    let text = match fs::read_to_string(&path) {
        Ok(t) => t,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(DEFAULT_PROVIDER.into()),
        Err(e) => return Err(format!("Cannot read {}: {e}", path.display())),
    };
    parse_provider(&text).map_err(|e| format!("{}: {e}", path.display()))
}

fn parse_provider(text: &str) -> Result<String> {
    let v: Value = serde_json::from_str(text).map_err(|e| format!("invalid JSON: {e}"))?;
    match v.get("provider") {
        None | Some(Value::Null) => Ok(DEFAULT_PROVIDER.into()),
        Some(Value::String(s)) if PROVIDERS.contains(&s.as_str()) => Ok(s.clone()),
        Some(other) => Err(format!(
            "unknown connectors provider {other} (expected one of {PROVIDERS:?})"
        )),
    }
}

pub fn set_provider(root: &Path, provider: &str) -> Result<()> {
    if !PROVIDERS.contains(&provider) {
        return Err(format!(
            "Unknown connectors provider {provider:?} (expected one of {PROVIDERS:?})"
        ));
    }
    if provider == "apple_mail" && !cfg!(target_os = "macos") {
        return Err(apple_mail::UNSUPPORTED_OS.into());
    }
    fs::create_dir_all(root).map_err(|e| format!("Cannot create {}: {e}", root.display()))?;
    let path = config_path(root);
    fs::write(&path, json!({"provider": provider}).to_string())
        .map_err(|e| format!("Cannot write {}: {e}", path.display()))
}

fn build(id: &str, root: &Path) -> Option<Box<dyn ServiceConnector>> {
    match id {
        DEFAULT_PROVIDER => Some(Box::new(composio::Composio::new(root))),
        "imap" => Some(Box::new(gmail_imap::GmailImap::new(root))),
        "google" => Some(Box::new(google_direct::GoogleDirect::new(root))),
        "apple_mail" => Some(Box::new(apple_mail::AppleMail::new(root))),
        _ => None,
    }
}

/// The active connector, or None when the provider is `none`. A malformed `connectors.json` is
/// logged as `connectors.config_invalid` and treated as no connector for this call; the host
/// commands surface the same error to the UI.
pub fn active(root: &Path) -> Option<Box<dyn ServiceConnector>> {
    match try_active(root) {
        Ok(c) => c,
        Err(e) => {
            eprintln!(
                "{}",
                json!({"event": "connectors.config_invalid", "error": e})
            );
            None
        }
    }
}

pub fn try_active(root: &Path) -> Result<Option<Box<dyn ServiceConnector>>> {
    Ok(build(&provider(root)?, root))
}

/// Stable per-install id sent to the provider as the user identity.
pub fn user_id(root: &Path) -> Result<String> {
    let dir = root.join("connectors");
    let path = dir.join("user_id");
    let read = |p: &Path| {
        fs::read_to_string(p)
            .map(|s| s.trim().to_owned())
            .ok()
            .filter(|s| !s.is_empty())
    };
    if let Some(id) = read(&path) {
        return Ok(id);
    }
    fs::create_dir_all(&dir).map_err(|e| format!("Cannot create {}: {e}", dir.display()))?;
    let id = uuid::Uuid::new_v4().to_string();
    let mut opts = fs::OpenOptions::new();
    opts.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        opts.mode(0o600);
    }
    match opts.open(&path) {
        Ok(mut f) => {
            use std::io::Write;
            f.write_all(id.as_bytes())
                .map_err(|e| format!("Cannot write {}: {e}", path.display()))?;
            Ok(id)
        }
        // Lost a creation race: the winner's id is the id.
        Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => {
            read(&path).ok_or_else(|| format!("{} exists but is empty", path.display()))
        }
        Err(e) => Err(format!("Cannot create {}: {e}", path.display())),
    }
}

/// Secret values of the active connector, for transcript redaction.
pub fn redaction_secrets(root: &Path) -> Result<Vec<String>> {
    match try_active(root)? {
        Some(c) => c.secrets(),
        None => Ok(Vec::new()),
    }
}

// ------------------------------------------------------------------ host commands

const HOST_COMMANDS: [&str; 9] = [
    "connectors_status",
    "connectors_set_credential",
    "connectors_connect",
    "connectors_disconnect",
    "connectors_cancel_pending",
    "connectors_refresh",
    "connectors_provider",
    "connectors_set_provider",
    "connectors_apple_mail_accounts",
];

pub fn is_host_command(method: &str) -> bool {
    HOST_COMMANDS.contains(&method)
}

fn log_failure(op: &str, provider: &str, error: &str) {
    eprintln!(
        "{}",
        json!({"event": "connectors.failed", "op": op, "provider": provider, "error": error})
    );
}

/// A sign-in that was started but never completed is abandoned after this long.
pub const PENDING_MAX_AGE_SECS: i64 = 15 * 60;

fn is_stale_pending(s: &ConnectedService, now: chrono::DateTime<chrono::Utc>) -> bool {
    if s.status != ServiceStatus::Initiated {
        return false;
    }
    // Without a creation time the age is unknown; the UI hides pending rows either way.
    let Some(created) = s
        .connected_at
        .as_deref()
        .and_then(|t| chrono::DateTime::parse_from_rfc3339(t).ok())
    else {
        return false;
    };
    now.signed_duration_since(created).num_seconds() > PENDING_MAX_AGE_SECS
}

/// Removes pending (never completed) connections older than `PENDING_MAX_AGE_SECS` at the provider.
/// They are dropped from the returned list whether or not the delete worked; each delete is logged
/// (`services.pending_pruned` / `services.pending_prune_failed`) and failures are returned as text.
pub fn prune_stale_pending(
    c: &dyn ServiceConnector,
    services: Vec<ConnectedService>,
    now: chrono::DateTime<chrono::Utc>,
) -> (Vec<ConnectedService>, Vec<String>) {
    let mut keep = Vec::with_capacity(services.len());
    let mut errors = Vec::new();
    for s in services {
        if !is_stale_pending(&s, now) {
            keep.push(s);
            continue;
        }
        match c.disconnect(&s.id) {
            Ok(()) => eprintln!(
                "{}",
                json!({"event": "services.pending_pruned", "provider": c.id(), "id": s.id, "toolkit": s.toolkit, "created_at": s.connected_at})
            ),
            Err(e) => {
                eprintln!(
                    "{}",
                    json!({"event": "services.pending_prune_failed", "provider": c.id(), "id": s.id, "toolkit": s.toolkit, "error": e})
                );
                errors.push(format!(
                    "Could not remove abandoned {} sign-in {}: {e}",
                    s.label, s.id
                ));
            }
        }
    }
    (keep, errors)
}

/// Cancels one in-progress sign-in at the provider. Refuses anything that is not pending, so a
/// stale id can never delete a working connection. An id the provider no longer lists is done.
pub fn cancel_pending(c: &dyn ServiceConnector, id: &str) -> Result<()> {
    let found = c.list().map_err(|e| {
        eprintln!("{}", json!({"event": "services.pending_cancel_failed", "provider": c.id(), "id": id, "error": e}));
        e
    })?;
    match found.iter().find(|s| s.id == id) {
        None => Ok(()),
        Some(s) if s.status != ServiceStatus::Initiated => {
            let e = format!(
                "{} connection {id} is {:?}, not a pending sign-in; not removing it",
                c.id(),
                s.status
            );
            eprintln!(
                "{}",
                json!({"event": "services.pending_cancel_failed", "provider": c.id(), "id": id, "error": e})
            );
            Err(e)
        }
        Some(_) => match c.disconnect(id) {
            Ok(()) => {
                eprintln!(
                    "{}",
                    json!({"event": "services.pending_cancelled", "provider": c.id(), "id": id})
                );
                Ok(())
            }
            Err(e) => {
                eprintln!(
                    "{}",
                    json!({"event": "services.pending_cancel_failed", "provider": c.id(), "id": id, "error": e})
                );
                Err(e)
            }
        },
    }
}

/// Verify + list. A failing verify or list never fails the command: the text rides in `error`.
fn build_status(
    root: &Path,
    connector: Option<&dyn ServiceConnector>,
    provider: &str,
) -> ConnectorsStatus {
    let Some(c) = connector else {
        return ConnectorsStatus {
            provider: provider.into(),
            configured: false,
            verified: None,
            error: None,
            toolkits: vec![],
            services: vec![],
        };
    };
    let _ = root;
    let mut status = ConnectorsStatus {
        provider: provider.into(),
        configured: c.configured(),
        verified: None,
        error: None,
        toolkits: c.toolkits(),
        services: vec![],
    };
    if !status.configured {
        return status;
    }
    match c.verify() {
        Err(e) => {
            log_failure("verify", provider, &e);
            status.verified = Some(false);
            status.error = Some(e);
        }
        Ok(()) => {
            status.verified = Some(true);
            match c.list() {
                Ok(services) => {
                    let (kept, errors) = prune_stale_pending(c, services, chrono::Utc::now());
                    status.services = kept;
                    if !errors.is_empty() {
                        status.error = Some(errors.join("; "));
                    }
                }
                Err(e) => {
                    log_failure("list", provider, &e);
                    status.error = Some(e);
                }
            }
        }
    }
    status
}

fn status_json(root: &Path) -> Result<Value> {
    let provider = provider(root)?;
    let connector = build(&provider, root);
    Ok(json!(build_status(root, connector.as_deref(), &provider)))
}

fn need(root: &Path) -> Result<Box<dyn ServiceConnector>> {
    let provider = provider(root)?;
    build(&provider, root)
        .ok_or_else(|| "Service connectors are turned off (provider \"none\").".to_string())
}

/// Entry point used by `host::dispatch` for the `connectors_*` methods.
pub fn host_call(root: &Path, method: &str, p: &Value) -> Result<Value> {
    crate::google::off_runtime(|| match method {
        "connectors_status" | "connectors_refresh" => status_json(root),
        "connectors_set_credential" => {
            let c = need(root)?;
            let value = p["value"].as_str().map(str::trim).filter(|s| !s.is_empty());
            c.set_credential(value)?;
            crate::known_secrets::refresh_known_secrets(root);
            status_json(root)
        }
        "connectors_connect" => {
            let toolkit = p["toolkit"]
                .as_str()
                .filter(|s| !s.trim().is_empty())
                .ok_or("Missing toolkit")?;
            let c = need(root)?;
            let link = c
                .connect(toolkit)
                .inspect_err(|e| log_failure("connect", c.id(), e))?;
            Ok(json!(link))
        }
        "connectors_disconnect" => {
            let id = p["id"]
                .as_str()
                .filter(|s| !s.trim().is_empty())
                .ok_or("Missing id")?;
            let c = need(root)?;
            c.disconnect(id)
                .inspect_err(|e| log_failure("disconnect", c.id(), e))?;
            status_json(root)
        }
        "connectors_cancel_pending" => {
            let id = p["id"]
                .as_str()
                .filter(|s| !s.trim().is_empty())
                .ok_or("Missing id")?;
            let c = need(root)?;
            cancel_pending(c.as_ref(), id)?;
            status_json(root)
        }
        // The Mail accounts Scout can use (independent of the active provider, so they can be chosen before switching to it).
        "connectors_apple_mail_accounts" => apple_mail::AppleMail::new(root).accounts_json(),
        "connectors_provider" => Ok(json!({"provider": provider(root)?})),
        "connectors_set_provider" => {
            let id = p["provider"].as_str().ok_or("Missing provider")?;
            set_provider(root, id)?;
            crate::known_secrets::refresh_known_secrets(root);
            Ok(json!({"provider": id}))
        }
        other => Err(format!("Unknown connectors command {other}")),
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn tmp() -> PathBuf {
        let d = std::env::temp_dir().join(format!("freddai-connectors-{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(&d).unwrap();
        d
    }

    #[test]
    fn provider_defaults_parses_and_rejects() {
        assert_eq!(parse_provider("{}").unwrap(), "composio");
        assert_eq!(
            parse_provider(r#"{"provider":"composio"}"#).unwrap(),
            "composio"
        );
        assert_eq!(parse_provider(r#"{"provider":"none"}"#).unwrap(), "none");
        assert_eq!(parse_provider(r#"{"provider":"imap"}"#).unwrap(), "imap");
        assert_eq!(
            parse_provider(r#"{"provider":"google"}"#).unwrap(),
            "google"
        );
        assert_eq!(
            parse_provider(r#"{"provider":"apple_mail"}"#).unwrap(),
            "apple_mail"
        );
        assert!(parse_provider(r#"{"provider":"nope"}"#)
            .unwrap_err()
            .contains("unknown connectors provider"));
        assert!(parse_provider("not json").is_err());
        let root = tmp();
        assert_eq!(provider(&root).unwrap(), "composio");
        set_provider(&root, "none").unwrap();
        assert_eq!(provider(&root).unwrap(), "none");
        assert!(active(&root).is_none());
        assert!(set_provider(&root, "x").is_err());
        set_provider(&root, "imap").unwrap();
        assert_eq!(provider(&root).unwrap(), "imap");
        let c = active(&root).expect("imap connector");
        assert_eq!(c.id(), "imap");
        assert!(!c.configured());
        set_provider(&root, "google").unwrap();
        assert_eq!(provider(&root).unwrap(), "google");
        let g = active(&root).expect("google connector");
        assert_eq!(g.id(), "google");
        assert!(!g.configured(), "no OAuth client id saved");
        assert_eq!(DEFAULT_PROVIDER, "composio");
        #[cfg(target_os = "macos")]
        {
            set_provider(&root, "apple_mail").unwrap();
            assert_eq!(provider(&root).unwrap(), "apple_mail");
            let a = active(&root).expect("apple_mail connector");
            assert_eq!(a.id(), "apple_mail");
            assert!(!a.configured(), "no Mail account enabled for Scout");
        }
        #[cfg(not(target_os = "macos"))]
        {
            assert_eq!(
                set_provider(&root, "apple_mail").unwrap_err(),
                "Apple Mail is only available on macOS"
            );
            fs::write(config_path(&root), r#"{"provider":"apple_mail"}"#).unwrap();
            let a = active(&root).expect("apple_mail connector builds on every OS");
            assert!(!a.configured());
            assert!(a.list().unwrap_err().contains("only available on macOS"));
            assert!(a
                .execute_tool("gmail", "GMAIL_FETCH_EMAILS", None, json!({}))
                .unwrap_err()
                .contains("only available on macOS"));
        }
        fs::write(config_path(&root), "{").unwrap();
        assert!(provider(&root).is_err());
    }

    #[test]
    fn user_id_is_stable_and_private() {
        let root = tmp();
        let a = user_id(&root).unwrap();
        assert_eq!(a, user_id(&root).unwrap());
        assert_eq!(uuid::Uuid::parse_str(&a).unwrap().to_string(), a);
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = fs::metadata(root.join("connectors/user_id"))
                .unwrap()
                .permissions()
                .mode();
            assert_eq!(mode & 0o777, 0o600);
        }
        assert_ne!(a, user_id(&tmp()).unwrap());
    }

    #[test]
    fn host_commands_with_provider_none() {
        let root = tmp();
        for m in HOST_COMMANDS {
            assert!(is_host_command(m));
        }
        assert!(!is_host_command("connectors_nope"));
        host_call(
            &root,
            "connectors_set_provider",
            &json!({"provider":"none"}),
        )
        .unwrap();
        assert_eq!(
            host_call(&root, "connectors_provider", &json!({})).unwrap()["provider"],
            "none"
        );
        let s = host_call(&root, "connectors_status", &json!({})).unwrap();
        assert_eq!(s["provider"], "none");
        assert_eq!(s["configured"], false);
        assert!(s["verified"].is_null());
        assert!(
            host_call(&root, "connectors_connect", &json!({"toolkit":"gmail"}))
                .unwrap_err()
                .contains("turned off")
        );
        assert!(host_call(&root, "connectors_set_provider", &json!({"provider":"x"})).is_err());
    }

    #[test]
    fn types_serialise_camel_case() {
        let s = ConnectedService {
            id: "i".into(),
            provider: "p".into(),
            toolkit: "gmail".into(),
            label: "Gmail".into(),
            account: None,
            status: ServiceStatus::Initiated,
            connected_at: Some("t".into()),
            last_error: None,
        };
        let v = json!(s);
        assert_eq!(v["connectedAt"], "t");
        assert_eq!(v["status"], "initiated");
        assert!(v.get("lastError").is_some());
    }

    struct Mock {
        items: Vec<ConnectedService>,
        deleted: std::sync::Mutex<Vec<String>>,
        fail_delete: bool,
    }
    impl ServiceConnector for Mock {
        fn id(&self) -> &'static str {
            "mock"
        }
        fn configured(&self) -> bool {
            true
        }
        fn set_credential(&self, _: Option<&str>) -> Result<()> {
            Ok(())
        }
        fn verify(&self) -> Result<()> {
            Ok(())
        }
        fn toolkits(&self) -> Vec<ToolkitInfo> {
            vec![]
        }
        fn list(&self) -> Result<Vec<ConnectedService>> {
            Ok(self.items.clone())
        }
        fn connect(&self, _: &str) -> Result<ConnectLink> {
            Err("no".into())
        }
        fn disconnect(&self, id: &str) -> Result<()> {
            if self.fail_delete {
                return Err("mock: HTTP 500".into());
            }
            self.deleted.lock().unwrap().push(id.into());
            Ok(())
        }
        fn mcp_server(&self, _: ToolAccess) -> Result<Option<McpServerSpec>> {
            Ok(None)
        }
        fn is_write_tool(&self, _: &str) -> bool {
            true
        }
    }
    fn svc(id: &str, status: ServiceStatus, created: Option<&str>) -> ConnectedService {
        ConnectedService {
            id: id.into(),
            provider: "mock".into(),
            toolkit: "gmail".into(),
            label: "Gmail".into(),
            account: None,
            status,
            connected_at: created.map(Into::into),
            last_error: None,
        }
    }
    fn mock(fail_delete: bool) -> Mock {
        Mock {
            items: vec![
                svc(
                    "active_old",
                    ServiceStatus::Active,
                    Some("2026-11-01T00:00:00Z"),
                ),
                svc(
                    "pending_old",
                    ServiceStatus::Initiated,
                    Some("2026-11-16T10:00:00Z"),
                ),
                svc(
                    "pending_fresh",
                    ServiceStatus::Initiated,
                    Some("2026-11-19T11:55:00Z"),
                ),
                svc("pending_unknown_age", ServiceStatus::Initiated, None),
                svc(
                    "expired_old",
                    ServiceStatus::Expired,
                    Some("2026-11-01T00:00:00Z"),
                ),
            ],
            deleted: Default::default(),
            fail_delete,
        }
    }
    fn now() -> chrono::DateTime<chrono::Utc> {
        chrono::DateTime::parse_from_rfc3339("2026-11-19T12:00:00Z")
            .unwrap()
            .into()
    }

    #[test]
    fn prune_removes_only_stale_pending_at_the_provider() {
        let m = mock(false);
        let (kept, errors) = prune_stale_pending(&m, m.items.clone(), now());
        assert!(errors.is_empty());
        assert_eq!(*m.deleted.lock().unwrap(), vec!["pending_old".to_string()]);
        let ids: Vec<&str> = kept.iter().map(|s| s.id.as_str()).collect();
        assert_eq!(
            ids,
            [
                "active_old",
                "pending_fresh",
                "pending_unknown_age",
                "expired_old"
            ]
        );
    }

    #[test]
    fn prune_failure_is_reported_and_the_stale_row_is_still_hidden() {
        let m = mock(true);
        let (kept, errors) = prune_stale_pending(&m, m.items.clone(), now());
        assert!(!kept.iter().any(|s| s.id == "pending_old"));
        assert_eq!(errors.len(), 1);
        assert!(
            errors[0].contains("pending_old") && errors[0].contains("HTTP 500"),
            "{errors:?}"
        );
    }

    #[test]
    fn cancel_pending_deletes_pending_only() {
        let m = mock(false);
        cancel_pending(&m, "pending_fresh").unwrap();
        assert_eq!(
            *m.deleted.lock().unwrap(),
            vec!["pending_fresh".to_string()]
        );
        let err = cancel_pending(&m, "active_old").unwrap_err();
        assert!(err.contains("not a pending sign-in"), "{err}");
        cancel_pending(&m, "already_gone").unwrap();
        assert_eq!(m.deleted.lock().unwrap().len(), 1);
        assert!(cancel_pending(&mock(true), "pending_fresh")
            .unwrap_err()
            .contains("HTTP 500"));
    }
}
