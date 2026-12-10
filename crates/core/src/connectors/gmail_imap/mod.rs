//! Provider `imap`: Gmail over IMAP + SMTP with a Google app password. No API key, no server, no Google Cloud
//! registration. Gmail-only on purpose (it relies on X-GM-MSGID, X-GM-THRID, X-GM-LABELS and X-GM-RAW).
//!
//! `execute_tool("gmail", slug, ..)` implements the `GMAIL_*` slugs `scout_mail.rs` uses and returns the JSON shapes it parses.
//! Gmail API ids are the lowercase hex of X-GM-MSGID / X-GM-THRID. Accounts: `<root>/connectors/imap-accounts.json`
//! (no secrets); app passwords live in the secret store under `imap.app_password.<email>`.
//! Credential JSON for `set_credential`: `{"email":"you@gmail.com","appPassword":"abcd efgh ijkl mnop"}`.
pub(crate) mod compose;
#[cfg(test)]
mod fake;
mod imap_client;
pub(crate) mod mime;
mod ops;
mod pool;
#[cfg(test)]
mod tests;
mod wire;

use super::types::*;
use crate::google::store::SecretStore;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{
    collections::HashMap,
    path::{Path, PathBuf},
    sync::{Arc, Mutex},
    time::{Duration, Instant},
};
use wire::WireFactory;

const ID: &str = "imap";
const TOOLKIT: &str = "gmail";
const SECRET_PREFIX: &str = "imap.app_password.";
const LOGIN_CACHE: Duration = Duration::from_secs(5 * 60);
#[cfg(all(not(test), target_os = "macos"))]
const KEYCHAIN_SERVICE: &str = "com.scout.connectors";

static ACCOUNTS_LOCK: Mutex<()> = Mutex::new(());
/// `<root>|<connection id>` -> when the last successful login check happened (so status polling does not log in every time).
static LOGIN_OK: Mutex<Option<HashMap<String, Instant>>> = Mutex::new(None);

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Account {
    id: String,
    email: String,
    added_at: String,
}

#[derive(Default, Serialize, Deserialize)]
struct AccountsFile {
    accounts: Vec<Account>,
}

/// `imap-` + the first 12 hex chars of sha256(lowercased email).
pub fn connection_id(email: &str) -> String {
    let d = Sha256::digest(email.trim().to_lowercase().as_bytes());
    let hex: String = d.iter().map(|b| format!("{b:02x}")).collect();
    format!("imap-{}", &hex[..12])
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

fn log_failure(op: &str, error: &str) {
    eprintln!(
        "{}",
        json!({"event": "connectors.failed", "op": op, "provider": ID, "error": error})
    );
}

pub struct GmailImap {
    root: PathBuf,
    store: Arc<dyn SecretStore>,
    factory: Arc<dyn WireFactory>,
    /// Logged-in sessions, shared by every connector instance of this root.
    pool: Arc<pool::Pool>,
}

impl GmailImap {
    pub fn new(root: &Path) -> Self {
        Self::with_parts(
            root,
            default_store(root),
            Arc::new(imap_client::RealFactory),
        )
    }
    fn with_parts(root: &Path, store: Arc<dyn SecretStore>, factory: Arc<dyn WireFactory>) -> Self {
        Self::with_pool(root, store, factory, pool::for_root(root))
    }
    fn with_pool(
        root: &Path,
        store: Arc<dyn SecretStore>,
        factory: Arc<dyn WireFactory>,
        pool: Arc<pool::Pool>,
    ) -> Self {
        ops::sweep_attachment_dirs(ops::ATTACHMENT_MAX_AGE);
        GmailImap {
            root: root.to_path_buf(),
            store,
            factory,
            pool,
        }
    }

    fn accounts_path(&self) -> PathBuf {
        self.root.join("connectors").join("imap-accounts.json")
    }
    fn read_accounts(&self) -> Result<Vec<Account>> {
        let path = self.accounts_path();
        match std::fs::read_to_string(&path) {
            Ok(t) => serde_json::from_str::<AccountsFile>(&t)
                .map(|f| f.accounts)
                .map_err(|e| format!("imap: {} is not valid: {e}", path.display())),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(vec![]),
            Err(e) => Err(format!("imap: cannot read {}: {e}", path.display())),
        }
    }
    fn write_accounts(&self, accounts: Vec<Account>) -> Result<()> {
        let path = self.accounts_path();
        if accounts.is_empty() {
            return match std::fs::remove_file(&path) {
                Ok(()) => Ok(()),
                Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(()),
                Err(e) => Err(format!("imap: cannot remove {}: {e}", path.display())),
            };
        }
        std::fs::create_dir_all(path.parent().unwrap_or(Path::new("."))).map_err(|e| {
            format!(
                "imap: cannot create {}: {e}",
                self.root.join("connectors").display()
            )
        })?;
        let tmp = path.with_extension("json.tmp");
        let body = serde_json::to_vec_pretty(&AccountsFile { accounts })
            .map_err(|e| format!("imap: cannot encode accounts: {e}"))?;
        std::fs::write(&tmp, body)
            .and_then(|_| std::fs::rename(&tmp, &path))
            .map_err(|e| format!("imap: cannot write {}: {e}", path.display()))
    }

    fn secret_name(email: &str) -> String {
        format!("{SECRET_PREFIX}{email}")
    }
    fn password(&self, email: &str) -> Result<String> {
        self.store
            .get(&Self::secret_name(email))
            .map_err(|e| format!("imap: cannot read the app password of {email} from the {} store: {e}", self.store.kind()))?
            .ok_or_else(|| format!("imap: no app password is stored for {email}; add the account again in Settings, Connections"))
    }

    fn cache_key(&self, id: &str) -> String {
        format!("{}|{id}", self.root.display())
    }
    fn cache_set(&self, id: &str, ok: bool) {
        let mut g = LOGIN_OK.lock().unwrap_or_else(|e| e.into_inner());
        let map = g.get_or_insert_with(HashMap::new);
        if ok {
            map.insert(self.cache_key(id), Instant::now());
        } else {
            map.remove(&self.cache_key(id));
        }
    }
    fn cache_fresh(&self, id: &str) -> bool {
        let g = LOGIN_OK.lock().unwrap_or_else(|e| e.into_inner());
        g.as_ref()
            .and_then(|m| m.get(&self.cache_key(id)))
            .is_some_and(|t| t.elapsed() < LOGIN_CACHE)
    }

    /// A real login (the session is dropped, which logs out).
    fn login_check(&self, email: &str, password: &str) -> Result<()> {
        self.factory.open(email, password).map(|_| ())
    }
}

fn hint_for(error: &str) -> &'static str {
    let l = error.to_ascii_lowercase();
    if l.contains("application-specific password")
        || l.contains("invalid credentials")
        || l.contains("authenticationfailed")
        || l.contains("username and password not accepted")
        || l.contains("web login required")
    {
        "\nHint: Gmail needs a Google app password, not your normal password. Turn on 2-Step Verification, create an app password at https://myaccount.google.com/apppasswords, and paste the 16 characters. IMAP must also be enabled in Gmail settings (Forwarding and POP/IMAP)."
    } else {
        ""
    }
}

