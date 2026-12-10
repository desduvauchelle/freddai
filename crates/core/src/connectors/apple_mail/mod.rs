//! Provider `apple_mail`: Scout reads and acts on mail through the Mail app on macOS by running JavaScript for Automation
//! scripts with `/usr/bin/osascript`. The mail accounts are the ones the user already added in System Settings, Internet
//! Accounts (iCloud, Gmail, Exchange, IMAP, ...); Scout needs no password, key or OAuth, only the one-time macOS Automation
//! permission to control Mail.
//!
//! `execute_tool("gmail", slug, ..)` implements the `GMAIL_*` slugs `scout_mail.rs` uses. Message ids are the first 32 hex chars of
//! sha256(RFC Message-ID); thread ids the same hash of the thread root (see `ids.rs`); a local index (`index.rs`) maps them back.
//! Accounts the user lets Scout use: `<root>/connectors/apple-mail-accounts.json` (no secrets).
//! Credential JSON for `set_credential`: `{"account":"<Mail account id>","enabled":true|false}`.
#[cfg(test)]
mod fake;
mod ids;
mod index;
mod ops;
mod query;
mod roles;
pub(crate) mod runner;
mod scripts;
#[cfg(test)]
mod tests;

use super::types::*;
use runner::ScriptRunner;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::{
    path::{Path, PathBuf},
    sync::{Arc, Mutex},
};

pub(crate) const ID: &str = "apple_mail";
const TOOLKIT: &str = "gmail";
pub const UNSUPPORTED_OS: &str = "Apple Mail is only available on macOS";

static ACCOUNTS_LOCK: Mutex<()> = Mutex::new(());

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Account {
    /// The Mail account id (a UUID string).
    pub id: String,
    pub name: String,
    /// Primary email address, lowercased.
    pub email: String,
    pub enabled_at: String,
}

#[derive(Default, Serialize, Deserialize)]
struct AccountsFile {
    accounts: Vec<Account>,
}

/// One account as Mail reports it.
#[derive(Clone, Debug)]
pub(crate) struct MailAccount {
    pub id: String,
    pub name: String,
    pub email: String,
}

/// `applemail-` + the first 12 hex chars of sha256(Mail account id).
pub fn service_id(mail_account_id: &str) -> String {
    ids::account_service_id(mail_account_id)
}

fn log_failure(op: &str, error: &str) {
    eprintln!(
        "{}",
        json!({"event": "connectors.failed", "op": op, "provider": ID, "error": error})
    );
}

struct Unsupported;
impl ScriptRunner for Unsupported {
    fn run(&self, op: &str, _input: &Value) -> Result<Value> {
        Err(format!("apple_mail: {op}: {UNSUPPORTED_OS}"))
    }
}

pub struct AppleMail {
    root: PathBuf,
    runner: Arc<dyn ScriptRunner>,
    supported: bool,
}

impl AppleMail {
    pub fn new(root: &Path) -> Self {
        if cfg!(target_os = "macos") {
            AppleMail {
                root: root.to_path_buf(),
                runner: Arc::new(runner::Osascript),
                supported: true,
            }
        } else {
            AppleMail {
                root: root.to_path_buf(),
                runner: Arc::new(Unsupported),
                supported: false,
            }
        }
    }

    #[cfg(test)]
    fn with_runner(root: &Path, runner: Arc<dyn ScriptRunner>) -> Self {
        AppleMail {
            root: root.to_path_buf(),
            runner,
            supported: true,
        }
    }

    fn guard(&self, what: &str) -> Result<()> {
        if self.supported {
            Ok(())
        } else {
            Err(format!("apple_mail: {what}: {UNSUPPORTED_OS}"))
        }
    }

    fn accounts_path(&self) -> PathBuf {
        self.root
            .join("connectors")
            .join("apple-mail-accounts.json")
    }

    fn read_accounts(&self) -> Result<Vec<Account>> {
        let path = self.accounts_path();
        match std::fs::read_to_string(&path) {
            Ok(t) => serde_json::from_str::<AccountsFile>(&t)
                .map(|f| f.accounts)
                .map_err(|e| format!("apple_mail: {} is not valid: {e}", path.display())),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(vec![]),
            Err(e) => Err(format!("apple_mail: cannot read {}: {e}", path.display())),
        }
    }

