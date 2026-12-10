//! Host mail operations on a Gmail account connected through the `services` connector
//! (`docs/scout-mail-actions.md`). Scout's write steps on such a mailbox run here, in the host,
//! never in the agent: every call names the account by email, resolves its connected account
//! through the active connector, validates Gmail ids, and returns structured evidence.
//! Failures are errors with the provider text; nothing falls back or retries silently.
use crate::connectors::{self, ServiceConnector, ServiceStatus};
use serde_json::{json, Value};
use std::{path::Path, sync::Arc, time::Duration};
type ModifyOutcome = (Vec<String>, Vec<(String, String)>);

type R<T> = Result<T, String>;

const TOOLKIT: &str = "gmail";
const HTTP_TIMEOUT: Duration = Duration::from_secs(15);
const MAX_IDS: usize = 100;

#[cfg(test)]
thread_local! {
    /// Per-thread connector override for tests (the real one talks to the provider).
    pub(crate) static TEST_CONNECTOR: std::cell::RefCell<Option<Arc<dyn ServiceConnector>>> = const { std::cell::RefCell::new(None) };
}

pub(crate) fn connector(root: &Path) -> R<Option<Arc<dyn ServiceConnector>>> {
    #[cfg(test)]
    if let Some(c) = TEST_CONNECTOR.with(|c| c.borrow().clone()) {
        return Ok(Some(c));
    }
    Ok(connectors::try_active(root)?.map(Arc::from))
}

/// Active services-connected Gmail accounts as `(lower-cased email, connected account id)`.
/// No connector, or one without a credential, is an empty list; a failing `list()` is an error.
pub fn gmail_accounts(root: &Path) -> R<Vec<(String, String)>> {
    let Some(c) = connector(root)? else {
        return Ok(vec![]);
    };
    if !c.configured() {
        return Ok(vec![]);
    }
    let list = c
        .list()
        .map_err(|e| format!("Cannot list connected services: {e}"))?;
    Ok(list
        .into_iter()
        .filter(|s| s.toolkit == TOOLKIT && s.status == ServiceStatus::Active)
        .filter_map(|s| s.account.map(|a| (a.trim().to_lowercase(), s.id)))
        .filter(|(a, _)| !a.is_empty())
        .collect())
}

pub(crate) struct Mailbox {
    pub(crate) connector: Arc<dyn ServiceConnector>,
    account_id: String,
}
impl Mailbox {
    fn open(root: &Path, account: &str) -> R<Self> {
        let want = account.trim().to_lowercase();
        let c = connector(root)?.ok_or(
            "Service connectors are turned off; cannot act on a services-connected mailbox",
        )?;
        let list = c
            .list()
            .map_err(|e| format!("Cannot list connected services: {e}"))?;
        let id = list
            .into_iter()
            .find(|s| {
                s.toolkit == TOOLKIT
                    && s.status == ServiceStatus::Active
                    && s.account.as_deref().map(|a| a.trim().to_lowercase()) == Some(want.clone())
            })
            .map(|s| s.id)
            .ok_or_else(|| {
                format!("{want} is not an active Gmail account in Connected services")
            })?;
        Ok(Mailbox {
            connector: c,
            account_id: id,
        })
    }
    pub(crate) fn call(&self, slug: &str, args: Value) -> R<Value> {
        self.connector
            .execute_tool(TOOLKIT, slug, Some(&self.account_id), args)
    }
}

pub(crate) fn is_hex_id(s: &str) -> bool {
    !s.is_empty() && s.len() <= 32 && s.chars().all(|c| c.is_ascii_hexdigit())
}
fn check_ids(field: &str, ids: &[String]) -> R<()> {
    if ids.is_empty() {
        return Err(format!(
            "{field}: at least one Gmail message id is required"
        ));
    }
    if ids.len() > MAX_IDS {
        return Err(format!("{field}: at most {MAX_IDS} message ids per step"));
    }
    if let Some(bad) = ids.iter().find(|i| !is_hex_id(i)) {
        return Err(format!("{field}: {bad:?} is not a Gmail id (hex)"));
    }
    Ok(())
}

/// Most per-message provider calls in flight at once.
const MAX_PARALLEL: usize = 6;

/// Runs `f` for every id with at most `MAX_PARALLEL` calls in flight (the calls block). Every id is attempted: a failure never
/// stops the others. Results come back in the order of `ids`.
fn each_parallel<F>(ids: &[String], f: F) -> Vec<(String, R<()>)>
where
    F: Fn(&str) -> R<()> + Sync,
{
    use std::sync::atomic::{AtomicUsize, Ordering};
    let next = AtomicUsize::new(0);
    let out = std::sync::Mutex::new(Vec::<(usize, R<()>)>::with_capacity(ids.len()));
    std::thread::scope(|s| {
        for _ in 0..MAX_PARALLEL.min(ids.len()) {
            s.spawn(|| loop {
                let n = next.fetch_add(1, Ordering::SeqCst);
                let Some(id) = ids.get(n) else { break };
                let r = f(id);
                out.lock().unwrap_or_else(|e| e.into_inner()).push((n, r));
            });
        }
    });
    let mut v = out.into_inner().unwrap_or_else(|e| e.into_inner());
    v.sort_by_key(|(n, _)| *n);
    v.into_iter().map(|(n, r)| (ids[n].clone(), r)).collect()
}

/// Per message results of one label change: `(archived ids, failed (id, error))`. Names the structured event on any failure.
fn per_message(
    event: &str,
    account: &str,
    ids: &[String],
    call: impl Fn(&str) -> R<()> + Sync,
) -> (Vec<String>, Vec<(String, String)>) {
    let mut ok = Vec::new();
    let mut failed = Vec::new();
    for (id, r) in each_parallel(ids, call) {
        match r {
            Ok(()) => ok.push(id),
            Err(e) => failed.push((id, e)),
        }
    }
    if !failed.is_empty() {
        crate::scout_log::event(
            &json!({"event": event, "account": account, "requested": ids.len(), "succeeded": ok.len(), "failed": failed.len(), "first_error": failed[0].1}),
        );
    }
    (ok, failed)
}

/// Per message `GMAIL_ADD_LABEL_TO_EMAIL` (the verified tool), at most `MAX_PARALLEL` at a time. Every message is attempted.
fn modify_each(
    root: &Path,
    account: &str,
    ids: &[String],
    add: &[String],
    remove: &[String],
) -> R<ModifyOutcome> {
    check_ids("message_ids", ids)?;
    let mb = Mailbox::open(root, account)?;
    Ok(per_message(
        "scout.mail.modify_failed",
        account,
        ids,
        |id| {
            mb.call(
                "GMAIL_ADD_LABEL_TO_EMAIL",
                json!({"message_id": id, "add_label_ids": add, "remove_label_ids": remove}),
            )
            .map(|_| ())
        },
    ))
}
fn partial_error(ids: &[String], ok: &[String], failed: &[(String, String)]) -> String {
    let (id, e) = &failed[0];
    format!(
        "{} of {} messages failed ({} already changed); first: message {id}: {e}",
        failed.len(),
        ids.len(),
        ok.len()
    )
}
/// Strict form: any failure is an error that says how many messages were already changed (the others were still attempted).
fn modify(root: &Path, account: &str, ids: &[String], add: &[String], remove: &[String]) -> R<()> {
    let (ok, failed) = modify_each(root, account, ids, add, remove)?;
    if failed.is_empty() {
        Ok(())
    } else {
        Err(partial_error(ids, &ok, &failed))
    }
}

pub fn archive(root: &Path, account: &str, message_ids: &[String]) -> R<Value> {
    modify(root, account, message_ids, &[], &["INBOX".into()])?;
    Ok(json!({"message_ids": message_ids, "removed_labels": ["INBOX"]}))
}
/// Like `archive`, but a partial failure is a result, not an error: `archived` lists the ids that left the inbox and
/// `failed` carries `{id, error}` for the rest, so the caller can put exactly those back. Validation and account errors stay errors.
pub fn archive_each(root: &Path, account: &str, message_ids: &[String]) -> R<Value> {
    let (ok, failed) = modify_each(root, account, message_ids, &[], &["INBOX".into()])?;
    Ok(
        json!({"message_ids": message_ids, "removed_labels": ["INBOX"], "archived": ok, "failed": failed.iter().map(|(id, e)| json!({"id": id, "error": e})).collect::<Vec<_>>()}),
    )
}
pub fn restore(root: &Path, account: &str, message_ids: &[String]) -> R<Value> {
    modify(root, account, message_ids, &["INBOX".into()], &[])?;
    Ok(json!({"message_ids": message_ids, "added_labels": ["INBOX"]}))
}
/// Per message `GMAIL_MOVE_TO_TRASH` (recoverable Trash, never a permanent delete) or its inverse
/// `GMAIL_UNTRASH_MESSAGE`. Both slugs were verified against the provider's tool catalogue. Stops at the first
/// failure and says which messages were already changed.
fn trash_each(root: &Path, account: &str, ids: &[String], slug: &str) -> R<()> {
    check_ids("message_ids", ids)?;
    let mb = Mailbox::open(root, account)?;
    let (ok, failed) = per_message("scout.mail.trash_failed", account, ids, |id| {
        mb.call(slug, json!({"message_id": id, "user_id": "me"}))
            .map(|_| ())
    });
    if failed.is_empty() {
        Ok(())
    } else {
        Err(partial_error(ids, &ok, &failed))
    }
}
/// Moves the messages to Gmail's Trash. Not a permanent delete: Trash keeps them for 30 days and `untrash` restores them.
pub fn trash(root: &Path, account: &str, message_ids: &[String]) -> R<Value> {
    trash_each(root, account, message_ids, "GMAIL_MOVE_TO_TRASH")?;
    Ok(json!({"message_ids": message_ids, "trashed": true}))
}
/// Undo of `trash`.
pub fn untrash(root: &Path, account: &str, message_ids: &[String]) -> R<Value> {
    trash_each(root, account, message_ids, "GMAIL_UNTRASH_MESSAGE")?;
    Ok(json!({"message_ids": message_ids, "trashed": false}))
}
/// Gmail label id for a display name (case-insensitive) via `GMAIL_LIST_LABELS`; created with
/// `GMAIL_CREATE_LABEL` when missing. Returns `(label_id, created)`.
fn resolve_label(mb: &Mailbox, name: &str) -> R<(String, bool)> {
    let data = mb.call("GMAIL_LIST_LABELS", json!({}))?;
    let labels = [&data["labels"], &data["response_data"]["labels"], &data]
        .into_iter()
        .find_map(Value::as_array)
        .ok_or_else(|| {
            format!(
                "GMAIL_LIST_LABELS returned no labels list: {}",
                excerpt(&data)
            )
        })?;
    if let Some(id) = labels
        .iter()
        .find(|l| {
            l["name"]
                .as_str()
                .is_some_and(|n| n.eq_ignore_ascii_case(name))
        })
        .and_then(|l| l["id"].as_str())
    {
        return Ok((id.to_owned(), false));
    }
    let made = mb.call("GMAIL_CREATE_LABEL", json!({"label_name": name}))?;
    let id = [
        &made["id"],
        &made["response_data"]["id"],
        &made["label"]["id"],
    ]
    .into_iter()
    .find_map(Value::as_str)
    .ok_or_else(|| {
        format!(
            "GMAIL_CREATE_LABEL returned no label id: {}",
            excerpt(&made)
        )
    })?;
    Ok((id.to_owned(), true))
}
/// Adds the label named `label` (display name) to the messages.
pub fn label(root: &Path, account: &str, message_ids: &[String], label: &str) -> R<Value> {
    let name = label.trim();
    if name.is_empty() || name.chars().count() > 225 {
        return Err("label: give the Gmail label name (1 to 225 characters)".into());
    }
    check_ids("message_ids", message_ids)?;
    let mb = Mailbox::open(root, account)?;
    let (id, created) = resolve_label(&mb, name)?;
    modify(root, account, message_ids, std::slice::from_ref(&id), &[])?;
    Ok(
        json!({"message_ids": message_ids, "label": name, "label_id": id, "label_created": created, "added_labels": [id]}),
    )
}
/// Removes a label id again (undo of `label`).
pub fn remove_label(
    root: &Path,
    account: &str,
    message_ids: &[String],
    label_id: &str,
) -> R<Value> {
    if label_id.trim().is_empty() {
        return Err("label_id: missing".into());
    }
    modify(root, account, message_ids, &[], &[label_id.to_owned()])?;
    Ok(json!({"message_ids": message_ids, "removed_labels": [label_id]}))
}

/// Draft in the thread (no subject, so Gmail threads it).
pub fn create_draft(root: &Path, account: &str, thread_id: &str, to: &str, body: &str) -> R<Value> {
    if !is_hex_id(thread_id) {
        return Err(format!("thread_id: {thread_id:?} is not a Gmail id (hex)"));
    }
    if !to.contains('@') {
        return Err(format!("to: {to:?} is not an email address"));
    }
    if body.trim().is_empty() {
        return Err("body: cannot be empty".into());
    }
    let mb = Mailbox::open(root, account)?;
    // Composio's draft tool requires a subject. Reply in the thread's own subject when it can be read; "Re:" otherwise.
    let subject = match mb.call(
        "GMAIL_FETCH_MESSAGE_BY_THREAD_ID",
        json!({"thread_id": thread_id, "user_id": "me"}),
    ) {
        Ok(t) => {
            let d = if t["messages"].is_array() {
                &t
            } else {
                &t["response_data"]
            };
            match d["messages"][0]["subject"]
                .as_str()
                .map(str::trim)
                .filter(|x| !x.is_empty())
            {
                Some(x) if x.to_ascii_lowercase().starts_with("re:") => x.to_string(),
                Some(x) => format!("Re: {x}"),
                None => "Re:".to_string(),
            }
        }
        Err(_) => "Re:".to_string(),
    };
    let data = mb.call("GMAIL_CREATE_EMAIL_DRAFT", json!({"thread_id": thread_id, "recipient_email": to, "subject": subject, "body": body, "is_html": false, "include_signature": true}))?;
    let d = if data["id"].is_string() {
        &data
    } else {
        &data["response_data"]
    };
    let draft_id = d["id"].as_str().ok_or_else(|| {
        format!(
            "GMAIL_CREATE_EMAIL_DRAFT returned no draft id: {}",
            excerpt(&data)
        )
    })?;
    let mut out = json!({"draft_id": draft_id, "message_id": d["message"]["id"].as_str()});
    pass_warning(d, &mut out);
    Ok(out)
}
pub fn delete_draft(root: &Path, account: &str, draft_id: &str) -> R<Value> {
    if draft_id.is_empty()
        || draft_id.len() > 64
        || !draft_id
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_')
    {
        return Err(format!("draft_id: {draft_id:?} is not a Gmail draft id"));
    }
    Mailbox::open(root, account)?.call("GMAIL_DELETE_DRAFT", json!({"draft_id": draft_id}))?;
    Ok(json!({"draft_id": draft_id}))
}

// ------------------------------------------------------------------ reading threads, attachments, composing

const MAX_ATTACH_TOTAL: u64 = 25 * 1024 * 1024;
const MAX_DOWNLOAD: usize = 100 * 1024 * 1024;
const MAX_THREAD_PAGES: usize = 50;
const NOT_CONNECTED_HINT: &str =
    "is read through an agent, not a connected service; open it in Gmail to reply.";

