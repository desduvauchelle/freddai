//! Provider `google`: Scout's own mail pipeline served by the Gmail REST API with the accounts and tokens of the direct
//! Google sign-in (`crate::google`: OAuth client id in Settings, "Sign in with Google", tokens in the Keychain). No Composio,
//! no app password. Gmail-only here (calendar and drive stay agent tools of the `freddai` MCP server).
//!
//! `execute_tool("gmail", slug, ..)` implements the `GMAIL_*` slugs `scout_mail.rs` uses and returns the JSON shapes it parses
//! (see `ops.rs`). Service id of an account: `google-` + the first 12 hex chars of sha256(lowercased email).
//! Every failure is an `Err` starting with `google:` plus a structured `connectors.failed` line on stderr; nothing falls back.
mod ops;
#[cfg(test)]
mod tests;

use super::types::*;
use crate::google::{self, store, AccountStatus, Context, Service};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::path::Path;

const ID: &str = "google";
const TOOLKIT: &str = "gmail";

/// `google-` + the first 12 hex chars of sha256(lowercased email): safe inside `svc-<id>` source ids and file names.
pub fn connection_id(email: &str) -> String {
    let d = Sha256::digest(email.trim().to_lowercase().as_bytes());
    let hex: String = d.iter().map(|b| format!("{b:02x}")).collect();
    format!("google-{}", &hex[..12])
}

fn log_failure(op: &str, account: Option<&str>, error: &str) {
    eprintln!(
        "{}",
        json!({"event": "connectors.failed", "op": op, "provider": ID, "account": account, "error": error})
    );
}

pub struct GoogleDirect {
    ctx: Context,
}

impl GoogleDirect {
    pub fn new(root: &Path) -> Self {
        GoogleDirect {
            ctx: Context::production(root),
        }
    }
    #[cfg(test)]
    fn with_context(ctx: Context) -> Self {
        GoogleDirect { ctx }
    }

    /// Connected Google accounts that granted Gmail.
    fn gmail_accounts(&self) -> Result<Vec<store::Account>> {
        Ok(google::list_accounts(&self.ctx.root)?
            .into_iter()
            .filter(|a| a.services.contains(&Service::Gmail))
            .collect())
    }

    fn pick(&self, connected_account_id: Option<&str>) -> Result<store::Account> {
        let accounts = self.gmail_accounts()?;
        match connected_account_id {
            Some(id) => accounts.into_iter().find(|a| connection_id(&a.email) == id).ok_or_else(|| {
                format!("google: there is no Gmail-enabled Google account with connection id {id}; connect it with \"Sign in with Google\" in Settings")
            }),
            None => accounts
                .into_iter()
                .next()
                .ok_or_else(|| "google: no Google account with Gmail access is connected; use \"Sign in with Google\" in Settings".into()),
        }
    }
}

impl ServiceConnector for GoogleDirect {
    fn id(&self) -> &'static str {
        ID
    }

    /// An OAuth client id is saved (accounts are separate: see `list`).
    fn configured(&self) -> bool {
        match store::client_id(&self.ctx.root) {
            Ok(id) => id.is_some(),
            Err(e) => {
                log_failure("configured", None, &e);
                false
            }
        }
    }

    fn set_credential(&self, _value: Option<&str>) -> Result<()> {
        Err("google: the Google OAuth client id is set in the Google connection settings (Settings, Google), not as a connector credential.".into())
    }

    fn verify(&self) -> Result<()> {
        if self.configured() {
            Ok(())
        } else {
            Err("google: no Google OAuth client id is saved; add one in the Google connection settings".into())
        }
    }

    fn toolkits(&self) -> Vec<ToolkitInfo> {
        vec![ToolkitInfo {
            slug: TOOLKIT.into(),
            label: "Gmail".into(),
            kinds: vec!["email".into()],
        }]
    }

    /// Reads the account store only (no network). A `needs_reauth` account is `Expired`; an `error` account stays `Active` with its
    /// `last_error`, because only a real request can clear that status (a refresh success resets it) and `Failed` would block every try.
    fn list(&self) -> Result<Vec<ConnectedService>> {
        Ok(self
            .gmail_accounts()?
            .into_iter()
            .map(|a| {
                let status = if a.status == AccountStatus::NeedsReauth {
                    ServiceStatus::Expired
                } else {
                    ServiceStatus::Active
                };
                let last_error = match a.status {
                    AccountStatus::Ok => None,
                    _ => Some(a.last_error.clone().unwrap_or_else(|| {
                        format!("google: account status is {}", a.status.as_str())
                    })),
                };
                ConnectedService {
                    id: connection_id(&a.email),
                    provider: ID.into(),
                    toolkit: TOOLKIT.into(),
                    label: "Gmail".into(),
                    account: Some(a.email),
                    status,
                    connected_at: Some(a.connected_at),
                    last_error,
                }
            })
            .collect())
    }

    fn connect(&self, toolkit: &str) -> Result<ConnectLink> {
        Err(format!(
            "google: {toolkit} accounts are connected with \"Sign in with Google\" in the Google connection settings (not through a connector link)."
        ))
    }

    fn disconnect(&self, id: &str) -> Result<()> {
        let account = self
            .gmail_accounts()?
            .into_iter()
            .find(|a| connection_id(&a.email) == id)
            .ok_or_else(|| format!("google: there is no Google account with connection id {id}"))?;
        let r = google::off_runtime(|| google::oauth::disconnect(&self.ctx, &account.email))
            .map_err(|e| format!("google: {e}"))?;
        if let Some(e) = r["revokeError"].as_str() {
            let msg = format!(
                "google: {} was disconnected here, but Google did not confirm revoking its access: {e}",
                account.email
            );
            log_failure("disconnect", Some(&account.email), &msg);
            return Err(msg);
        }
        Ok(())
    }

    fn mcp_server(&self, _access: ToolAccess) -> Result<Option<McpServerSpec>> {
        Ok(None)
    }

    fn is_write_tool(&self, tool_name: &str) -> bool {
        super::composio::is_write_tool_name(tool_name)
    }

    // `secrets()` stays the empty default: the google module exposes no redaction hook and its tokens never leave the host.

    fn execute_tool(
        &self,
        toolkit: &str,
        slug: &str,
        connected_account_id: Option<&str>,
        arguments: Value,
    ) -> Result<Value> {
        let fail = |account: Option<&str>, e: String| {
            log_failure(slug, account, &e);
            e
        };
        if toolkit != TOOLKIT {
            return Err(fail(
                None,
                format!("google: toolkit {toolkit:?} is not supported by the google provider (tool {slug}); it only implements gmail"),
            ));
        }
        if !ops::SLUGS.contains(&slug) {
            return Err(fail(
                None,
                format!("google: {slug} is not supported by the google provider (gmail toolkit)"),
            ));
        }
        let account = self.pick(connected_account_id).map_err(|e| fail(None, e))?;
        let client = google::GoogleClient::with_context(self.ctx.clone(), &account.email);
        let email = account.email.clone();
        google::off_runtime(|| {
            ops::Api {
                client: &client,
                email: &email,
            }
            .dispatch(slug, &arguments)
        })
        .map_err(|e| fail(Some(&email), format!("google: {slug}: {e}")))
    }

    fn upload_file(&self, toolkit: &str, tool: &str, path: &Path) -> Result<(String, String)> {
        if toolkit != TOOLKIT {
            return Err(format!(
                "google: toolkit {toolkit:?} is not supported by the google provider (upload for {tool})"
            ));
        }
        ops::upload(path).inspect_err(|e| log_failure("upload_file", None, e))
    }
}