    fn write_accounts(&self, accounts: Vec<Account>) -> Result<()> {
        let path = self.accounts_path();
        if accounts.is_empty() {
            return match std::fs::remove_file(&path) {
                Ok(()) => Ok(()),
                Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(()),
                Err(e) => Err(format!("apple_mail: cannot remove {}: {e}", path.display())),
            };
        }
        std::fs::create_dir_all(path.parent().unwrap_or(Path::new("."))).map_err(|e| {
            format!(
                "apple_mail: cannot create {}: {e}",
                self.root.join("connectors").display()
            )
        })?;
        let tmp = path.with_extension("json.tmp");
        let body = serde_json::to_vec_pretty(&AccountsFile { accounts })
            .map_err(|e| format!("apple_mail: cannot encode accounts: {e}"))?;
        std::fs::write(&tmp, body)
            .and_then(|_| std::fs::rename(&tmp, &path))
            .map_err(|e| format!("apple_mail: cannot write {}: {e}", path.display()))
    }

    /// Every enabled account of Mail (osascript; may prompt for the Automation permission the first time).
    pub(crate) fn mail_accounts(&self) -> Result<Vec<MailAccount>> {
        self.guard("accounts")?;
        let data = self.runner.run("accounts", &json!({}))?;
        let list = data["accounts"]
            .as_array()
            .ok_or("apple_mail: accounts: the script returned no accounts list")?;
        Ok(list
            .iter()
            .filter(|a| a["enabled"].as_bool().unwrap_or(false))
            .filter_map(|a| {
                let id = a["id"].as_str()?.to_owned();
                let email = a["emails"]
                    .as_array()
                    .and_then(|e| {
                        e.iter()
                            .filter_map(Value::as_str)
                            .map(|s| s.trim().to_lowercase())
                            .find(|s| s.contains('@'))
                    })
                    .unwrap_or_default();
                Some(MailAccount {
                    id,
                    name: a["name"].as_str().unwrap_or("").to_owned(),
                    email,
                })
            })
            .collect())
    }

    /// Host command `connectors_apple_mail_accounts`: `{accounts:[{id, name, email, enabled}]}`. `enabled` = Scout uses it.
    pub fn accounts_json(&self) -> Result<Value> {
        let mail = self
            .mail_accounts()
            .inspect_err(|e| log_failure("accounts", e))?;
        let ours = self.read_accounts()?;
        Ok(
            json!({"accounts": mail.iter().map(|a| json!({"id": a.id, "name": a.name, "email": a.email, "enabled": ours.iter().any(|o| o.id == a.id)})).collect::<Vec<_>>()}),
        )
    }

    fn index(&self) -> index::Index {
        index::Index::at(&self.root)
    }
}

fn parse_credential(value: &str) -> Result<(String, bool)> {
    let v: Value = serde_json::from_str(value)
        .map_err(|e| format!("apple_mail: the credential must be JSON like {{\"account\":\"<Mail account id>\",\"enabled\":true}}: {e}"))?;
    let id = v["account"]
        .as_str()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .ok_or(
            "apple_mail: the credential is missing the \"account\" field (the Mail account id)",
        )?;
    let enabled = v["enabled"]
        .as_bool()
        .ok_or("apple_mail: the credential needs \"enabled\": true or false")?;
    Ok((id.to_owned(), enabled))
}