/// Opens the mailbox for a read or compose operation. An account that is not a services-connected
/// Gmail account (or no connector at all) gets the "read through an agent" message, a failing
/// connector list stays an error with its own text.
pub(crate) fn open_connected(root: &Path, account: &str) -> R<Mailbox> {
    let want = account.trim().to_lowercase();
    if want.is_empty() || !want.contains('@') {
        return Err(format!("account: {account:?} is not an email address"));
    }
    if !gmail_accounts(root)?.iter().any(|(a, _)| *a == want) {
        return Err(format!("{want} {NOT_CONNECTED_HINT}"));
    }
    Mailbox::open(root, &want)
}

// ------------------------------------------------------------------ identity-verified access for agent tools
//
// The `services` MCP session cannot choose between several Gmail connections, so agents read and draft mail through
// `freddai_mail_read` / `freddai_mail_draft`, which go through ONE connected account id. Before any mail is returned
// or a draft is made, `GMAIL_GET_PROFILE` through that same id must report the requested address.

#[cfg(not(test))]
static VERIFIED: std::sync::LazyLock<std::sync::Mutex<std::collections::HashMap<String, String>>> =
    std::sync::LazyLock::new(Default::default);
#[cfg(test)]
thread_local! {
    static VERIFIED_TEST: std::cell::RefCell<std::collections::HashMap<String, String>> = std::cell::RefCell::new(Default::default());
}
/// Successful verifications by connected account id: the address the provider reported for that connection.
fn verified_get(id: &str) -> Option<String> {
    #[cfg(test)]
    return VERIFIED_TEST.with(|c| c.borrow().get(id).cloned());
    #[cfg(not(test))]
    return VERIFIED
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .get(id)
        .cloned();
}
fn verified_put(id: &str, address: &str) {
    #[cfg(test)]
    VERIFIED_TEST.with(|c| c.borrow_mut().insert(id.to_owned(), address.to_owned()));
    #[cfg(not(test))]
    VERIFIED
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .insert(id.to_owned(), address.to_owned());
}

/// Runs blocking provider calls off the async runtime (the HTTP client panics inside one). Tests carry their connector over.
pub(crate) fn run_off_runtime<T: Send>(f: impl FnOnce() -> T + Send) -> T {
    #[cfg(test)]
    let f = {
        let c = TEST_CONNECTOR.with(|c| c.borrow().clone());
        move || {
            TEST_CONNECTOR.with(|t| *t.borrow_mut() = c);
            f()
        }
    };
    crate::google::off_runtime(f)
}

/// First string under a key named `emailAddress`, searched recursively. The payload nesting is undocumented; a JSON
/// encoded string under `data` (or the whole value) is parsed first.
pub(crate) fn find_email_address(v: &Value) -> Option<String> {
    match v {
        Value::Object(o) => {
            if let Some(s) = o
                .get("emailAddress")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
            {
                return Some(s.to_owned());
            }
            o.iter().find_map(|(k, child)| match child {
                Value::String(s) if k == "data" => serde_json::from_str::<Value>(s)
                    .ok()
                    .and_then(|p| find_email_address(&p)),
                _ => find_email_address(child),
            })
        }
        Value::Array(a) => a.iter().find_map(find_email_address),
        Value::String(s) => serde_json::from_str::<Value>(s)
            .ok()
            .filter(|p| p.is_object())
            .and_then(|p| find_email_address(&p)),
        _ => None,
    }
}

/// What a failed check protects: only the sentence that says nothing was read/created differs.
#[derive(Clone, Copy, PartialEq)]
pub(crate) enum Purpose {
    Read,
    Draft,
}
impl Purpose {
    fn refusal(self, want: &str, actual: &str) -> String {
        match self {
            Purpose::Read => format!("Refusing to read {want}: Connected services returned the mailbox {actual} for that connection. No mail was read."),
            Purpose::Draft => format!("Refusing to draft in {want}: Connected services returned the mailbox {actual} for that connection. No draft was created."),
        }
    }
    fn unverifiable(self, want: &str, reason: &str) -> String {
        match self {
            Purpose::Read => format!("Cannot verify mailbox {want}: {reason}. No mail was read."),
            Purpose::Draft => {
                format!("Cannot verify mailbox {want}: {reason}. No draft was created.")
            }
        }
    }
}

/// Proves connected account `id` is the mailbox `want` (lower-case): `GMAIL_GET_PROFILE` through that same id, compared
/// case-insensitively. Returns the address the provider reported. Successes are cached by connected account id.
pub(crate) fn verify_connection(
    c: &dyn ServiceConnector,
    id: &str,
    want: &str,
    purpose: Purpose,
) -> R<String> {
    let actual = match verified_get(id) {
        Some(a) => a,
        None => {
            let data = c
                .execute_tool(
                    TOOLKIT,
                    "GMAIL_GET_PROFILE",
                    Some(id),
                    json!({"user_id": "me"}),
                )
                .map_err(|e| purpose.unverifiable(want, &e))?;
            let a = find_email_address(&data).ok_or_else(|| {
                purpose.unverifiable(
                    want,
                    &format!(
                        "GMAIL_GET_PROFILE returned no emailAddress: {}",
                        excerpt(&data)
                    ),
                )
            })?;
            verified_put(id, &a);
            a
        }
    };
    if actual.trim().to_lowercase() != want {
        crate::scout_log::event(
            &json!({"event": "mail.identity_mismatch", "requested": want, "actual": actual, "connected_account_id": id}),
        );
        return Err(purpose.refusal(want, &actual));
    }
    Ok(actual)
}

pub(crate) struct VerifiedMailbox {
    pub(crate) mb: Mailbox,
    /// Requested address, lower-cased.
    pub(crate) requested: String,
    /// The address the provider reported for the connection used.
    pub(crate) address: String,
}
impl VerifiedMailbox {
    pub(crate) fn connected_account_id(&self) -> &str {
        &self.mb.account_id
    }
}

/// Opens the requested Gmail mailbox of Connected services and proves its identity. Never substitutes another account:
/// a missing, unknown or unverifiable account is an error that names it.
pub(crate) fn open_verified(root: &Path, account: &str, purpose: Purpose) -> R<VerifiedMailbox> {
    let want = account.trim().to_lowercase();
    let c = connector(root)?
        .ok_or("Service connectors are turned off; cannot reach a services-connected mailbox")?;
    let list = c
        .list()
        .map_err(|e| format!("Cannot list connected services: {e}"))?;
    let active: Vec<(String, String)> = list
        .into_iter()
        .filter(|s| s.toolkit == TOOLKIT && s.status == ServiceStatus::Active)
        .filter_map(|s| s.account.map(|a| (a.trim().to_lowercase(), s.id)))
        .filter(|(a, _)| !a.is_empty())
        .collect();
    let connected = if active.is_empty() {
        "none".to_owned()
    } else {
        active
            .iter()
            .map(|(a, _)| a.as_str())
            .collect::<Vec<_>>()
            .join(", ")
    };
    if want.is_empty() {
        return Err(format!("account is required: pass the mailbox address exactly as freddai_mail_sources lists it. Connected: {connected}."));
    }
    let Some((_, id)) = active.iter().find(|(a, _)| *a == want) else {
        let direct = crate::google::list_accounts(root).is_ok_and(|l| {
            l.iter().any(|a| {
                a.email.trim().to_lowercase() == want
                    && a.services.iter().any(|s| s.name() == "gmail")
            })
        });
        return Err(if direct {
            format!("{want} is a directly connected Google account, not a Connected services account: use the freddai_gmail_* tools with account {want}. Connected services Gmail: {connected}.")
        } else {
            format!("{want} is not an active Gmail account in Connected services. Connected: {connected}.")
        });
    };
    let address = verify_connection(c.as_ref(), id, &want, purpose)?;
    Ok(VerifiedMailbox {
        mb: Mailbox {
            connector: c,
            account_id: id.clone(),
        },
        requested: want,
        address,
    })
}

/// Connector providers that implement no `GMAIL_GET_PROFILE` (they read a local or IMAP mailbox, not a Composio
/// connection that could belong to another address). Everything else, Composio and the test double included, is verified.
fn can_verify_identity(connector_id: &str) -> bool {
    !matches!(connector_id, "imap" | "google" | "apple_mail")
}

/// Opens a mailbox for Scout's read tool. Same not-connected errors as `open_connected`; then, where the connector can
/// answer `GMAIL_GET_PROFILE`, the same identity check, cache and refusals as the agent tools. For a connector that
/// cannot, the read goes ahead and the returned note says `verified: false` and why (and a named event is logged).
fn open_for_scout_read(root: &Path, account: &str) -> R<(Mailbox, Value)> {
    let mb = open_connected(root, account)?;
    let want = account.trim().to_lowercase();
    let id = mb.connector.id();
    if !can_verify_identity(id) {
        crate::scout_log::event(
            &json!({"event": "scout.read_mail.identity_unverified", "account": want, "connector": id, "reason": "connector has no GMAIL_GET_PROFILE"}),
        );
        return Ok((
            mb,
            json!({"verified": false, "verification": format!("identity not checked: the {id} connector has no profile check")}),
        ));
    }
    let address = verify_connection(mb.connector.as_ref(), &mb.account_id, &want, Purpose::Read)?;
    Ok((mb, json!({"verified": true, "verified_address": address})))
}
#[cfg(test)]
pub(crate) fn can_verify_identity_for_tests(id: &str) -> bool {
    can_verify_identity(id)
}
fn with_note(mut out: Value, note: Value) -> Value {
    if let (Some(o), Some(n)) = (out.as_object_mut(), note.as_object()) {
        for (k, v) in n {
            o.insert(k.clone(), v.clone());
        }
    }
    out
}
/// `freddai_scout_read_mail`, one whole thread: `thread` after the identity check.
pub fn thread_verified(
    root: &Path,
    account: &str,
    thread_id: Option<&str>,
    message_id: Option<&str>,
) -> R<Value> {
    if let Some(t) = thread_id {
        check_hex("thread_id", t)?;
    }
    if thread_id.is_none() && message_id.is_none() {
        return Err("thread_id: give a thread_id or a message_id".into());
    }
    let (mb, note) = open_for_scout_read(root, account)?;
    Ok(with_note(thread_with(&mb, thread_id, message_id)?, note))
}
/// `freddai_scout_read_mail`, the inbox list: `fetch_inbox` after the identity check.
pub fn fetch_inbox_verified(
    root: &Path,
    account: &str,
    query: Option<&str>,
    max_results: Option<u64>,
) -> R<Value> {
    let (mb, note) = open_for_scout_read(root, account)?;
    Ok(with_note(
        fetch_page_with(
            &mb,
            &account.trim().to_lowercase(),
            query,
            max_results,
            None,
            false,
        )?,
        note,
    ))
}

/// A list/thread message in the agent-facing shape. `from`/`to` are strings as the provider reports them.
fn agent_row(m: &Value, include_body: bool) -> Option<Value> {
    let id = m["messageId"]
        .as_str()
        .or_else(|| m["id"].as_str())
        .filter(|s| !s.is_empty())?;
    let snippet = m["snippet"]
        .as_str()
        .or_else(|| m["preview"]["body"].as_str())
        .or_else(|| m["messageText"].as_str())
        .unwrap_or("");
    let mut row = json!({
        "id": id,
        "thread_id": m["threadId"].as_str().filter(|s| !s.is_empty()).unwrap_or(id),
        "from": m["sender"].as_str().unwrap_or(""),
        "to": m["to"].as_str().unwrap_or(""),
        "subject": m["subject"].as_str().or_else(|| m["preview"]["subject"].as_str()).unwrap_or(""),
        "date": date_ms(m, None),
        "snippet": snippet.chars().take(300).collect::<String>(),
    });
    if include_body {
        row["body"] = json!(m["messageText"].as_str().unwrap_or(""));
    }
    Some(row)
}
fn address_string(v: &Value) -> String {
    let one = |a: &Value| match (
        a["name"].as_str().filter(|n| !n.is_empty()),
        a["email"].as_str().unwrap_or(""),
    ) {
        (Some(n), e) => format!("{n} <{e}>"),
        (None, e) => e.to_owned(),
    };
    match v {
        Value::Array(a) => a.iter().map(one).collect::<Vec<_>>().join(", "),
        Value::Object(_) => one(v),
        _ => String::new(),
    }
}
fn thread_row(m: &Value, include_body: bool) -> Value {
    let mut row = json!({
        "id": m["id"], "thread_id": m["thread_id"], "from": address_string(&m["from"]), "to": address_string(&m["to"]),
        "subject": m["subject"], "date": m["date"], "snippet": m["snippet"],
    });
    if include_body {
        row["body"] = json!(m["text"]
            .as_str()
            .or_else(|| m["html"].as_str())
            .unwrap_or(""));
    }
    row
}

/// `freddai_mail_read`: read-only. A list (`query`, paged) or, with `thread_id`, one whole thread of the requested mailbox,
/// through that mailbox's own connection after its identity was verified.
pub fn agent_read(root: &Path, args: &Value) -> R<Value> {
    let vb = open_verified(root, args["account"].as_str().unwrap_or(""), Purpose::Read)?;
    let thread_id = args["thread_id"]
        .as_str()
        .map(str::trim)
        .filter(|s| !s.is_empty());
    let include_body = args["include_body"]
        .as_bool()
        .unwrap_or(thread_id.is_some());
    let mut out = json!({"account": vb.requested, "verified_address": vb.address, "connected_account_id": vb.connected_account_id()});
    if let Some(t) = thread_id {
        let th = thread_with(&vb.mb, Some(t), None)?;
        let rows: Vec<Value> = th["messages"]
            .as_array()
            .into_iter()
            .flatten()
            .map(|m| thread_row(m, include_body))
            .collect();
        out["messages"] = json!(rows);
        out["thread_id"] = th["thread_id"].clone();
        out["next_page_token"] = Value::Null;
        return Ok(out);
    }
    let query = args["query"]
        .as_str()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("in:inbox");
    let max = args["max_results"].as_u64().unwrap_or(10).clamp(1, 50);
    let page = fetch_page_with(
        &vb.mb,
        &vb.requested,
        Some(query),
        Some(max),
        args["page_token"].as_str(),
        include_body,
    )?;
    out["messages"] = json!(page["messages"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|m| agent_row(m, include_body))
        .collect::<Vec<_>>());
    out["next_page_token"] = page.get("nextPageToken").cloned().unwrap_or(Value::Null);
    Ok(out)
}

/// `freddai_mail_draft`: creates a draft only (never sends) in the requested mailbox, through its own connection after
/// its identity was verified. `to` may be a string or an array.
pub fn agent_draft(root: &Path, args: &Value) -> R<Value> {
    let mut p = json!({"mode": if args["thread_id"].as_str().is_some_and(|t| !t.trim().is_empty()) { "reply" } else { "new" }});
    for f in ["to", "cc", "bcc"] {
        p[f] = match &args[f] {
            Value::String(s) => json!(s
                .split(',')
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .collect::<Vec<_>>()),
            other => other.clone(),
        };
    }
    for f in ["subject", "body", "thread_id"] {
        p[f] = args[f].clone();
    }
    let o = parse_outgoing(&p, true)?;
    if o.to.is_empty() {
        return Err("to: at least one recipient is required".into());
    }
    let vb = open_verified(root, args["account"].as_str().unwrap_or(""), Purpose::Draft)?;
    let created = draft_with(&vb.mb, &o, &[])?;
    let mut out = json!({"account": vb.requested, "verified_address": vb.address, "connected_account_id": vb.connected_account_id(), "draft_id": created["draft_id"], "sent": false});
    if let Some(w) = created.get("warning") {
        out["warning"] = w.clone();
    }
    Ok(out)
}