fn parse_credential(value: &str) -> Result<(String, String)> {
    let v: Value = serde_json::from_str(value)
        .map_err(|e| format!("imap: the credential must be JSON like {{\"email\":\"you@gmail.com\",\"appPassword\":\"abcd efgh ijkl mnop\"}}: {e}"))?;
    let email = v["email"]
        .as_str()
        .map(|s| s.trim().to_lowercase())
        .filter(|s| !s.is_empty())
        .ok_or("imap: the credential is missing the \"email\" field")?;
    if !email.contains('@') || email.contains(char::is_whitespace) {
        return Err(format!("imap: \"email\" {email:?} is not an email address"));
    }
    let password: String = v["appPassword"]
        .as_str()
        .unwrap_or("")
        .chars()
        .filter(|c| !c.is_whitespace())
        .collect();
    if password.is_empty() {
        return Err("imap: the credential is missing the \"appPassword\" field".into());
    }
    Ok((email, password))
}

impl ServiceConnector for GmailImap {
    fn id(&self) -> &'static str {
        ID
    }

    fn configured(&self) -> bool {
        self.read_accounts().map(|a| !a.is_empty()).unwrap_or(false)
    }

    fn set_credential(&self, value: Option<&str>) -> Result<()> {
        let _g = ACCOUNTS_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        let Some(value) = value else {
            let accounts = self.read_accounts()?;
            for a in &accounts {
                self.store
                    .delete(&Self::secret_name(&a.email))
                    .map_err(|e| {
                        format!("imap: cannot delete the app password of {}: {e}", a.email)
                    })?;
                self.cache_set(&a.id, false);
                self.pool.invalidate(&a.email);
            }
            return self.write_accounts(vec![]);
        };
        let (email, password) = parse_credential(value)?;
        self.login_check(&email, &password).map_err(|e| {
            log_failure("set_credential", &e);
            format!("{e}{}", hint_for(&e))
        })?;
        self.store
            .set(&Self::secret_name(&email), &password)
            .map_err(|e| {
                format!(
                    "imap: cannot store the app password in the {} store: {e}",
                    self.store.kind()
                )
            })?;
        // A changed password must not keep serving from sessions logged in with the old one.
        self.pool.invalidate(&email);
        let id = connection_id(&email);
        let mut accounts = self.read_accounts()?;
        if !accounts.iter().any(|a| a.id == id) {
            accounts.push(Account {
                id: id.clone(),
                email,
                added_at: chrono::Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Secs, true),
            });
            self.write_accounts(accounts)?;
        }
        self.cache_set(&id, true);
        Ok(())
    }

    fn verify(&self) -> Result<()> {
        if self.read_accounts()?.is_empty() {
            return Err(
                "imap: no Gmail account added; add one with an email and a Google app password"
                    .into(),
            );
        }
        Ok(())
    }

    fn toolkits(&self) -> Vec<ToolkitInfo> {
        vec![ToolkitInfo {
            slug: TOOLKIT.into(),
            label: "Gmail".into(),
            kinds: vec!["email".into()],
        }]
    }

    fn list(&self) -> Result<Vec<ConnectedService>> {
        let mut out = vec![];
        for a in self.read_accounts()? {
            let check = if self.cache_fresh(&a.id) {
                Ok(())
            } else {
                let r = self
                    .password(&a.email)
                    .and_then(|p| self.login_check(&a.email, &p));
                self.cache_set(&a.id, r.is_ok());
                r
            };
            let (status, last_error) = match check {
                Ok(()) => (ServiceStatus::Active, None),
                Err(e) => {
                    log_failure("list", &format!("{}: {e}", a.email));
                    (ServiceStatus::Failed, Some(format!("{e}{}", hint_for(&e))))
                }
            };
            out.push(ConnectedService {
                id: a.id,
                provider: ID.into(),
                toolkit: TOOLKIT.into(),
                label: "Gmail".into(),
                account: Some(a.email),
                status,
                connected_at: Some(a.added_at),
                last_error,
            });
        }
        Ok(out)
    }

    fn connect(&self, toolkit: &str) -> Result<ConnectLink> {
        Err(format!("imap: {toolkit} accounts are not connected through a sign-in link. Add a Gmail account with its email address and a Google app password (Settings, Connections)."))
    }

    fn disconnect(&self, id: &str) -> Result<()> {
        let _g = ACCOUNTS_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        let mut accounts = self.read_accounts()?;
        let Some(pos) = accounts.iter().position(|a| a.id == id) else {
            return Err(format!("imap: there is no account with connection id {id}"));
        };
        let a = accounts.remove(pos);
        self.store
            .delete(&Self::secret_name(&a.email))
            .map_err(|e| format!("imap: cannot delete the app password of {}: {e}", a.email))?;
        self.cache_set(&a.id, false);
        self.pool.invalidate(&a.email);
        self.write_accounts(accounts)
    }

    fn mcp_server(&self, _access: ToolAccess) -> Result<Option<McpServerSpec>> {
        Ok(None)
    }

    fn is_write_tool(&self, tool_name: &str) -> bool {
        super::composio::is_write_tool_name(tool_name)
    }

    fn secrets(&self) -> Result<Vec<String>> {
        self.read_accounts()?
            .iter()
            .map(|a| self.password(&a.email))
            .collect()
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
        if toolkit != TOOLKIT {
            return Err(fail(format!(
                "imap: toolkit {toolkit:?} is not supported by the imap provider (tool {slug}); it only implements gmail"
            )));
        }
        if !ops::SLUGS.contains(&slug) {
            return Err(fail(format!(
                "imap: {slug} is not supported by the imap provider (gmail toolkit)"
            )));
        }
        let accounts = self.read_accounts().map_err(fail)?;
        let account = match connected_account_id {
            Some(id) => accounts.iter().find(|a| a.id == id).ok_or_else(|| {
                fail(format!("imap: there is no account with connection id {id}"))
            })?,
            None => accounts
                .first()
                .ok_or_else(|| fail("imap: no Gmail account is added".into()))?,
        };
        let password = self.password(&account.email).map_err(fail)?;
        let (email, factory, pool, slug_owned) = (
            account.email.clone(),
            self.factory.clone(),
            self.pool.clone(),
            slug.to_owned(),
        );
        crate::google::off_runtime(move || {
            let mut lease = pool
                .checkout(factory.as_ref(), &email, &password)
                .inspect_err(|e| log_failure(&slug_owned, e))?;
            let r = {
                let s = lease.session();
                let mut session = ops::Session::new(s.wire.as_mut(), &email, factory.retry_delay());
                session.boxes = s.boxes.take();
                let r = session.dispatch(&slug_owned, &arguments);
                s.boxes = session.boxes.take();
                r
            };
            // Any error means the session may be out of sync (timeout, limit, BYE, half-read response): it is dropped.
            lease.finish(r.is_ok());
            r
        })
    }

    fn upload_file(&self, toolkit: &str, tool: &str, path: &Path) -> Result<(String, String)> {
        if toolkit != TOOLKIT {
            return Err(format!("imap: toolkit {toolkit:?} is not supported by the imap provider (upload for {tool})"));
        }
        ops::upload(path).inspect_err(|e| log_failure("upload_file", e))
    }
}