impl ServiceConnector for AppleMail {
    fn id(&self) -> &'static str {
        ID
    }

    fn configured(&self) -> bool {
        self.supported && self.read_accounts().map(|a| !a.is_empty()).unwrap_or(false)
    }

    fn set_credential(&self, value: Option<&str>) -> Result<()> {
        self.guard("set_credential")?;
        let _g = ACCOUNTS_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        let Some(value) = value else {
            for a in self.read_accounts()? {
                self.index().forget_account(&a.id)?;
            }
            return self.write_accounts(vec![]);
        };
        let (id, enabled) = parse_credential(value)?;
        let mut accounts = self.read_accounts()?;
        if !enabled {
            if let Some(pos) = accounts.iter().position(|a| a.id == id) {
                accounts.remove(pos);
                self.index().forget_account(&id)?;
                return self.write_accounts(accounts);
            }
            // Not enabled in Scout: fine if Mail knows it, an error if it does not.
            let known = self
                .mail_accounts()
                .inspect_err(|e| log_failure("set_credential", e))?;
            return if known.iter().any(|a| a.id == id) {
                Ok(())
            } else {
                Err(format!(
                    "apple_mail: {id:?} is not one of the accounts in Mail"
                ))
            };
        }
        let found = self
            .mail_accounts()
            .inspect_err(|e| log_failure("set_credential", e))?
            .into_iter()
            .find(|a| a.id == id)
            .ok_or_else(|| {
                format!("apple_mail: {id:?} is not one of the enabled accounts in Mail")
            })?;
        if found.email.is_empty() {
            return Err(format!(
                "apple_mail: the Mail account {:?} has no email address, so Scout cannot use it",
                found.name
            ));
        }
        let enabled_at = accounts
            .iter()
            .find(|a| a.id == id)
            .map(|a| a.enabled_at.clone())
            .unwrap_or_else(|| {
                chrono::Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Secs, true)
            });
        accounts.retain(|a| a.id != id);
        accounts.push(Account {
            id,
            name: found.name,
            email: found.email,
            enabled_at,
        });
        self.write_accounts(accounts)
    }

    fn verify(&self) -> Result<()> {
        self.guard("verify")?;
        if self.read_accounts()?.is_empty() {
            return Err("apple_mail: no Mail account is enabled for Scout; choose one in Settings, Connections".into());
        }
        Ok(())
    }

    fn toolkits(&self) -> Vec<ToolkitInfo> {
        vec![ToolkitInfo {
            slug: TOOLKIT.into(),
            label: "Apple Mail".into(),
            kinds: vec!["email".into()],
        }]
    }

    fn list(&self) -> Result<Vec<ConnectedService>> {
        self.guard("list")?;
        Ok(self
            .read_accounts()?
            .into_iter()
            .map(|a| ConnectedService {
                id: service_id(&a.id),
                provider: ID.into(),
                toolkit: TOOLKIT.into(),
                label: "Apple Mail".into(),
                account: Some(a.email),
                status: ServiceStatus::Active,
                connected_at: Some(a.enabled_at),
                last_error: None,
            })
            .collect())
    }

    fn connect(&self, toolkit: &str) -> Result<ConnectLink> {
        Err(format!("apple_mail: {toolkit} accounts are not connected through a sign-in link. Choose which of the accounts already in Mail Scout may use from the Mail accounts list (Settings, Connections)."))
    }

    fn disconnect(&self, service_id_: &str) -> Result<()> {
        self.guard("disconnect")?;
        let _g = ACCOUNTS_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        let mut accounts = self.read_accounts()?;
        let Some(pos) = accounts
            .iter()
            .position(|a| service_id(&a.id) == service_id_)
        else {
            return Err(format!(
                "apple_mail: there is no account with connection id {service_id_}"
            ));
        };
        let a = accounts.remove(pos);
        self.index().forget_account(&a.id)?;
        self.write_accounts(accounts)
    }

    fn mcp_server(&self, _access: ToolAccess) -> Result<Option<McpServerSpec>> {
        Ok(None)
    }

    fn is_write_tool(&self, tool_name: &str) -> bool {
        super::composio::is_write_tool_name(tool_name)
    }

    fn secrets(&self) -> Result<Vec<String>> {
        Ok(vec![])
    }

    fn execute_tool(
        &self,
        toolkit: &str,
        slug: &str,
        connected_account_id: Option<&str>,
        arguments: Value,
    ) -> Result<Value> {
        let fail = |e: String| {
            log_failure(slug, &e);
            e
        };
        self.guard(slug).map_err(fail)?;
        if toolkit != TOOLKIT {
            return Err(fail(format!(
                "apple_mail: toolkit {toolkit:?} is not supported by the apple_mail provider (tool {slug}); it only implements gmail"
            )));
        }
        if !ops::SLUGS.contains(&slug) {
            return Err(fail(format!(
                "apple_mail: {slug} is not supported by the apple_mail provider (gmail toolkit)"
            )));
        }
        let accounts = self.read_accounts().map_err(fail)?;
        let account = match connected_account_id {
            Some(id) => accounts
                .iter()
                .find(|a| service_id(&a.id) == id)
                .ok_or_else(|| {
                    fail(format!(
                        "apple_mail: there is no account with connection id {id}"
                    ))
                })?,
            None => accounts
                .first()
                .ok_or_else(|| fail("apple_mail: no Mail account is enabled for Scout".into()))?,
        };
        let (account, runner, root, slug_owned) = (
            account.clone(),
            self.runner.clone(),
            self.root.clone(),
            slug.to_owned(),
        );
        crate::google::off_runtime(move || {
            ops::Session::new(runner.as_ref(), &root, &account).dispatch(&slug_owned, &arguments)
        })
    }

    fn upload_file(&self, toolkit: &str, tool: &str, path: &Path) -> Result<(String, String)> {
        self.guard("upload_file")?;
        if toolkit != TOOLKIT {
            return Err(format!(
                "apple_mail: toolkit {toolkit:?} is not supported by the apple_mail provider (upload for {tool})"
            ));
        }
        ops::upload(path).inspect_err(|e| log_failure("upload_file", e))
    }
}