fn unwrap_data(v: &Value) -> &Value {
    if v.is_object()
        && v.get("response_data").is_some_and(Value::is_object)
        && v.get("messages").is_none()
        && v.get("file").is_none()
        && v.get("id").is_none()
    {
        &v["response_data"]
    } else {
        v
    }
}

/// Splits an RFC 5322 address list ("Name <a@b>, \"Last, First\" <c@d>, e@f") into `{name, email}`.
/// Entries without an `@` (group names, "undisclosed-recipients:;") are dropped.
pub fn parse_addresses(list: &str) -> Vec<Value> {
    let mut parts: Vec<String> = vec![];
    let (mut cur, mut quote, mut angle, mut escape) = (String::new(), false, false, false);
    for c in list.chars() {
        if escape {
            cur.push(c);
            escape = false;
            continue;
        }
        match c {
            '\\' if quote => {
                cur.push(c);
                escape = true;
            }
            '"' => {
                quote = !quote;
                cur.push(c);
            }
            '<' if !quote => {
                angle = true;
                cur.push(c);
            }
            '>' if !quote => {
                angle = false;
                cur.push(c);
            }
            ',' | ';' if !quote && !angle => parts.push(std::mem::take(&mut cur)),
            _ => cur.push(c),
        }
    }
    parts.push(cur);
    parts
        .iter()
        .filter_map(|p| {
            let p = p.trim();
            if let (Some(l), Some(r)) = (p.rfind('<'), p.rfind('>')) {
                if l < r {
                    let email = p[l + 1..r].trim();
                    if !email.contains('@') {
                        return None;
                    }
                    let name = p[..l]
                        .trim()
                        .trim_matches('"')
                        .replace("\\\"", "\"")
                        .replace("\\\\", "\\");
                    return Some(json!({"name": name.trim(), "email": email}));
                }
            }
            (p.contains('@') && !p.contains(char::is_whitespace))
                .then(|| json!({"name": "", "email": p}))
        })
        .collect()
}

fn decode_b64url(data: &str, what: &str) -> R<Vec<u8>> {
    use base64::{
        engine::general_purpose::{STANDARD_NO_PAD, URL_SAFE_NO_PAD},
        Engine,
    };
    let d: String = data.chars().filter(|c| !c.is_whitespace()).collect();
    let d = d.trim_end_matches('=');
    URL_SAFE_NO_PAD
        .decode(d)
        .or_else(|_| STANDARD_NO_PAD.decode(d))
        .map_err(|e| format!("{what}: body is not valid base64: {e}"))
}

/// Concatenated body of every non-attachment part of `mime`, base64url decoded.
fn collect_body(part: &Value, mime: &str, out: &mut String, what: &str) -> R<()> {
    let is_attachment = part["filename"].as_str().is_some_and(|f| !f.is_empty());
    if !is_attachment
        && part["mimeType"]
            .as_str()
            .is_some_and(|m| m.eq_ignore_ascii_case(mime))
    {
        if let Some(data) = part["body"]["data"].as_str().filter(|d| !d.is_empty()) {
            out.push_str(&String::from_utf8_lossy(&decode_b64url(data, what)?));
        }
    }
    for child in part["parts"].as_array().into_iter().flatten() {
        collect_body(child, mime, out, what)?;
    }
    Ok(())
}

fn collect_attachments(part: &Value, out: &mut Vec<Value>) {
    let name = part["filename"].as_str().unwrap_or("");
    if let (false, Some(id)) = (
        name.is_empty(),
        part["body"]["attachmentId"]
            .as_str()
            .filter(|i| !i.is_empty()),
    ) {
        out.push(json!({"id": id, "name": name, "mime": part["mimeType"].as_str().unwrap_or("application/octet-stream"), "size": part["body"]["size"].as_u64().unwrap_or(0)}));
    }
    for child in part["parts"].as_array().into_iter().flatten() {
        collect_attachments(child, out);
    }
}

fn date_ms(m: &Value, hdr: Option<&str>) -> i64 {
    if let Some(t) = m["messageTimestamp"]
        .as_str()
        .and_then(|s| chrono::DateTime::parse_from_rfc3339(s).ok())
    {
        return t.timestamp_millis();
    }
    if let Some(n) = m["messageTimestamp"]
        .as_i64()
        .or_else(|| m["internalDate"].as_str().and_then(|s| s.parse().ok()))
    {
        return n;
    }
    hdr.and_then(|h| {
        chrono::DateTime::parse_from_rfc2822(h.split(" (").next().unwrap_or(h).trim()).ok()
    })
    .map(|t| t.timestamp_millis())
    .unwrap_or(0)
}

/// One Composio message (`GMAIL_FETCH_MESSAGE_BY_THREAD_ID` / `..._BY_MESSAGE_ID` shape) as the Scout
/// message object; `None` for drafts.
pub fn parse_message(m: &Value) -> R<Option<Value>> {
    let labels: Vec<&str> = m["labelIds"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(Value::as_str)
        .collect();
    if labels.contains(&"DRAFT") {
        return Ok(None);
    }
    let id = m["messageId"]
        .as_str()
        .or_else(|| m["id"].as_str())
        .ok_or_else(|| format!("message has no id: {}", excerpt(m)))?;
    let headers: Vec<Value> = m["payload"]["headers"]
        .as_array()
        .cloned()
        .unwrap_or_default();
    let h = |name: &str| header(&headers, name).map(str::to_owned);
    let addrs = |name: &str, fallback: &Value| {
        let s = h(name)
            .or_else(|| fallback.as_str().map(str::to_owned))
            .unwrap_or_default();
        parse_addresses(&s)
    };
    let from = addrs("From", &m["sender"])
        .into_iter()
        .next()
        .unwrap_or(json!({"name": "", "email": ""}));
    let what = format!("message {id}");
    let (mut html, mut text) = (String::new(), String::new());
    collect_body(&m["payload"], "text/html", &mut html, &what)?;
    collect_body(&m["payload"], "text/plain", &mut text, &what)?;
    if text.is_empty() {
        text = [m["messageText"].as_str(), m["preview"]["body"].as_str()]
            .into_iter()
            .flatten()
            .find(|s| !s.trim().is_empty())
            .unwrap_or("")
            .to_owned();
    }
    let mut attachments = vec![];
    collect_attachments(&m["payload"], &mut attachments);
    for a in m["attachmentList"].as_array().into_iter().flatten() {
        let aid = a["attachmentId"].as_str().unwrap_or("");
        if !aid.is_empty() && !attachments.iter().any(|x| x["id"] == aid) {
            attachments.push(json!({"id": aid, "name": a["filename"].as_str().unwrap_or("attachment"), "mime": a["mimeType"].as_str().unwrap_or("application/octet-stream"), "size": a["size"].as_u64().unwrap_or(0)}));
        }
    }
    let subject = h("Subject")
        .or_else(|| m["subject"].as_str().map(str::to_owned))
        .or_else(|| m["preview"]["subject"].as_str().map(str::to_owned))
        .unwrap_or_default();
    let mut out = json!({
        "id": id,
        "thread_id": m["threadId"].as_str().unwrap_or(""),
        "from": from,
        "to": addrs("To", &m["to"]),
        "cc": addrs("Cc", &Value::Null),
        "bcc": addrs("Bcc", &Value::Null),
        "date": date_ms(m, h("Date").as_deref()),
        "subject": subject,
        "snippet": m["snippet"].as_str().or_else(|| m["preview"]["body"].as_str()).unwrap_or(""),
        "labels": labels,
        "attachments": attachments,
    });
    let reply_to = addrs("Reply-To", &Value::Null);
    if !reply_to.is_empty() {
        out["reply_to"] = json!(reply_to);
    }
    if !html.is_empty() {
        out["html"] = json!(html);
    }
    if !text.is_empty() {
        out["text"] = json!(text);
    }
    Ok(Some(out))
}

/// Builds `{thread_id, subject, messages}` from the pages of `GMAIL_FETCH_MESSAGE_BY_THREAD_ID`.
pub fn parse_thread(thread_id: &str, pages: &[Value]) -> R<Value> {
    let mut messages: Vec<Value> = vec![];
    for page in pages {
        for m in unwrap_data(page)["messages"]
            .as_array()
            .into_iter()
            .flatten()
        {
            if let Some(p) = parse_message(m)? {
                messages.push(p);
            }
        }
    }
    messages.sort_by_key(|m| m["date"].as_i64().unwrap_or(0));
    let subject = messages
        .first()
        .and_then(|m| m["subject"].as_str())
        .unwrap_or("")
        .to_owned();
    Ok(json!({"thread_id": thread_id, "subject": subject, "messages": messages}))
}

fn check_hex(field: &str, v: &str) -> R<()> {
    if is_hex_id(v) {
        Ok(())
    } else {
        Err(format!("{field}: {v:?} is not a Gmail id (hex)"))
    }
}

/// Thread id of a message (`GMAIL_FETCH_MESSAGE_BY_MESSAGE_ID`, format "full").
fn thread_of_message(mb: &Mailbox, message_id: &str) -> R<String> {
    check_hex("message_id", message_id)?;
    let data = mb.call(
        "GMAIL_FETCH_MESSAGE_BY_MESSAGE_ID",
        json!({"message_id": message_id, "format": "full", "user_id": "me"}),
    )?;
    let d = unwrap_data(&data);
    d["threadId"]
        .as_str()
        .filter(|t| !t.is_empty())
        .map(str::to_owned)
        .ok_or_else(|| {
            format!(
                "GMAIL_FETCH_MESSAGE_BY_MESSAGE_ID returned no threadId for {message_id}: {}",
                excerpt(&data)
            )
        })
}

/// `scout_mail_thread`: every non-draft message of a thread, oldest first, following `nextPageToken`.
pub fn thread(
    root: &Path,
    account: &str,
    thread_id: Option<&str>,
    message_id: Option<&str>,
) -> R<Value> {
    if let Some(t) = thread_id {
        check_hex("thread_id", t)?;
    }
    if thread_id.is_none() && message_id.is_none() {
        return Err("thread_id: give a thread_id or a message_id".into());
    }
    let mb = open_connected(root, account)?;
    thread_with(&mb, thread_id, message_id)
}
/// `thread` on an already opened (and, for the agent tools, identity-verified) mailbox.
fn thread_with(mb: &Mailbox, thread_id: Option<&str>, message_id: Option<&str>) -> R<Value> {
    let tid = match thread_id {
        Some(t) => t.to_owned(),
        None => thread_of_message(mb, message_id.unwrap_or_default())?,
    };
    let mut pages: Vec<Value> = vec![];
    let mut token = String::new();
    loop {
        let mut args = json!({"thread_id": tid, "user_id": "me"});
        if !token.is_empty() {
            args["page_token"] = json!(token);
        }
        let data = mb.call("GMAIL_FETCH_MESSAGE_BY_THREAD_ID", args)?;
        let next = unwrap_data(&data)["nextPageToken"]
            .as_str()
            .unwrap_or("")
            .to_owned();
        pages.push(data);
        if next.is_empty() {
            break;
        }
        if next == token || pages.len() >= MAX_THREAD_PAGES {
            return Err(format!(
                "Thread {tid}: pagination did not finish after {} pages (token {next})",
                pages.len()
            ));
        }
        token = next;
    }
    if pages.iter().all(|p| !unwrap_data(p)["messages"].is_array()) {
        return Err(format!(
            "GMAIL_FETCH_MESSAGE_BY_THREAD_ID returned no messages list for {tid}: {}",
            excerpt(&pages[0])
        ));
    }
    parse_thread(&tid, &pages)
}

/// `freddai_scout_read_mail`: recent inbox messages of ONE services-connected Gmail account, read
/// through that account's own connected account id. The `services` MCP session cannot choose
/// between several Gmail connections (it silently uses one), so triage reads every mailbox here.
/// Read-only; the provider error text is returned as the error.
pub fn fetch_inbox(
    root: &Path,
    account: &str,
    query: Option<&str>,
    max_results: Option<u64>,
) -> R<Value> {
    fetch_page(root, account, query, max_results, None)
}

/// `fetch_inbox` plus Composio paging: `page_token` is a previous `nextPageToken`; the result carries
/// `nextPageToken` only when more messages exist.
pub(crate) fn fetch_page(
    root: &Path,
    account: &str,
    query: Option<&str>,
    max_results: Option<u64>,
    page_token: Option<&str>,
) -> R<Value> {
    let mb = open_connected(root, account)?;
    fetch_page_with(
        &mb,
        &account.trim().to_lowercase(),
        query,
        max_results,
        page_token,
        false,
    )
}
/// `fetch_page` on an already opened (and, for the agent tools, identity-verified) mailbox. `verbose` asks the provider for message bodies.
fn fetch_page_with(
    mb: &Mailbox,
    want: &str,
    query: Option<&str>,
    max_results: Option<u64>,
    page_token: Option<&str>,
    verbose: bool,
) -> R<Value> {
    let mut args = json!({
        "query": query.unwrap_or("in:inbox newer_than:7d"),
        "max_results": max_results.unwrap_or(100).clamp(1, 150),
        "verbose": verbose,
        "include_payload": false,
        "user_id": "me",
    });
    if let Some(t) = page_token.filter(|t| !t.is_empty()) {
        args["page_token"] = json!(t);
    }
    let data = mb.call("GMAIL_FETCH_EMAILS", args)?;
    let inner = unwrap_data(&data);
    let messages = inner["messages"].as_array().ok_or_else(|| {
        format!(
            "GMAIL_FETCH_EMAILS returned no messages list for {want}: {}",
            excerpt(&data)
        )
    })?;
    let mut out = json!({"account": want, "count": messages.len(), "messages": messages});
    if let Some(t) = inner["nextPageToken"].as_str().filter(|t| !t.is_empty()) {
        out["nextPageToken"] = json!(t);
    }
    Ok(out)
}

/// Gmail search for archived mail: everything outside inbox, spam, trash, drafts and sent, AND the user's text.
/// The text cannot escape its group: parentheses and braces are dropped and an odd quote is removed, so
/// `) OR in:inbox (` cannot widen the search back to the inbox.
pub fn archived_query(user: Option<&str>) -> String {
    const BASE: &str = "-in:inbox -in:spam -in:trash -in:drafts -in:sent";
    let mut text: String = user
        .unwrap_or("")
        .chars()
        .filter(|c| !c.is_control() && !"(){}".contains(*c))
        .collect();
    if text.matches('"').count() % 2 == 1 {
        text = text.replace('"', "");
    }
    let text = text.split_whitespace().collect::<Vec<_>>().join(" ");
    if text.is_empty() {
        BASE.to_owned()
    } else {
        format!("{BASE} ({text})")
    }
}

pub(crate) fn row_of(account: &str, m: &Value) -> Option<Value> {
    let id = m["messageId"]
        .as_str()
        .or_else(|| m["id"].as_str())
        .filter(|s| !s.is_empty())?;
    let subject = m["subject"]
        .as_str()
        .or_else(|| m["preview"]["subject"].as_str())
        .unwrap_or("");
    let snippet = m["snippet"]
        .as_str()
        .or_else(|| m["preview"]["body"].as_str())
        .or_else(|| m["messageText"].as_str())
        .unwrap_or("");
    Some(json!({
        "messageId": id,
        "threadId": m["threadId"].as_str().filter(|s| !s.is_empty()).unwrap_or(id),
        "account": account,
        "from": m["sender"].as_str().unwrap_or(""),
        "subject": subject,
        "snippet": snippet.chars().take(300).collect::<String>(),
        "date": date_ms(m, None),
    }))
}

/// `scout_list_archived` (read-only): one page of archived mail across `accounts` (all connected Gmail accounts
/// when empty). `page_token` is the opaque token returned earlier: a JSON map of account -> Composio page token for
/// the accounts that still have more. A failing account is reported in `errors`; every account failing is an error.
pub fn list_archived(
    root: &Path,
    accounts: &[String],
    query: Option<&str>,
    page_token: Option<&str>,
    page_size: Option<u64>,
) -> R<Value> {
    let size = page_size.unwrap_or(25).clamp(1, 50);
    let q = archived_query(query);
    let tokens: Option<serde_json::Map<String, Value>> = match page_token.filter(|t| !t.is_empty())
    {
        None => None,
        Some(t) => Some(
            serde_json::from_str::<Value>(t)
                .ok()
                .and_then(|v| v.as_object().cloned())
                .ok_or("pageToken: not a token from this command")?,
        ),
    };
    let wanted: Vec<String> = if accounts.is_empty() {
        gmail_accounts(root)?.into_iter().map(|(a, _)| a).collect()
    } else {
        accounts.iter().map(|a| a.trim().to_lowercase()).collect()
    };
    let wanted: Vec<String> = match &tokens {
        Some(t) => wanted.into_iter().filter(|a| t.contains_key(a)).collect(),
        None => wanted,
    };
    if wanted.is_empty() {
        return Err("No Gmail account to search: none is connected in Connected services".into());
    }
    let (mut rows, mut errors, mut next) = (
        Vec::<Value>::new(),
        Vec::<Value>::new(),
        serde_json::Map::new(),
    );
    for a in &wanted {
        let tok = tokens.as_ref().and_then(|t| t[a].as_str());
        match fetch_page(root, a, Some(&q), Some(size), tok) {
            Ok(v) => {
                rows.extend(
                    v["messages"]
                        .as_array()
                        .into_iter()
                        .flatten()
                        .filter_map(|m| row_of(a, m)),
                );
                if let Some(t) = v["nextPageToken"].as_str() {
                    next.insert(a.clone(), json!(t));
                }
            }
            Err(e) => errors.push(json!({"account": a, "message": e})),
        }
    }
    if errors.len() == wanted.len() {
        return Err(errors
            .iter()
            .map(|e| {
                format!(
                    "{}: {}",
                    e["account"].as_str().unwrap_or(""),
                    e["message"].as_str().unwrap_or("")
                )
            })
            .collect::<Vec<_>>()
            .join("; "));
    }
    rows.sort_by(|x, y| y["date"].as_i64().cmp(&x["date"].as_i64()));
    let mut out = json!({"rows": rows, "errors": errors});
    if !next.is_empty() {
        out["nextPageToken"] = json!(Value::Object(next).to_string());
    }
    Ok(out)
}

fn safe_file_name(name: &str) -> String {
    let cleaned: String = name
        .chars()
        .map(|c| {
            if c.is_control() || "/\\:*?\"<>|".contains(c) {
                '_'
            } else {
                c
            }
        })
        .collect();
    let cleaned = cleaned.trim().trim_start_matches('.').to_owned();
    let cleaned: String = cleaned.chars().take(120).collect();
    if cleaned.is_empty() {
        "attachment".into()
    } else {
        cleaned
    }
}

fn http_download(url: &str) -> R<Vec<u8>> {
    if !(url.starts_with("https://") || url.starts_with("http://127.0.0.1")) {
        return Err(format!(
            "attachment download URL is not https: {}",
            excerpt(&json!(url))
        ));
    }
    let url = url.to_owned();
    crate::google::off_runtime(move || {
        let client = reqwest::blocking::Client::builder()
            .connect_timeout(HTTP_TIMEOUT)
            .timeout(Duration::from_secs(120))
            .user_agent("freddai-scout-mail/1")
            .build()
            .map_err(|e| format!("Cannot create HTTP client: {e}"))?;
        let resp = client
            .get(&url)
            .send()
            .map_err(|e| format!("Attachment download failed: {e}"))?;
        let status = resp.status();
        if !status.is_success() {
            return Err(format!("Attachment download -> HTTP {}", status.as_u16()));
        }
        let bytes = resp
            .bytes()
            .map_err(|e| format!("Attachment download failed while reading: {e}"))?;
        if bytes.len() > MAX_DOWNLOAD {
            return Err(format!(
                "Attachment is {} bytes, over the {} MB download limit",
                bytes.len(),
                MAX_DOWNLOAD / 1024 / 1024
            ));
        }
        Ok(bytes.to_vec())
    })
}

/// `scout_mail_attachment`: `GMAIL_GET_ATTACHMENT` returns `data.file = {name, mimetype, s3url}`; the bytes are
/// downloaded to `<root>/scout-v6/scout-mail/attachments/<message_id>/<name>`.
pub fn attachment(
    root: &Path,
    account: &str,
    message_id: &str,
    attachment_id: &str,
    name: &str,
) -> R<Value> {
    check_hex("message_id", message_id)?;
    if attachment_id.trim().is_empty() || attachment_id.len() > 4096 {
        return Err("attachment_id: missing or too long".into());
    }
    let mb = open_connected(root, account)?;
    let file_name = safe_file_name(name);
    let data = mb.call("GMAIL_GET_ATTACHMENT", json!({"message_id": message_id, "attachment_id": attachment_id, "file_name": file_name, "user_id": "me"}))?;
    let d = unwrap_data(&data);
    // A connector without a download URL (the imap provider) hands over a private temp file instead; it is read once and removed.
    let bytes = match d["file"]["localPath"].as_str().filter(|p| !p.is_empty()) {
        Some(p) => {
            let b = std::fs::read(p)
                .map_err(|e| format!("Cannot read the attachment file {p}: {e}"))?;
            let _ = std::fs::remove_file(p);
            b
        }
        None => {
            let url = d["file"]["s3url"]
                .as_str()
                .filter(|u| !u.is_empty())
                .ok_or_else(|| {
                    format!(
                        "GMAIL_GET_ATTACHMENT returned no file.s3url: {}",
                        excerpt(&data)
                    )
                })?;
            http_download(url)?
        }
    };
    let dir = root
        .join("scout-v6")
        .join("scout-mail")
        .join("attachments")
        .join(message_id);
    std::fs::create_dir_all(&dir).map_err(|e| format!("Cannot create {}: {e}", dir.display()))?;
    let path = dir.join(&file_name);
    std::fs::write(&path, &bytes).map_err(|e| format!("Cannot write {}: {e}", path.display()))?;
    Ok(
        json!({"path": path.to_string_lossy(), "size": bytes.len(), "mime": d["file"]["mimetype"].as_str()}),
    )
}

#[derive(Debug, Clone, PartialEq)]
pub enum Mode {
    New,
    Reply,
    ReplyAll,
    Forward,
}
#[derive(Debug, Clone)]
pub struct Outgoing {
    pub mode: Mode,
    pub thread_id: Option<String>,
    pub message_id: Option<String>,
    pub to: Vec<String>,
    pub cc: Vec<String>,
    pub bcc: Vec<String>,
    pub subject: Option<String>,
    pub body: String,
    pub is_html: bool,
    pub attachments: Vec<String>,
}

fn str_list(p: &Value, field: &str) -> R<Vec<String>> {
    match &p[field] {
        Value::Null => Ok(vec![]),
        Value::Array(a) => a
            .iter()
            .enumerate()
            .map(|(i, v)| {
                v.as_str()
                    .map(|s| s.trim().to_owned())
                    .ok_or_else(|| format!("{field}[{i}]: must be a string"))
            })
            .collect(),
        _ => Err(format!("{field}: must be an array of strings")),
    }
}

/// Validates the compose parameters shared by `scout_mail_send` and `scout_mail_draft`.
pub fn parse_outgoing(p: &Value, for_draft: bool) -> R<Outgoing> {
    let mode = match p["mode"].as_str().unwrap_or("") {
        "new" => Mode::New,
        "reply" => Mode::Reply,
        "reply_all" => Mode::ReplyAll,
        "forward" if !for_draft => Mode::Forward,
        "forward" => {
            return Err(
                "mode: forward cannot be saved as a draft; use new, reply or reply_all".into(),
            )
        }
        other => {
            return Err(format!(
                "mode: {other:?} is not one of new, reply, reply_all, forward"
            ))
        }
    };
    let opt_id = |f: &str| -> R<Option<String>> {
        match p[f].as_str().map(str::trim).filter(|s| !s.is_empty()) {
            Some(v) => check_hex(f, v).map(|_| Some(v.to_owned())),
            None => Ok(None),
        }
    };
    let o = Outgoing {
        thread_id: opt_id("thread_id")?,
        message_id: opt_id("message_id")?,
        to: str_list(p, "to")?,
        cc: str_list(p, "cc")?,
        bcc: str_list(p, "bcc")?,
        subject: p["subject"].as_str().map(str::to_owned),
        body: p["body"].as_str().unwrap_or("").to_owned(),
        is_html: p["is_html"].as_bool().unwrap_or(false),
        attachments: str_list(p, "attachments")?,
        mode,
    };
    for (field, list) in [("to", &o.to), ("cc", &o.cc), ("bcc", &o.bcc)] {
        for (i, a) in list.iter().enumerate() {
            if !a.contains('@') {
                return Err(format!("{field}[{i}]: {a:?} is not an email address"));
            }
        }
    }
    if !for_draft && o.to.is_empty() && o.cc.is_empty() && o.bcc.is_empty() {
        return Err("to: at least one recipient is required".into());
    }
    match o.mode {
        Mode::Forward => {
            if o.to.is_empty() {
                return Err("to: a forward needs at least one To recipient".into());
            }
            if o.message_id.is_none() {
                return Err("message_id: required to forward a message".into());
            }
            if !o.attachments.is_empty() {
                return Err(
                    "attachments: Forward cannot add new files; reply or send new instead".into(),
                );
            }
        }
        Mode::Reply | Mode::ReplyAll => {
            if o.thread_id.is_none() && o.message_id.is_none() {
                return Err(
                    "thread_id: required for a reply (or give the message_id being answered)"
                        .into(),
                );
            }
        }
        Mode::New => {}
    }
    if !for_draft && o.mode != Mode::Forward && o.body.trim().is_empty() && o.attachments.is_empty()
    {
        return Err("body: cannot be empty".into());
    }
    for (i, a) in o.attachments.iter().enumerate() {
        if !Path::new(a).is_absolute() {
            return Err(format!("attachments[{i}]: {a:?} is not an absolute path"));
        }
    }
    Ok(o)
}

/// Uploads the local attachments through the connector and returns Composio file arguments
/// (`{name, mimetype, s3key}`). Checked up front: 25 MB total, every file readable. Errors say
/// nothing was sent; no attachment is ever dropped silently.
pub fn prepare_attachments(
    root: &Path,
    account: &str,
    tool: &str,
    paths: &[String],
) -> R<Vec<Value>> {
    if paths.is_empty() {
        return Ok(vec![]);
    }
    let mut total = 0u64;
    for p in paths {
        let meta = std::fs::metadata(p)
            .map_err(|e| format!("attachments: cannot read {p}: {e} (nothing was sent)"))?;
        if !meta.is_file() {
            return Err(format!("attachments: {p} is not a file (nothing was sent)"));
        }
        total += meta.len();
    }
    if total > MAX_ATTACH_TOTAL {
        return Err(format!(
            "attachments: {total} bytes in total is over the 25 MB limit (nothing was sent)"
        ));
    }
    let mb = open_connected(root, account)?;
    paths
        .iter()
        .map(|p| {
            let name = Path::new(p)
                .file_name()
                .and_then(|n| n.to_str())
                .unwrap_or("attachment")
                .to_owned();
            let (key, mime) = mb
                .connector
                .upload_file(TOOLKIT, tool, Path::new(p))
                .map_err(|e| {
                    format!("Attachment {name} could not be uploaded (nothing was sent): {e}")
                })?;
            Ok(json!({"name": name, "mimetype": mime, "s3key": key}))
        })
        .collect()
}

fn recipients(args: &mut Value, to: &[String], cc: &[String], bcc: &[String]) {
    if let Some((first, rest)) = to.split_first() {
        args["recipient_email"] = json!(first);
        args["extra_recipients"] = json!(rest);
    }
    args["cc"] = json!(cc);
    args["bcc"] = json!(bcc);
}

fn reply_thread(mb: &Mailbox, o: &Outgoing) -> R<String> {
    match (&o.thread_id, &o.message_id) {
        (Some(t), _) => Ok(t.clone()),
        (None, Some(m)) => thread_of_message(mb, m),
        _ => Err("thread_id: required for a reply".into()),
    }
}

/// Composio arguments and tool slug for a send (`files` are already uploaded). Pure, so the mapping is testable.
pub fn send_call(o: &Outgoing, thread_id: Option<&str>, files: &[Value]) -> (&'static str, Value) {
    let (slug, mut args) = match o.mode {
        Mode::New => (
            "GMAIL_SEND_EMAIL",
            json!({"subject": o.subject.clone().unwrap_or_default(), "body": o.body, "is_html": o.is_html, "user_id": "me"}),
        ),
        Mode::Reply | Mode::ReplyAll => (
            "GMAIL_REPLY_TO_THREAD",
            json!({"thread_id": thread_id.unwrap_or_default(), "message_body": o.body, "is_html": o.is_html, "user_id": "me"}),
        ),
        Mode::Forward => {
            return (
                "GMAIL_FORWARD_MESSAGE",
                json!({"message_id": o.message_id.clone().unwrap_or_default(), "recipients": o.to, "cc": o.cc, "bcc": o.bcc, "additional_text": o.body, "user_id": "me"}),
            )
        }
    };
    recipients(&mut args, &o.to, &o.cc, &o.bcc);
    if !files.is_empty() {
        args["attachment"] = json!(files);
    }
    (slug, args)
}

/// `scout_mail_send` body (inside the operations envelope). `files` come from [`prepare_attachments`].
pub fn send(root: &Path, account: &str, o: &Outgoing, files: &[Value]) -> R<Value> {
    let mb = open_connected(root, account)?;
    let tid = match o.mode {
        Mode::Reply | Mode::ReplyAll => Some(reply_thread(&mb, o)?),
        _ => None,
    };
    let (slug, args) = send_call(o, tid.as_deref(), files);
    let data = mb.call(slug, args)?;
    let d = unwrap_data(&data);
    let mut out = json!({"message_id": d["id"].as_str(), "thread_id": d["threadId"].as_str().or(tid.as_deref())});
    // A provider that hands the message to an outbox (Apple Mail) returns `queued` and no id: the send is accepted, the id is not known yet.
    if d["queued"] == json!(true) {
        out["queued"] = json!(true);
    }
    pass_warning(d, &mut out);
    Ok(out)
}

/// Copies the provider's own `warning` string (e.g. Apple Mail "Sent as plain text ...") onto a result. Never invents one.
fn pass_warning(from: &Value, to: &mut Value) {
    if let Some(w) = from["warning"]
        .as_str()
        .map(str::trim)
        .filter(|w| !w.is_empty())
    {
        to["warning"] = json!(w);
    }
}

/// Arguments for `GMAIL_CREATE_EMAIL_DRAFT`.
pub fn draft_call(o: &Outgoing, thread_id: Option<&str>, files: &[Value]) -> Value {
    let mut args =
        json!({"body": o.body, "is_html": o.is_html, "user_id": "me", "include_signature": true});
    recipients(&mut args, &o.to, &o.cc, &o.bcc);
    match thread_id {
        // A subject would start a new thread: replies stay in the thread's own subject.
        Some(t) => args["thread_id"] = json!(t),
        None => args["subject"] = json!(o.subject.clone().unwrap_or_default()),
    }
    if !files.is_empty() {
        args["attachment"] = json!(files);
    }
    args
}

/// `scout_mail_draft` body.
pub fn draft(root: &Path, account: &str, o: &Outgoing, files: &[Value]) -> R<Value> {
    let mb = open_connected(root, account)?;
    draft_with(&mb, o, files)
}
/// `draft` on an already opened (and, for the agent tools, identity-verified) mailbox.
fn draft_with(mb: &Mailbox, o: &Outgoing, files: &[Value]) -> R<Value> {
    let tid = match o.mode {
        Mode::Reply | Mode::ReplyAll => Some(reply_thread(mb, o)?),
        _ => None,
    };
    let data = mb.call(
        "GMAIL_CREATE_EMAIL_DRAFT",
        draft_call(o, tid.as_deref(), files),
    )?;
    let d = unwrap_data(&data);
    let id = d["id"].as_str().ok_or_else(|| {
        format!(
            "GMAIL_CREATE_EMAIL_DRAFT returned no draft id: {}",
            excerpt(&data)
        )
    })?;
    let mut out = json!({"draft_id": id});
    pass_warning(d, &mut out);
    Ok(out)
}

pub(crate) fn excerpt(v: &Value) -> String {
    let s = v.to_string();
    if s.chars().count() > 300 {
        format!("{}...", s.chars().take(300).collect::<String>())
    } else {
        s
    }
}

// ------------------------------------------------------------------ unsubscribe

#[path = "scout_unsubscribe_web.rs"]
mod unsubscribe_web;

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Unsubscribe {
    /// RFC 8058: POST `List-Unsubscribe=One-Click` to the https URL.
    OneClick(String),
    Mailto {
        to: String,
        subject: String,
    },
    HttpGet(String),
}

fn percent_decode(s: &str) -> String {
    let b = s.as_bytes();
    let mut out = Vec::with_capacity(b.len());
    let mut i = 0;
    while i < b.len() {
        if b[i] == b'%' && i + 2 < b.len() {
            if let Some(v) = std::str::from_utf8(&b[i + 1..i + 3])
                .ok()
                .and_then(|h| u8::from_str_radix(h, 16).ok())
            {
                out.push(v);
                i += 3;
                continue;
            }
        }
        out.push(if b[i] == b'+' { b' ' } else { b[i] });
        i += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

/// Chooses how to unsubscribe from the `List-Unsubscribe` (and `List-Unsubscribe-Post`) headers.
/// One-click wins when the POST header is present and an https URL exists; then mailto; then a
/// plain https GET. Only https URLs are used.
pub fn parse_list_unsubscribe(header: &str, post: Option<&str>) -> Option<Unsubscribe> {
    let entries: Vec<String> = if header.contains('<') {
        header
            .split('<')
            .skip(1)
            .filter_map(|p| p.split('>').next())
            .map(|s| s.trim().to_owned())
            .collect()
    } else {
        header.split(',').map(|s| s.trim().to_owned()).collect()
    };
    let https = entries
        .iter()
        .find(|e| e.to_ascii_lowercase().starts_with("https://"))
        .cloned();
    let one_click = post.is_some_and(|p| {
        p.to_ascii_lowercase()
            .replace(' ', "")
            .contains("list-unsubscribe=one-click")
    });
    if one_click {
        if let Some(u) = &https {
            return Some(Unsubscribe::OneClick(u.clone()));
        }
    }
    if let Some(m) = entries
        .iter()
        .find(|e| e.to_ascii_lowercase().starts_with("mailto:"))
    {
        let rest = &m[7..];
        let (addr, query) = rest.split_once('?').unwrap_or((rest, ""));
        let to = percent_decode(addr).trim().to_owned();
        if to.contains('@') {
            let subject = query
                .split('&')
                .find_map(|kv| {
                    kv.split_once('=')
                        .filter(|(k, _)| k.eq_ignore_ascii_case("subject"))
                        .map(|(_, v)| percent_decode(v))
                })
                .filter(|s| !s.trim().is_empty())
                .unwrap_or_else(|| "unsubscribe".into());
            return Some(Unsubscribe::Mailto { to, subject });
        }
    }
    https.map(Unsubscribe::HttpGet)
}

/// Header value by case-insensitive name from a `GMAIL_FETCH_MESSAGE_BY_MESSAGE_ID` response.
pub(crate) fn header<'a>(headers: &'a [Value], name: &str) -> Option<&'a str> {
    headers
        .iter()
        .find(|h| {
            h["name"]
                .as_str()
                .is_some_and(|n| n.eq_ignore_ascii_case(name))
        })
        .and_then(|h| h["value"].as_str())
}
fn find_headers(data: &Value) -> Option<&Vec<Value>> {
    [
        &data["payload"]["headers"],
        &data["headers"],
        &data["response_data"]["payload"]["headers"],
        &data["message"]["payload"]["headers"],
    ]
    .into_iter()
    .find_map(Value::as_array)
}

/// Irreversible. Reads the message headers and unsubscribes by the best available method.
pub fn unsubscribe(root: &Path, account: &str, message_id: &str) -> R<Value> {
    if !is_hex_id(message_id) {
        return Err(format!(
            "message_id: {message_id:?} is not a Gmail id (hex)"
        ));
    }
    let mb = Mailbox::open(root, account)?;
    let data = mb.call(
        "GMAIL_FETCH_MESSAGE_BY_MESSAGE_ID",
        json!({"message_id": message_id, "format": "full"}),
    )?;
    let headers = find_headers(&data).ok_or_else(|| {
        format!("GMAIL_FETCH_MESSAGE_BY_MESSAGE_ID returned no headers for {message_id}")
    })?;
    let list = header(headers, "List-Unsubscribe").unwrap_or("");
    let target = parse_list_unsubscribe(list, header(headers, "List-Unsubscribe-Post"));
    let mut failures = Vec::new();
    if let Some(Unsubscribe::OneClick(url)) = target {
        match unsubscribe_web::follow(url.clone(), account.to_owned(), true) {
            Ok(s) => {
                return Ok(
                    json!({"method":"one_click","target":url,"http_status":s,"message_id":message_id,"irreversible":true}),
                )
            }
            Err(e) => failures.push(format!("Unsubscribe POST: {e}")),
        }
    }
    let message = unwrap_data(&data);
    let mut html = String::new();
    collect_body(&message["payload"], "text/html", &mut html, message_id)?;
    let header_url = list
        .split(['<', '>', ','])
        .map(str::trim)
        .find(|v| v.starts_with("https://"));
    let mut visited = Vec::new();
    for url in unsubscribe_web::footer(&html, "https://")
        .into_iter()
        .chain(header_url.map(str::to_owned))
    {
        if visited.contains(&url) {
            continue;
        }
        visited.push(url.clone());
        match unsubscribe_web::follow(url.clone(), account.to_owned(), false) {
            Ok(s) => {
                return Ok(
                    json!({"http_status":s,"method":"web_confirmed","target":url,"message_id":message_id,"irreversible":true}),
                )
            }
            Err(e) => failures.push(e),
        }
    }
    let mailto = match parse_list_unsubscribe(list, None) {
        Some(m @ Unsubscribe::Mailto { .. }) => Some(m),
        _ => unsubscribe_web::footer(&html, "mailto:")
            .and_then(|link| parse_list_unsubscribe(&link, None)),
    };
    if let Some(Unsubscribe::Mailto { to, subject }) = mailto {
        mb.call(
            "GMAIL_SEND_EMAIL",
            json!({"recipient_email":to,"subject":subject,"body":"unsubscribe"}),
        )
        .map_err(|e| {
            format!(
                "{}Email unsubscribe failed: {e}",
                failures
                    .iter()
                    .map(|s| format!("{s}. "))
                    .collect::<String>()
            )
        })?;
        return Ok(
            json!({"method":"mailto","target":to,"http_status":null,"message_id":message_id,"irreversible":true}),
        );
    }
    Err(if failures.is_empty() {
        "No unsubscribe link in the headers or message".into()
    } else {
        failures.join(". ")
    })
}

// ------------------------------------------------------------------ tests

#[cfg(test)]
pub(crate) mod test_support {
    use super::*;
    use crate::connectors::{
        ConnectLink, ConnectedService, McpServerSpec, ToolAccess, ToolkitInfo,
    };
    use std::sync::Mutex;

    pub type Handler = Box<dyn Fn(&str, &Value) -> R<Value> + Send + Sync>;
    /// Connector double: one active Gmail account per email given; records every executed tool.
    pub struct MockConnector {
        pub accounts: Vec<String>,
        pub calls: Mutex<Vec<(String, Option<String>, Value)>>,
        pub handler: Handler,
        pub list_error: Option<String>,
    }
    impl MockConnector {
        pub fn new(accounts: &[&str], handler: Handler) -> Arc<Self> {
            Arc::new(MockConnector {
                accounts: accounts.iter().map(|s| (*s).into()).collect(),
                calls: Mutex::default(),
                handler,
                list_error: None,
            })
        }
        pub fn slugs(&self) -> Vec<String> {
            self.calls
                .lock()
                .unwrap()
                .iter()
                .map(|c| c.0.clone())
                .collect()
        }
    }
    impl ServiceConnector for MockConnector {
        fn id(&self) -> &'static str {
            "mock"
        }
        fn configured(&self) -> bool {
            true
        }
        fn set_credential(&self, _: Option<&str>) -> R<()> {
            Ok(())
        }
        fn verify(&self) -> R<()> {
            Ok(())
        }
        fn toolkits(&self) -> Vec<ToolkitInfo> {
            vec![]
        }
        fn list(&self) -> R<Vec<ConnectedService>> {
            if let Some(e) = &self.list_error {
                return Err(e.clone());
            }
            Ok(self
                .accounts
                .iter()
                .enumerate()
                .map(|(n, a)| ConnectedService {
                    id: format!("ca_{n}"),
                    provider: "mock".into(),
                    toolkit: "gmail".into(),
                    label: "Gmail".into(),
                    account: Some(a.clone()),
                    status: ServiceStatus::Active,
                    connected_at: None,
                    last_error: None,
                })
                .collect())
        }
        fn connect(&self, _: &str) -> R<ConnectLink> {
            Err("no".into())
        }
        fn disconnect(&self, _: &str) -> R<()> {
            Ok(())
        }
        fn mcp_server(&self, _: ToolAccess) -> R<Option<McpServerSpec>> {
            Ok(None)
        }
        fn is_write_tool(&self, _: &str) -> bool {
            true
        }
        fn upload_file(&self, _toolkit: &str, tool: &str, path: &Path) -> R<(String, String)> {
            self.calls.lock().unwrap().push((
                format!("UPLOAD:{tool}"),
                None,
                json!(path.to_string_lossy()),
            ));
            let name = path.file_name().and_then(|n| n.to_str()).unwrap_or("f");
            Ok((
                format!("s3/{name}"),
                crate::connectors::composio::guess_mime(path).to_owned(),
            ))
        }
        fn execute_tool(
            &self,
            _toolkit: &str,
            slug: &str,
            account: Option<&str>,
            arguments: Value,
        ) -> R<Value> {
            self.calls.lock().unwrap().push((
                slug.into(),
                account.map(str::to_owned),
                arguments.clone(),
            ));
            (self.handler)(slug, &arguments)
        }
    }
    pub fn install(c: Arc<dyn ServiceConnector>) {
        TEST_CONNECTOR.with(|t| *t.borrow_mut() = Some(c));
    }
    pub fn uninstall() {
        TEST_CONNECTOR.with(|t| *t.borrow_mut() = None);
    }
}

#[cfg(test)]
mod tests {
    use super::test_support::*;
    use super::*;

    #[test]
    fn list_unsubscribe_one_click_prefers_https_post() {
        let h = "<mailto:u@list.example.com?subject=unsub>, <https://list.example.com/u?id=1>";
        assert_eq!(
            parse_list_unsubscribe(h, Some("List-Unsubscribe=One-Click")),
            Some(Unsubscribe::OneClick(
                "https://list.example.com/u?id=1".into()
            ))
        );
        assert_eq!(
            parse_list_unsubscribe("<https://x.example/u>", Some("List-Unsubscribe=One-Click")),
            Some(Unsubscribe::OneClick("https://x.example/u".into()))
        );
    }
    #[test]
    fn list_unsubscribe_mailto_with_subject_query() {
        let h = "<mailto:leave@news.example.com?subject=Unsubscribe%20me&body=x>";
        assert_eq!(
            parse_list_unsubscribe(h, None),
            Some(Unsubscribe::Mailto {
                to: "leave@news.example.com".into(),
                subject: "Unsubscribe me".into()
            })
        );
        assert_eq!(
            parse_list_unsubscribe("<mailto:a@b.co>", None),
            Some(Unsubscribe::Mailto {
                to: "a@b.co".into(),
                subject: "unsubscribe".into()
            })
        );
    }
    #[test]
    fn list_unsubscribe_mixed_without_post_prefers_mailto() {
        let h = "<mailto:u@list.example.com>, <https://list.example.com/u>";
        assert!(matches!(
            parse_list_unsubscribe(h, None),
            Some(Unsubscribe::Mailto { .. })
        ));
    }
    #[test]
    fn list_unsubscribe_plain_https_and_none() {
        assert_eq!(
            parse_list_unsubscribe("<https://x.example/u?a=1>", None),
            Some(Unsubscribe::HttpGet("https://x.example/u?a=1".into()))
        );
        assert_eq!(
            parse_list_unsubscribe("https://x.example/u", None),
            Some(Unsubscribe::HttpGet("https://x.example/u".into()))
        );
        assert_eq!(parse_list_unsubscribe("", None), None);
        assert_eq!(
            parse_list_unsubscribe(
                "<http://insecure.example/u>",
                Some("List-Unsubscribe=One-Click")
            ),
            None
        );
    }
    #[test]
    fn percent_decoding() {
        assert_eq!(percent_decode("a%20b+c%2"), "a b c%2");
    }

    fn tmp() -> std::path::PathBuf {
        let d = std::env::temp_dir().join(format!("scout-mail-{}", uuid::Uuid::new_v4().simple()));
        std::fs::create_dir_all(&d).unwrap();
        d
    }

    #[test]
    fn archive_each_archives_many_ids() {
        let m = MockConnector::new(&["Me@X.com"], Box::new(|_, _| Ok(json!({}))));
        install(m.clone());
        let root = tmp();
        let ids: Vec<String> = (0..15).map(|i| format!("a{i:02x}")).collect();
        let v = archive_each(&root, "me@x.com", &ids).unwrap();
        assert_eq!(v["archived"], json!(ids));
        assert_eq!(v["failed"], json!([]));
        assert_eq!(m.calls.lock().unwrap().len(), 15);
        uninstall();
    }

    #[test]
    fn each_parallel_attempts_all_keeps_order_and_bounds_concurrency() {
        use std::sync::atomic::{AtomicUsize, Ordering};
        let live = AtomicUsize::new(0);
        let peak = AtomicUsize::new(0);
        let ids: Vec<String> = (0..20).map(|i| format!("{i}")).collect();
        let res = each_parallel(&ids, |id| {
            let n = live.fetch_add(1, Ordering::SeqCst) + 1;
            peak.fetch_max(n, Ordering::SeqCst);
            std::thread::sleep(std::time::Duration::from_millis(15));
            live.fetch_sub(1, Ordering::SeqCst);
            if id == "3" || id == "11" {
                Err(format!("boom {id}"))
            } else {
                Ok(())
            }
        });
        assert_eq!(res.len(), 20);
        assert_eq!(res.iter().map(|(i, _)| i.clone()).collect::<Vec<_>>(), ids);
        assert_eq!(res.iter().filter(|(_, r)| r.is_err()).count(), 2);
        assert!(
            peak.load(Ordering::SeqCst) <= MAX_PARALLEL && peak.load(Ordering::SeqCst) > 1,
            "peak {}",
            peak.load(Ordering::SeqCst)
        );
    }

    #[test]
    fn partial_failure_is_a_result_for_archive_each_and_an_error_for_archive() {
        let m = MockConnector::new(
            &["me@x.com"],
            Box::new(|_, a| {
                if a["message_id"] == json!("0bad") {
                    Err("quota".into())
                } else {
                    Ok(json!({}))
                }
            }),
        );
        install(m.clone());
        let root = tmp();
        let ids: Vec<String> = ["a1", "0bad", "a2"].iter().map(|s| s.to_string()).collect();
        let v = archive_each(&root, "me@x.com", &ids).unwrap();
        assert_eq!(v["archived"], json!(["a1", "a2"]));
        assert_eq!(v["failed"], json!([{"id": "0bad", "error": "quota"}]));
        let e = archive(&root, "me@x.com", &ids).unwrap_err();
        assert!(
            e.contains("1 of 3") && e.contains("0bad") && e.contains("quota"),
            "{e}"
        );
        assert_eq!(
            m.calls.lock().unwrap().len(),
            6,
            "every id attempted despite failures"
        );
        uninstall();
    }

    #[test]
    fn archive_restore_and_draft_call_the_right_tools() {
        let m = MockConnector::new(
            &["Me@X.com"],
            Box::new(|slug, _| match slug {
                "GMAIL_CREATE_EMAIL_DRAFT" => Ok(json!({"id":"r-1","message":{"id":"abc"}})),
                _ => Ok(json!({})),
            }),
        );
        install(m.clone());
        let root = tmp();
        let ids = vec!["18f0a".to_string(), "18f0b".to_string()];
        assert_eq!(
            archive(&root, "me@x.com", &ids).unwrap()["removed_labels"],
            json!(["INBOX"])
        );
        assert_eq!(
            restore(&root, "ME@x.com", &ids).unwrap()["added_labels"],
            json!(["INBOX"])
        );
        let d = create_draft(&root, "me@x.com", "18f0a", "b@y.com", "Thanks").unwrap();
        assert_eq!(d, json!({"draft_id":"r-1","message_id":"abc"}));
        delete_draft(&root, "me@x.com", "r-1").unwrap();
        let calls = m.calls.lock().unwrap().clone();
        assert_eq!(calls.len(), 7);
        // Calls inside one batch run in parallel, so compare the two archive calls as a set.
        let mut arch: Vec<String> = calls[..2].iter().map(|c| c.2.to_string()).collect();
        arch.sort();
        assert_eq!(
            arch,
            vec![
                json!({"message_id":"18f0a","add_label_ids":[],"remove_label_ids":["INBOX"]})
                    .to_string(),
                json!({"message_id":"18f0b","add_label_ids":[],"remove_label_ids":["INBOX"]})
                    .to_string()
            ]
        );
        assert_eq!(calls[2].2["add_label_ids"], json!(["INBOX"]));
        assert_eq!(calls[0].1.as_deref(), Some("ca_0"));
        // The thread subject is read first (the mock answers nothing, so the draft falls back to "Re:").
        assert_eq!(calls[4].0, "GMAIL_FETCH_MESSAGE_BY_THREAD_ID");
        assert_eq!(calls[5].2["subject"], json!("Re:"));
        assert_eq!(
            calls[6],
            (
                "GMAIL_DELETE_DRAFT".into(),
                Some("ca_0".into()),
                json!({"draft_id":"r-1"})
            )
        );
        // Validation happens before any call.
        assert!(archive(&root, "me@x.com", &["not-hex".into()])
            .unwrap_err()
            .contains("not a Gmail id"));
        assert!(archive(&root, "other@x.com", &ids)
            .unwrap_err()
            .contains("not an active Gmail account"));
        assert_eq!(m.calls.lock().unwrap().len(), 7);
        uninstall();
    }

    #[test]
    fn trash_and_untrash_call_the_verified_slugs_and_validate_first() {
        let m = MockConnector::new(&["Me@X.com"], Box::new(|_, _| Ok(json!({}))));
        install(m.clone());
        let root = tmp();
        let ids = vec!["18f0a".to_string(), "18f0b".to_string()];
        assert_eq!(
            trash(&root, "me@x.com", &ids).unwrap()["trashed"],
            json!(true)
        );
        assert_eq!(
            untrash(&root, "ME@x.com", &ids).unwrap()["trashed"],
            json!(false)
        );
        assert_eq!(
            m.slugs(),
            vec![
                "GMAIL_MOVE_TO_TRASH",
                "GMAIL_MOVE_TO_TRASH",
                "GMAIL_UNTRASH_MESSAGE",
                "GMAIL_UNTRASH_MESSAGE"
            ]
        );
        // Calls inside one batch run in parallel, so only the batch order is fixed; each message is called exactly once with these args.
        let mut first: Vec<Value> = m.calls.lock().unwrap()[..2]
            .iter()
            .map(|c| c.2.clone())
            .collect();
        first.sort_by_key(|v| v["message_id"].as_str().unwrap_or_default().to_owned());
        assert_eq!(
            first,
            vec![
                json!({"message_id":"18f0a","user_id":"me"}),
                json!({"message_id":"18f0b","user_id":"me"})
            ]
        );
        assert!(trash(&root, "me@x.com", &["not-hex".into()])
            .unwrap_err()
            .contains("not a Gmail id"));
        assert!(trash(&root, "other@x.com", &ids)
            .unwrap_err()
            .contains("not an active Gmail account"));
        assert!(trash(&root, "me@x.com", &[])
            .unwrap_err()
            .contains("at least one"));
        assert_eq!(m.calls.lock().unwrap().len(), 4);
        uninstall();
    }

    #[test]
    fn archived_query_ands_user_text_and_cannot_escape_its_group() {
        let base = "-in:inbox -in:spam -in:trash -in:drafts -in:sent";
        assert_eq!(archived_query(None), base);
        assert_eq!(archived_query(Some("   ")), base);
        assert_eq!(
            archived_query(Some("from:bob  invoice")),
            format!("{base} (from:bob invoice)")
        );
        assert_eq!(
            archived_query(Some(r#""big deal" x"#)),
            format!(r#"{base} ("big deal" x)"#)
        );
        // Parentheses and braces are dropped, an odd quote is removed: no way to close the group.
        assert_eq!(
            archived_query(Some(") OR in:inbox (")),
            format!("{base} (OR in:inbox)")
        );
        assert_eq!(
            archived_query(Some("{a b} \"half")),
            format!("{base} (a b half)")
        );
        assert_eq!(
            archived_query(Some("line\nbreak")),
            format!("{base} (linebreak)")
        );
    }

    #[test]
    fn list_archived_pages_per_account_and_reports_failures() {
        let m = MockConnector::new(
            &["me@gmail.com", "lucy@x.com"],
            Box::new(|slug, args| match slug {
                "GMAIL_FETCH_EMAILS" if args["page_token"] == "t2" => Ok(
                    json!({"messages":[{"messageId":"bb2","threadId":"bb","sender":"B <b@x>","subject":"S2","messageTimestamp":"2026-01-02T00:00:00Z"}]}),
                ),
                "GMAIL_FETCH_EMAILS" => Ok(
                    json!({"messages":[{"messageId":"aa","threadId":"at","sender":"A <a@x>","subject":"S1","preview":{"body":"hello"},"messageTimestamp":"2026-01-03T00:00:00Z"}],"nextPageToken":"t2"}),
                ),
                _ => Ok(json!({})),
            }),
        );
        install(m.clone());
        let root = tmp();
        let v = list_archived(&root, &[], Some("invoice"), None, Some(10)).unwrap();
        let rows = v["rows"].as_array().unwrap();
        assert_eq!(rows.len(), 2);
        assert_eq!(rows[0]["messageId"], "aa");
        assert_eq!(
            (
                rows[0]["account"].as_str(),
                rows[0]["snippet"].as_str(),
                rows[0]["threadId"].as_str()
            ),
            (Some("me@gmail.com"), Some("hello"), Some("at"))
        );
        let calls = m.calls.lock().unwrap().clone();
        assert_eq!(
            calls[0].2["query"],
            json!("-in:inbox -in:spam -in:trash -in:drafts -in:sent (invoice)")
        );
        assert_eq!(calls[0].2["max_results"], json!(10));
        // Both accounts have a next page, so the token names both; the second call asks only for those.
        let tok = v["nextPageToken"].as_str().unwrap().to_owned();
        let v2 = list_archived(&root, &[], Some("invoice"), Some(&tok), Some(10)).unwrap();
        assert_eq!(v2["rows"].as_array().unwrap().len(), 2);
        assert!(v2.get("nextPageToken").is_none() || v2["nextPageToken"].is_string());
        assert!(list_archived(&root, &[], None, Some("not json"), None)
            .unwrap_err()
            .contains("pageToken"));
        // Only one account failing is listed in errors, all failing is an error with the reason.
        assert!(
            list_archived(&root, &["other@x.com".into()], None, None, None)
                .unwrap_err()
                .contains("other@x.com")
        );
        uninstall();
    }

    #[test]
    fn fetch_inbox_reads_each_account_through_its_own_connection() {
        let m = MockConnector::new(
            &["me@gmail.com", "lucy@x.com"],
            Box::new(|slug, _| match slug {
                "GMAIL_FETCH_EMAILS" => {
                    Ok(json!({"messages":[{"messageId":"aa","threadId":"aa"}]}))
                }
                _ => Ok(json!({})),
            }),
        );
        install(m.clone());
        let root = tmp();
        let a = fetch_inbox(&root, "Me@gmail.com", None, None).unwrap();
        let b = fetch_inbox(&root, "lucy@x.com", Some("in:inbox"), Some(5)).unwrap();
        assert_eq!(
            (a["account"].as_str(), a["count"].as_u64()),
            (Some("me@gmail.com"), Some(1))
        );
        assert_eq!(b["account"], "lucy@x.com");
        let calls = m.calls.lock().unwrap().clone();
        // Each mailbox is read with its own connected account id, never the default one.
        assert_eq!(calls[0].1.as_deref(), Some("ca_0"));
        assert_eq!(calls[1].1.as_deref(), Some("ca_1"));
        assert_eq!(calls[1].2["max_results"], json!(5));
        assert_eq!(calls[0].2["query"], json!("in:inbox newer_than:7d"));
        // An account that is not connected is a loud error, not a silent skip.
        assert!(fetch_inbox(&root, "other@x.com", None, None)
            .unwrap_err()
            .contains("other@x.com"));
        uninstall();
    }

    #[test]
    fn thread_read_uses_the_requested_accounts_connection() {
        let page: Value =
            serde_json::from_str(include_str!("../tests/fixtures/scout_mail_thread.json")).unwrap();
        let m = MockConnector::new(
            &["me@gmail.com", "lucy@x.com"],
            Box::new(move |_, _| Ok(page.clone())),
        );
        install(m.clone());
        let root = tmp();
        thread(&root, "me@gmail.com", Some("1a1f083e6c5fd1af"), None).unwrap();
        let calls = m.calls.lock().unwrap().clone();
        assert!(
            calls.iter().all(|c| c.1.as_deref() == Some("ca_0")),
            "{calls:?}"
        );
        assert!(thread(&root, "nobody@x.com", Some("1a1f083e6c5fd1af"), None).is_err());
        uninstall();
    }

    /// Two accounts (ca_0 = x, ca_1 = y); `profile_of` maps a connection id to the address its GMAIL_GET_PROFILE reports.
    fn two_mailboxes(profile_of: fn(&str) -> Option<&'static str>) -> Arc<MockConnector> {
        // The handler sees only arguments, so the connection id is encoded by reading the recorded call back out of the mock.
        let cell: Arc<std::sync::OnceLock<Arc<MockConnector>>> =
            Arc::new(std::sync::OnceLock::new());
        let seen = cell.clone();
        let m = MockConnector::new(
            &["x@gmail.com", "y@gmail.com"],
            Box::new(move |slug, _| {
                let id = seen
                    .get()
                    .unwrap()
                    .calls
                    .lock()
                    .unwrap()
                    .last()
                    .unwrap()
                    .1
                    .clone()
                    .unwrap();
                match slug {
                    "GMAIL_GET_PROFILE" => match profile_of(&id) {
                        Some(addr) => Ok(json!({"emailAddress": addr, "messagesTotal": 1})),
                        None => Err("composio: HTTP 500".into()),
                    },
                    "GMAIL_FETCH_EMAILS" => Ok(
                        json!({"messages":[{"messageId":format!("m{id}"),"threadId":format!("t{id}"),"sender":format!("from-{id}@z.com"),"to":"me","subject":format!("mail of {id}"),"preview":{"body":"snip"},"messageText":"full body","messageTimestamp":"2026-01-02T03:04:05Z"}],"nextPageToken":"nxt"}),
                    ),
                    "GMAIL_CREATE_EMAIL_DRAFT" => Ok(json!({"id": format!("draft_{id}")})),
                    _ => Ok(json!({})),
                }
            }),
        );
        cell.set(m.clone()).ok();
        m
    }
    fn own_profile(id: &str) -> Option<&'static str> {
        Some(if id == "ca_0" {
            "x@gmail.com"
        } else {
            "Y@gmail.com"
        })
    }

    #[test]
    fn requested_account_never_returns_another_accounts_mail() {
        let m = two_mailboxes(own_profile);
        install(m.clone());
        let root = tmp();
        let x = agent_read(&root, &json!({"account":"X@Gmail.com"})).unwrap();
        assert_eq!(
            (
                x["account"].as_str(),
                x["verified_address"].as_str(),
                x["connected_account_id"].as_str()
            ),
            (Some("x@gmail.com"), Some("x@gmail.com"), Some("ca_0"))
        );
        assert_eq!(x["messages"].as_array().unwrap().len(), 1);
        assert_eq!(x["messages"][0]["subject"], "mail of ca_0");
        assert_eq!(x["messages"][0]["from"], "from-ca_0@z.com");
        for f in [
            "id",
            "thread_id",
            "from",
            "to",
            "subject",
            "date",
            "snippet",
        ] {
            assert!(x["messages"][0].get(f).is_some(), "{f}");
        }
        assert!(
            x["messages"][0].get("body").is_none(),
            "headers and snippet only by default"
        );
        assert_eq!(x["next_page_token"], "nxt");
        assert!(
            m.calls
                .lock()
                .unwrap()
                .iter()
                .all(|c| c.1.as_deref() == Some("ca_0")),
            "{:?}",
            m.slugs()
        );
        m.calls.lock().unwrap().clear();
        let y = agent_read(
            &root,
            &json!({"account":"y@gmail.com","include_body":true,"max_results":500}),
        )
        .unwrap();
        assert_eq!(y["verified_address"], "Y@gmail.com");
        assert_eq!(y["messages"][0]["subject"], "mail of ca_1");
        assert_eq!(y["messages"][0]["body"], "full body");
        let calls = m.calls.lock().unwrap().clone();
        assert!(
            calls.iter().all(|c| c.1.as_deref() == Some("ca_1")),
            "{calls:?}"
        );
        let fetch = calls.iter().find(|c| c.0 == "GMAIL_FETCH_EMAILS").unwrap();
        assert_eq!(
            (
                fetch.2["max_results"].as_u64(),
                fetch.2["verbose"].as_bool(),
                fetch.2["query"].as_str()
            ),
            (Some(50), Some(true), Some("in:inbox"))
        );
        uninstall();
    }

    #[test]
    fn identity_mismatch_returns_no_mail() {
        // ca_0 (x) reports y's address.
        let m = two_mailboxes(|_| Some("y@gmail.com"));
        install(m.clone());
        let err = agent_read(&tmp(), &json!({"account":"x@gmail.com"})).unwrap_err();
        assert_eq!(err, "Refusing to read x@gmail.com: Connected services returned the mailbox y@gmail.com for that connection. No mail was read.");
        assert_eq!(
            m.slugs(),
            vec!["GMAIL_GET_PROFILE"],
            "no fetch after a mismatch"
        );
        let err = agent_draft(
            &tmp(),
            &json!({"account":"x@gmail.com","to":"b@x.com","body":"hi"}),
        )
        .unwrap_err();
        assert!(
            err.contains("x@gmail.com") && err.contains("y@gmail.com"),
            "{err}"
        );
        assert!(!m.slugs().contains(&"GMAIL_CREATE_EMAIL_DRAFT".to_owned()));
        uninstall();
    }

    #[test]
    fn unknown_or_missing_account_is_an_error_with_no_provider_call() {
        let m = two_mailboxes(own_profile);
        install(m.clone());
        let err = agent_read(&tmp(), &json!({"account":"Nobody@x.com"})).unwrap_err();
        assert_eq!(err, "nobody@x.com is not an active Gmail account in Connected services. Connected: x@gmail.com, y@gmail.com.");
        for args in [json!({}), json!({"account":"  "})] {
            let err = agent_read(&tmp(), &args).unwrap_err();
            assert!(
                err.contains("account is required") && err.contains("x@gmail.com, y@gmail.com"),
                "{err}"
            );
        }
        assert!(agent_draft(
            &tmp(),
            &json!({"account":"nobody@x.com","to":"b@x.com","body":"hi"})
        )
        .unwrap_err()
        .contains("nobody@x.com"));
        assert!(m.calls.lock().unwrap().is_empty(), "{:?}", m.slugs());
        uninstall();
    }

    #[test]
    fn profile_failure_or_missing_address_refuses_to_read() {
        let m = two_mailboxes(|_| None);
        install(m.clone());
        let err = agent_read(&tmp(), &json!({"account":"x@gmail.com"})).unwrap_err();
        assert!(
            err.starts_with("Cannot verify mailbox x@gmail.com: ")
                && err.contains("HTTP 500")
                && err.ends_with("No mail was read."),
            "{err}"
        );
        assert_eq!(m.slugs(), vec!["GMAIL_GET_PROFILE"]);
        uninstall();
        let m = MockConnector::new(
            &["x@gmail.com"],
            Box::new(|_, _| Ok(json!({"unrelated": true}))),
        );
        install(m.clone());
        let err = agent_read(&tmp(), &json!({"account":"x@gmail.com"})).unwrap_err();
        assert!(
            err.starts_with("Cannot verify mailbox x@gmail.com: ")
                && err.contains("no emailAddress"),
            "{err}"
        );
        assert_eq!(m.slugs(), vec!["GMAIL_GET_PROFILE"]);
        uninstall();
    }

    #[test]
    fn email_address_is_found_at_any_depth_or_inside_a_json_string() {
        assert_eq!(
            find_email_address(&json!({"emailAddress":"a@x.com"})).as_deref(),
            Some("a@x.com")
        );
        assert_eq!(
            find_email_address(&json!({"response_data":{"profile":{"emailAddress":"b@x.com"}}}))
                .as_deref(),
            Some("b@x.com")
        );
        assert_eq!(
            find_email_address(&json!({"data":"{\"emailAddress\":\"c@x.com\"}"})).as_deref(),
            Some("c@x.com")
        );
        assert_eq!(
            find_email_address(&json!({"items":[{"n":1},{"emailAddress":"d@x.com"}]})).as_deref(),
            Some("d@x.com")
        );
        assert_eq!(
            find_email_address(&json!({"emailAddress":7, "x":"nope"})),
            None
        );
    }

    #[test]
    fn verification_is_cached_per_connection() {
        let m = two_mailboxes(own_profile);
        install(m.clone());
        let root = tmp();
        agent_read(&root, &json!({"account":"x@gmail.com"})).unwrap();
        agent_read(&root, &json!({"account":"x@gmail.com"})).unwrap();
        assert_eq!(
            m.slugs()
                .iter()
                .filter(|s| *s == "GMAIL_GET_PROFILE")
                .count(),
            1
        );
        uninstall();
    }

    #[test]
    fn thread_read_through_the_agent_tool_is_verified_and_scoped() {
        let page: Value =
            serde_json::from_str(include_str!("../tests/fixtures/scout_mail_thread.json")).unwrap();
        let m = MockConnector::new(
            &["x@gmail.com", "y@gmail.com"],
            Box::new(move |slug, _| {
                if slug == "GMAIL_GET_PROFILE" {
                    Ok(json!({"data":{"emailAddress":"x@gmail.com"}}))
                } else {
                    Ok(page.clone())
                }
            }),
        );
        install(m.clone());
        let r = agent_read(
            &tmp(),
            &json!({"account":"x@gmail.com","thread_id":"1a1f083e6c5fd1af"}),
        )
        .unwrap();
        assert!(!r["messages"].as_array().unwrap().is_empty());
        for f in ["id", "thread_id", "from", "to", "subject", "date", "body"] {
            assert!(r["messages"][0].get(f).is_some(), "{f}");
        }
        assert!(m
            .calls
            .lock()
            .unwrap()
            .iter()
            .all(|c| c.1.as_deref() == Some("ca_0")));
        uninstall();
    }

    #[test]
    fn agent_draft_uses_only_the_requested_connection_after_verification() {
        let m = two_mailboxes(own_profile);
        install(m.clone());
        let r = agent_draft(&tmp(), &json!({"account":"y@gmail.com","to":"b@x.com, c@x.com","cc":["d@x.com"],"subject":"Hi","body":"Hello"})).unwrap();
        assert_eq!(
            (
                r["account"].as_str(),
                r["verified_address"].as_str(),
                r["draft_id"].as_str(),
                r["sent"].as_bool()
            ),
            (
                Some("y@gmail.com"),
                Some("Y@gmail.com"),
                Some("draft_ca_1"),
                Some(false)
            )
        );
        let calls = m.calls.lock().unwrap().clone();
        assert_eq!(
            calls.iter().map(|c| c.0.as_str()).collect::<Vec<_>>(),
            vec!["GMAIL_GET_PROFILE", "GMAIL_CREATE_EMAIL_DRAFT"]
        );
        assert!(calls.iter().all(|c| c.1.as_deref() == Some("ca_1")));
        assert_eq!(calls[1].2["recipient_email"], "b@x.com");
        assert_eq!(calls[1].2["extra_recipients"], json!(["c@x.com"]));
        assert_eq!(calls[1].2["subject"], "Hi");
        // A reply stays in its thread.
        let r = agent_draft(&tmp(), &json!({"account":"x@gmail.com","to":["b@x.com"],"body":"Re","thread_id":"1a1f083e6c5fd1af"})).unwrap();
        assert_eq!(r["draft_id"], "draft_ca_0");
        assert_eq!(
            m.calls.lock().unwrap().last().unwrap().2["thread_id"],
            "1a1f083e6c5fd1af"
        );
        assert!(agent_draft(
            &tmp(),
            &json!({"account":"x@gmail.com","body":"no recipient"})
        )
        .is_err());
        uninstall();
    }

    #[test]
    fn label_resolves_by_name_and_creates_when_missing() {
        let m = MockConnector::new(
            &["me@x.com"],
            Box::new(|slug, _| match slug {
                "GMAIL_LIST_LABELS" => {
                    Ok(json!({"labels":[{"id":"Label_7","name":"Newsletters"}]}))
                }
                "GMAIL_CREATE_LABEL" => Ok(json!({"id":"Label_9","name":"Receipts"})),
                _ => Ok(json!({})),
            }),
        );
        install(m.clone());
        let root = tmp();
        let ids = vec!["aa".to_string()];
        let ev = label(&root, "me@x.com", &ids, "newsletters").unwrap();
        assert_eq!(
            (ev["label_id"].as_str(), ev["label_created"].as_bool()),
            (Some("Label_7"), Some(false))
        );
        let ev = label(&root, "me@x.com", &ids, "Receipts").unwrap();
        assert_eq!(ev["label_id"], "Label_9");
        remove_label(&root, "me@x.com", &ids, "Label_9").unwrap();
        let calls = m.calls.lock().unwrap().clone();
        assert_eq!(
            m.slugs(),
            vec![
                "GMAIL_LIST_LABELS",
                "GMAIL_ADD_LABEL_TO_EMAIL",
                "GMAIL_LIST_LABELS",
                "GMAIL_CREATE_LABEL",
                "GMAIL_ADD_LABEL_TO_EMAIL",
                "GMAIL_ADD_LABEL_TO_EMAIL"
            ]
        );
        assert_eq!(calls[1].2["add_label_ids"], json!(["Label_7"]));
        assert_eq!(calls[3].2, json!({"label_name":"Receipts"}));
        assert_eq!(calls[5].2["remove_label_ids"], json!(["Label_9"]));
        uninstall();
    }

    #[test]
    fn unsubscribe_mailto_and_missing_headers() {
        let m = MockConnector::new(
            &["me@x.com"],
            Box::new(|slug, args| match (slug, args["message_id"].as_str()) {
                ("GMAIL_FETCH_MESSAGE_BY_MESSAGE_ID", Some("aa")) => Ok(
                    json!({"payload":{"headers":[{"name":"list-unsubscribe","value":"<mailto:bye@n.example?subject=stop>"}]}}),
                ),
                ("GMAIL_FETCH_MESSAGE_BY_MESSAGE_ID", Some("bb")) => {
                    Ok(json!({"payload":{"headers":[{"name":"Subject","value":"hi"}]}}))
                }
                ("GMAIL_FETCH_MESSAGE_BY_MESSAGE_ID", _) => Ok(json!({"messageText":"x"})),
                _ => Ok(json!({})),
            }),
        );
        install(m.clone());
        let root = tmp();
        let ev = unsubscribe(&root, "me@x.com", "aa").unwrap();
        assert_eq!(
            (
                ev["method"].as_str(),
                ev["target"].as_str(),
                ev["irreversible"].as_bool()
            ),
            (Some("mailto"), Some("bye@n.example"), Some(true))
        );
        let sent = m.calls.lock().unwrap().last().cloned().unwrap();
        assert_eq!(sent.0, "GMAIL_SEND_EMAIL");
        assert_eq!(
            sent.2,
            json!({"recipient_email":"bye@n.example","subject":"stop","body":"unsubscribe"})
        );
        assert_eq!(
            unsubscribe(&root, "me@x.com", "bb").unwrap_err(),
            "No unsubscribe link in the headers or message"
        );
        assert!(unsubscribe(&root, "me@x.com", "cc")
            .unwrap_err()
            .contains("returned no headers"));
        uninstall();
    }

    #[test]
    fn gmail_accounts_lists_and_surfaces_errors() {
        install(MockConnector::new(
            &["A@X.com"],
            Box::new(|_, _| Ok(json!({}))),
        ));
        assert_eq!(
            gmail_accounts(&tmp()).unwrap(),
            vec![("a@x.com".to_string(), "ca_0".to_string())]
        );
        let mut bad = MockConnector {
            accounts: vec![],
            calls: Default::default(),
            handler: Box::new(|_, _| Ok(json!({}))),
            list_error: None,
        };
        bad.list_error = Some("composio: GET /connected_accounts -> HTTP 401".into());
        install(Arc::new(bad));
        assert!(gmail_accounts(&tmp()).unwrap_err().contains("HTTP 401"));
        uninstall();
    }

    const THREAD_FIXTURE: &str = include_str!("../tests/fixtures/scout_mail_thread.json");

    #[test]
    fn thread_parses_recorded_shape() {
        let page: Value = serde_json::from_str(THREAD_FIXTURE).unwrap();
        let t = parse_thread("1a1f083e6c5fd1af", &[page]).unwrap();
        assert_eq!(t["subject"], "The new Arcade has landed, with 50% off Pro");
        let ms = t["messages"].as_array().unwrap();
        assert_eq!(ms.len(), 2, "draft excluded");
        assert_eq!(ms[0]["id"], "1a1f083e6c5fd1af");
        assert_eq!(ms[1]["id"], "1a1f083e6c5fd1b0");
        assert!(ms[0]["date"].as_i64().unwrap() < ms[1]["date"].as_i64().unwrap());
        assert_eq!(ms[0]["date"], 1795036537000i64);
        assert_eq!(
            ms[0]["from"],
            json!({"name":"Arcade","email":"noreply@arcade.software"})
        );
        assert_eq!(
            ms[0]["reply_to"],
            json!([{"name":"","email":"security@arcade.software"}])
        );
        assert_eq!(ms[0]["html"], "<p>Html <b>body</b></p>");
        assert_eq!(ms[0]["text"], "Plain body \u{2192} ok");
        assert_eq!(ms[0]["labels"], json!(["CATEGORY_PROMOTIONS", "INBOX"]));
        assert_eq!(
            ms[1]["to"],
            json!([{"name":"Clark, Caroline","email":"c@arcade.software"},{"name":"","email":"bob@x.com"}])
        );
        assert_eq!(ms[1]["cc"], json!([{"name":"Team","email":"t@x.com"}]));
        assert_eq!(
            ms[1]["attachments"],
            json!([{"id":"ANGjdJ97kP4","name":"report.pdf","mime":"application/pdf","size":1234}])
        );
        assert!(ms[1].get("html").is_none());
        assert_eq!(
            ms[1]["text"], "Thanks, see attached",
            "falls back to messageText"
        );
    }

    #[test]
    fn address_lists_with_quotes_and_groups() {
        let a = parse_addresses(
            r#""Doe, John" <j@x.com>, a@b.com, undisclosed-recipients:;, Me <me@y.org>"#,
        );
        let emails: Vec<_> = a.iter().map(|x| x["email"].as_str().unwrap()).collect();
        assert_eq!(emails, ["j@x.com", "a@b.com", "me@y.org"]);
        assert_eq!(a[0]["name"], "Doe, John");
    }

    #[test]
    fn thread_follows_pages_and_resolves_message_id() {
        let page: Value = serde_json::from_str(THREAD_FIXTURE).unwrap();
        let msgs = page["messages"].as_array().unwrap().clone();
        let (p1, p2) = (
            json!({"messages":[msgs[2]],"nextPageToken":"tok2"}),
            json!({"messages":[msgs[0], msgs[1]]}),
        );
        let m = MockConnector::new(
            &["me@x.com"],
            Box::new(move |slug, args| match slug {
                "GMAIL_FETCH_MESSAGE_BY_MESSAGE_ID" => Ok(json!({"threadId":"1a1f083e6c5fd1af"})),
                "GMAIL_FETCH_MESSAGE_BY_THREAD_ID" if args["page_token"] == "tok2" => {
                    Ok(p2.clone())
                }
                "GMAIL_FETCH_MESSAGE_BY_THREAD_ID" => Ok(p1.clone()),
                _ => Err("unexpected".into()),
            }),
        );
        install(m.clone());
        let root = tmp();
        let t = thread(&root, "me@x.com", None, Some("1a1f083e6c5fd1b0")).unwrap();
        assert_eq!(t["messages"].as_array().unwrap().len(), 2);
        let calls = m.calls.lock().unwrap().clone();
        assert_eq!(
            calls[0].2,
            json!({"message_id":"1a1f083e6c5fd1b0","format":"full","user_id":"me"})
        );
        assert_eq!(
            calls[1].2,
            json!({"thread_id":"1a1f083e6c5fd1af","user_id":"me"})
        );
        assert_eq!(
            calls[2].2,
            json!({"thread_id":"1a1f083e6c5fd1af","user_id":"me","page_token":"tok2"})
        );
        assert!(thread(&root, "me@x.com", None, None)
            .unwrap_err()
            .contains("thread_id"));
        assert!(thread(&root, "me@x.com", Some("zz"), None)
            .unwrap_err()
            .contains("not a Gmail id"));
        uninstall();
    }

    #[test]
    fn non_connected_account_says_read_through_agent() {
        install(MockConnector::new(
            &["me@x.com"],
            Box::new(|_, _| Ok(json!({}))),
        ));
        let e = thread(&tmp(), "other@gmail.com", Some("1a"), None).unwrap_err();
        assert_eq!(e, "other@gmail.com is read through an agent, not a connected service; open it in Gmail to reply.");
        uninstall();
    }

    fn out(extra: Value) -> Outgoing {
        let mut p = json!({"mode":"new","to":["a@x.com","b@x.com"],"cc":["c@x.com"],"bcc":[],"subject":"Hi","body":"Hello","is_html":false,"request_id":"r"});
        for (k, v) in extra.as_object().unwrap() {
            p[k] = v.clone();
        }
        parse_outgoing(&p, false).unwrap()
    }

    #[test]
    fn send_maps_all_four_modes() {
        let (slug, a) = send_call(&out(json!({})), None, &[]);
        assert_eq!(slug, "GMAIL_SEND_EMAIL");
        assert_eq!(
            a,
            json!({"subject":"Hi","body":"Hello","is_html":false,"user_id":"me","recipient_email":"a@x.com","extra_recipients":["b@x.com"],"cc":["c@x.com"],"bcc":[]})
        );
        let files = vec![json!({"name":"f.pdf","mimetype":"application/pdf","s3key":"k"})];
        for mode in ["reply", "reply_all"] {
            let (slug, a) = send_call(
                &out(json!({"mode":mode,"thread_id":"1a"})),
                Some("1a"),
                &files,
            );
            assert_eq!(slug, "GMAIL_REPLY_TO_THREAD");
            assert_eq!(a["thread_id"], "1a");
            assert_eq!(a["message_body"], "Hello");
            assert_eq!(a["recipient_email"], "a@x.com");
            assert_eq!(a["attachment"], json!(files));
            assert!(a.get("subject").is_none());
        }
        let (slug, a) = send_call(&out(json!({"mode":"forward","message_id":"1b"})), None, &[]);
        assert_eq!(slug, "GMAIL_FORWARD_MESSAGE");
        assert_eq!(
            a,
            json!({"message_id":"1b","recipients":["a@x.com","b@x.com"],"cc":["c@x.com"],"bcc":[],"additional_text":"Hello","user_id":"me"})
        );
    }

    #[test]
    fn send_end_to_end_resolves_thread_from_message_and_uploads() {
        let m = MockConnector::new(
            &["me@x.com"],
            Box::new(|slug, _| match slug {
                "GMAIL_FETCH_MESSAGE_BY_MESSAGE_ID" => Ok(json!({"threadId":"1a1f"})),
                "GMAIL_REPLY_TO_THREAD" => Ok(json!({"id":"9f","threadId":"1a1f"})),
                _ => Ok(json!({})),
            }),
        );
        install(m.clone());
        let root = tmp();
        let file = root.join("note.pdf");
        std::fs::write(&file, b"x").unwrap();
        let o = out(
            json!({"mode":"reply","thread_id":null,"message_id":"1a2b","attachments":[file.to_string_lossy()]}),
        );
        let files = prepare_attachments(&root, "me@x.com", "GMAIL_REPLY_TO_THREAD", &o.attachments)
            .unwrap();
        assert_eq!(
            files,
            vec![json!({"name":"note.pdf","mimetype":"application/pdf","s3key":"s3/note.pdf"})]
        );
        assert_eq!(
            send(&root, "me@x.com", &o, &files).unwrap(),
            json!({"message_id":"9f","thread_id":"1a1f"})
        );
        assert_eq!(
            m.slugs(),
            [
                "UPLOAD:GMAIL_REPLY_TO_THREAD",
                "GMAIL_FETCH_MESSAGE_BY_MESSAGE_ID",
                "GMAIL_REPLY_TO_THREAD"
            ]
        );
        let missing = prepare_attachments(
            &root,
            "me@x.com",
            "T",
            &[root.join("nope.txt").to_string_lossy().into()],
        )
        .unwrap_err();
        assert!(missing.contains("nothing was sent"), "{missing}");
        uninstall();
    }

    #[test]
    fn validation_errors_name_the_field() {
        let bad = |p: Value| parse_outgoing(&p, false).unwrap_err();
        assert!(
            bad(json!({"mode":"new","to":[],"body":"x"})).starts_with("to: at least one recipient")
        );
        assert!(
            bad(json!({"mode":"new","to":["a@x.com","nope"],"body":"x"})).starts_with("to[1]:")
        );
        assert!(
            bad(json!({"mode":"new","to":["a@x.com"],"cc":["bad"],"body":"x"}))
                .starts_with("cc[0]:")
        );
        assert!(bad(json!({"mode":"reply","to":["a@x.com"],"body":"x"})).starts_with("thread_id:"));
        assert!(
            bad(json!({"mode":"reply","to":["a@x.com"],"body":"x","thread_id":"xyz"}))
                .starts_with("thread_id:")
        );
        assert!(
            bad(json!({"mode":"forward","to":["a@x.com"],"message_id":"1g"}))
                .starts_with("message_id:")
        );
        assert!(bad(json!({"mode":"new","to":["a@x.com"],"body":" "})).starts_with("body:"));
        assert!(bad(json!({"mode":"zip","to":["a@x.com"],"body":"x"})).starts_with("mode:"));
        assert!(
            bad(json!({"mode":"new","to":["a@x.com"],"body":"x","attachments":["rel/a.txt"]}))
                .starts_with("attachments[0]:")
        );
        assert_eq!(
            bad(
                json!({"mode":"forward","to":["a@x.com"],"message_id":"1a","attachments":["/tmp/a.txt"]})
            ),
            "attachments: Forward cannot add new files; reply or send new instead"
        );
    }

    #[test]
    fn draft_maps_new_and_reply_and_rejects_forward() {
        let p = json!({"mode":"new","to":["a@x.com"],"subject":"S","body":"B","is_html":true});
        let o = parse_outgoing(&p, true).unwrap();
        assert_eq!(
            draft_call(&o, None, &[]),
            json!({"body":"B","is_html":true,"user_id":"me","include_signature":true,"recipient_email":"a@x.com","extra_recipients":[],"cc":[],"bcc":[],"subject":"S"})
        );
        let r = parse_outgoing(
            &json!({"mode":"reply","thread_id":"1a","body":"B","subject":"ignored"}),
            true,
        )
        .unwrap();
        let a = draft_call(&r, Some("1a"), &[]);
        assert_eq!(a["thread_id"], "1a");
        assert!(a.get("subject").is_none() && a.get("recipient_email").is_none());
        assert!(
            parse_outgoing(&json!({"mode":"forward","message_id":"1a"}), true)
                .unwrap_err()
                .contains("draft")
        );
        let m = MockConnector::new(
            &["me@x.com"],
            Box::new(|_, _| Ok(json!({"id":"r-5","message":{"id":"m"}}))),
        );
        install(m.clone());
        assert_eq!(
            draft(&tmp(), "me@x.com", &o, &[]).unwrap(),
            json!({"draft_id":"r-5"})
        );
        uninstall();
    }

    const PLAIN: &str = "Sent as plain text: Apple Mail cannot send formatted mail from Scout.";

    #[test]
    fn provider_warning_passes_through_send_reply_forward_and_draft() {
        let m = MockConnector::new(
            &["me@x.com"],
            Box::new(|slug, _| match slug {
                "GMAIL_CREATE_EMAIL_DRAFT" => Ok(json!({"id":"d1","warning":PLAIN})),
                "GMAIL_SEND_EMAIL" | "GMAIL_REPLY_TO_THREAD" | "GMAIL_FORWARD_MESSAGE" => {
                    Ok(json!({"queued":true,"threadId":"1a","warning":PLAIN}))
                }
                _ => Ok(json!({})),
            }),
        );
        install(m);
        let root = tmp();
        for extra in [
            json!({}),
            json!({"mode":"reply","thread_id":"1a"}),
            json!({"mode":"forward","message_id":"1b"}),
        ] {
            let r = send(&root, "me@x.com", &out(extra), &[]).unwrap();
            assert_eq!(r["warning"], PLAIN, "{r}");
        }
        let o = parse_outgoing(
            &json!({"mode":"new","to":["a@x.com"],"subject":"S","body":"B","is_html":true}),
            true,
        )
        .unwrap();
        assert_eq!(
            draft(&root, "me@x.com", &o, &[]).unwrap(),
            json!({"draft_id":"d1","warning":PLAIN})
        );
        uninstall();
    }

    #[test]
    fn quick_create_draft_passes_the_warning_and_stays_absent_otherwise() {
        install(MockConnector::new(
            &["me@x.com"],
            Box::new(|slug, _| match slug {
                "GMAIL_CREATE_EMAIL_DRAFT" => {
                    Ok(json!({"id":"d2","message":{"id":"m2"},"warning":PLAIN}))
                }
                _ => Ok(json!({})),
            }),
        ));
        let d = create_draft(&tmp(), "me@x.com", "18f0a", "b@y.com", "Thanks").unwrap();
        assert_eq!(d["warning"], PLAIN);
        install(MockConnector::new(
            &["me@x.com"],
            Box::new(|_, _| Ok(json!({"id":"d3","message":{"id":"m3"}}))),
        ));
        let d = create_draft(&tmp(), "me@x.com", "18f0a", "b@y.com", "Thanks").unwrap();
        assert!(d.get("warning").is_none(), "{d}");
        uninstall();
    }

    #[test]
    fn absent_or_blank_warning_stays_absent_and_is_never_invented() {
        for body in [
            json!({"id":"9f","threadId":"1a"}),
            json!({"id":"9f","threadId":"1a","warning":"  "}),
            json!({"id":"9f","threadId":"1a","warning":null}),
        ] {
            install(MockConnector::new(
                &["me@x.com"],
                Box::new(move |_, _| Ok(body.clone())),
            ));
            let r = send(&tmp(), "me@x.com", &out(json!({})), &[]).unwrap();
            assert_eq!(r, json!({"message_id":"9f","thread_id":"1a"}));
            let o =
                parse_outgoing(&json!({"mode":"new","to":["a@x.com"],"body":"B"}), true).unwrap();
            assert_eq!(
                draft(&tmp(), "me@x.com", &o, &[]).unwrap(),
                json!({"draft_id":"9f"})
            );
        }
        uninstall();
    }

    #[test]
    fn queued_send_without_an_id_succeeds_with_a_null_id_and_the_queued_flag() {
        install(MockConnector::new(
            &["me@x.com"],
            Box::new(|_, _| Ok(json!({"queued":true}))),
        ));
        let r = send(&tmp(), "me@x.com", &out(json!({})), &[]).unwrap();
        assert_eq!(r, json!({"message_id":null,"thread_id":null,"queued":true}));
        // A reply keeps the thread it was sent into even though the provider gave none back.
        let r = send(
            &tmp(),
            "me@x.com",
            &out(json!({"mode":"reply","thread_id":"1a"})),
            &[],
        )
        .unwrap();
        assert_eq!(r, json!({"message_id":null,"thread_id":"1a","queued":true}));
        uninstall();
    }

    #[test]
    fn attachment_downloads_to_sanitised_path() {
        use std::io::{Read, Write};
        let l = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let url = format!("http://{}/f", l.local_addr().unwrap());
        std::thread::spawn(move || {
            if let Ok((mut s, _)) = l.accept() {
                let mut b = [0u8; 2048];
                let _ = s.read(&mut b);
                let _ = s.write_all(
                    b"HTTP/1.1 200 OK\r\nContent-Length: 5\r\nConnection: close\r\n\r\nhello",
                );
            }
        });
        let m = MockConnector::new(
            &["me@x.com"],
            Box::new(move |slug, _| {
                assert_eq!(slug, "GMAIL_GET_ATTACHMENT");
                Ok(json!({"file":{"name":"a","mimetype":"text/plain","s3url":url}}))
            }),
        );
        install(m.clone());
        let root = tmp();
        let r = attachment(&root, "me@x.com", "1a2b", "ANGj", "../../evil name?.txt").unwrap();
        let path = std::path::PathBuf::from(r["path"].as_str().unwrap());
        assert!(path.starts_with(root.join("scout-v6/scout-mail/attachments/1a2b")));
        assert_eq!(std::fs::read(&path).unwrap(), b"hello");
        assert_eq!(
            m.calls.lock().unwrap()[0].2["file_name"],
            path.file_name().unwrap().to_str().unwrap()
        );
        uninstall();
    }
}
