//! Host commands for the Scout mail pane on a services-connected Gmail account: read a thread,
//! save an attachment, send and draft. Reading and composing logic lives in `scout_mail.rs`; sends and
//! drafts run inside the idempotent `operations::run` envelope keyed by `request_id`.
//!
//! Params are snake_case JSON (`{account, thread_id, ...}`); every failure is an error string.
use crate::operations;
use crate::runtime::Runtime;
use crate::scout_mail::{self, Outgoing};
use serde_json::{json, Value};

type R<T> = Result<T, String>;

/// Every Scout mail host command. Desktop window only: the phone companion's operation allowlist (`companion_operations::validate`) has no `scout_*` entry.
pub const HOST_COMMANDS: &[&str] = &[
    "scout_list_archived",
    "scout_mail_thread",
    "scout_mail_attachment",
    "scout_mail_send",
    "scout_mail_draft",
    "scout_mail_archive",
];

pub fn is_host_command(m: &str) -> bool {
    HOST_COMMANDS.contains(&m)
}

fn account(p: &Value) -> R<&str> {
    p["account"]
        .as_str()
        .map(str::trim)
        .filter(|a| !a.is_empty())
        .ok_or_else(|| "account: missing".to_string())
}
fn opt<'a>(p: &'a Value, k: &str) -> Option<&'a str> {
    p[k].as_str().map(str::trim).filter(|s| !s.is_empty())
}
fn req<'a>(p: &'a Value, k: &str) -> R<&'a str> {
    opt(p, k).ok_or_else(|| format!("{k}: missing"))
}

pub fn host_call(rt: &Runtime, method: &str, p: &Value) -> R<Value> {
    let root = rt.root_dir();
    match method {
        "scout_list_archived" => {
            let mut accounts: Vec<String> = p["accounts"]
                .as_array()
                .into_iter()
                .flatten()
                .filter_map(Value::as_str)
                .map(str::to_owned)
                .collect();
            accounts.extend(opt(p, "account").map(str::to_owned));
            scout_mail::list_archived(
                &root,
                &accounts,
                opt(p, "query"),
                opt(p, "pageToken"),
                p["pageSize"].as_u64(),
            )
        }
        "scout_mail_thread" => scout_mail::thread(
            &root,
            account(p)?,
            opt(p, "thread_id"),
            opt(p, "message_id"),
        ),
        "scout_mail_attachment" => scout_mail::attachment(
            &root,
            account(p)?,
            req(p, "message_id")?,
            req(p, "attachment_id")?,
            opt(p, "name").unwrap_or("attachment"),
        ),
        "scout_mail_send" => compose(rt, p, "services_gmail_send", true),
        "scout_mail_draft" => compose(rt, p, "services_gmail_draft", false),
        "scout_mail_archive" => archive(rt, p),
        other => Err(format!("Unknown Scout mail command {other}")),
    }
}

/// Validates, uploads attachments (not a write: a failure here sends nothing and leaves no claim), then runs
/// the send or draft as an operations claim. A held or interrupted earlier attempt is an error, never a silent success.
fn compose(rt: &Runtime, p: &Value, tool: &str, send: bool) -> R<Value> {
    let acct = account(p)?.to_lowercase();
    let o: Outgoing = scout_mail::parse_outgoing(p, !send)?;
    let request_id = opt(p, "request_id");
    if send && request_id.is_none() {
        return Err("request_id: required so a retry cannot send twice".into());
    }
    let root = rt.root_dir();
    scout_mail::open_connected(&root, &acct)?;
    let files = scout_mail::prepare_attachments(
        &root,
        &acct,
        if send {
            "GMAIL_SEND_EMAIL"
        } else {
            "GMAIL_CREATE_EMAIL_DRAFT"
        },
        &o.attachments,
    )?;
    let mut args = p.clone();
    args["account"] = json!(acct);
    let ctx = crate::mcp::Context {
        project: None,
        thread: None,
    };
    let v = operations::run(rt, tool, args, &ctx, |_| {
        if send {
            scout_mail::send(&root, &acct, &o, &files)
        } else {
            scout_mail::draft(&root, &acct, &o, &files)
        }
    })?;
    if v["held"] == json!(true) {
        return Err(format!(
            "Held: {}",
            v["reason"].as_str().unwrap_or("not allowed")
        ));
    }
    if v["replayed"] == json!(true) && v.get("state").is_some_and(|s| s != "executed") {
        return Err(format!(
            "An earlier attempt ended {}; check the mailbox before trying again",
            v["state"]
        ));
    }
    Ok(v)
}

/// Archives (removes INBOX from) the given messages of one account inside the idempotent operations envelope.
/// A held or interrupted earlier attempt is an error, and every failure names the account.
fn archive(rt: &Runtime, p: &Value) -> R<Value> {
    let acct = account(p)?.to_lowercase();
    let ids: Vec<String> = p["message_ids"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(Value::as_str)
        .map(|s| s.trim().to_owned())
        .collect();
    let request_id = opt(p, "request_id")
        .ok_or_else(|| "request_id: required so a retry cannot archive twice".to_string())?;
    let root = rt.root_dir();
    scout_mail::open_connected(&root, &acct)
        .map_err(|e| format!("Archive failed for {acct}: {e}"))?;
    let args = json!({"account": acct, "message_ids": ids, "request_id": request_id});
    let ctx = crate::mcp::Context {
        project: None,
        thread: None,
    };
    let v = operations::run(rt, "services_gmail_modify", args, &ctx, |_| {
        scout_mail::archive_each(&root, &acct, &ids)
    })
    .map_err(|e| format!("Archive failed for {acct}: {e}"))?;
    if v["held"] == json!(true) {
        return Err(format!(
            "Archive held for {acct}: {}",
            v["reason"].as_str().unwrap_or("not allowed")
        ));
    }
    if v["replayed"] == json!(true) && v.get("state").is_some_and(|s| s != "executed") {
        return Err(format!("Archive for {acct}: an earlier attempt ended {}; check the mailbox before trying again", v["state"]));
    }
    Ok(v)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::scout_mail::test_support::{install, MockConnector};

    fn rt() -> Runtime {
        let d =
            std::env::temp_dir().join(format!("scout-mail-host-{}", uuid::Uuid::new_v4().simple()));
        std::fs::create_dir_all(&d).unwrap();
        Runtime::open(d).unwrap()
    }

    #[test]
    fn queued_send_and_draft_warning_survive_the_operations_envelope_and_replay() {
        let warn = "Sent as plain text: Apple Mail cannot send formatted mail from Scout.";
        let m = MockConnector::new(
            &["me@x.com"],
            Box::new(move |slug, _| match slug {
                "GMAIL_CREATE_EMAIL_DRAFT" => Ok(json!({"id":"d1","warning":warn})),
                _ => Ok(json!({"queued":true,"warning":warn})),
            }),
        );
        install(m);
        let rt = rt();
        let p = json!({"account":"me@x.com","mode":"new","to":["a@x.com"],"subject":"S","body":"B","is_html":false,"request_id":"rq-1"});
        let v = host_call(&rt, "scout_mail_send", &p).unwrap();
        assert_eq!(
            (
                v["queued"].clone(),
                v["warning"].clone(),
                v["message_id"].clone()
            ),
            (json!(true), json!(warn), Value::Null),
            "{v}"
        );
        let again = host_call(&rt, "scout_mail_send", &p).unwrap();
        assert_eq!(
            (
                again["replayed"].clone(),
                again["warning"].clone(),
                again["queued"].clone()
            ),
            (json!(true), json!(warn), json!(true)),
            "{again}"
        );
        let d = host_call(&rt, "scout_mail_draft", &json!({"account":"me@x.com","mode":"new","to":["a@x.com"],"subject":"S","body":"B","is_html":false,"request_id":"rq-2"})).unwrap();
        assert_eq!(
            (d["draft_id"].clone(), d["warning"].clone()),
            (json!("d1"), json!(warn)),
            "{d}"
        );
    }

    #[test]
    fn archive_is_a_host_command_and_requires_request_id_and_account() {
        assert!(is_host_command("scout_mail_archive"));
        let rt = rt();
        let e = host_call(
            &rt,
            "scout_mail_archive",
            &json!({"account":"me@x.com","message_ids":["18f0a"]}),
        )
        .unwrap_err();
        assert!(e.contains("request_id"), "{e}");
        let e = host_call(
            &rt,
            "scout_mail_archive",
            &json!({"message_ids":["18f0a"],"request_id":"r"}),
        )
        .unwrap_err();
        assert!(e.contains("account"), "{e}");
    }

    #[test]
    fn archive_runs_once_per_request_id_and_names_the_account_on_failure() {
        let m = MockConnector::new(&["Me@X.com"], Box::new(|_, _| Ok(json!({}))));
        install(m.clone());
        let rt = rt();
        let p = json!({"account":"ME@x.com","message_ids":["18f0a","18f0b"],"request_id":"req-1"});
        let v = host_call(&rt, "scout_mail_archive", &p).unwrap();
        assert_eq!(v["removed_labels"], json!(["INBOX"]), "{v}");
        let again = host_call(&rt, "scout_mail_archive", &p).unwrap();
        assert_eq!(again["replayed"], json!(true));
        assert_eq!(
            m.calls.lock().unwrap().len(),
            2,
            "replay must not archive again"
        );
        let e = host_call(
            &rt,
            "scout_mail_archive",
            &json!({"account":"other@y.com","message_ids":["18f0a"],"request_id":"req-2"}),
        )
        .unwrap_err();
        assert!(e.contains("other@y.com"), "{e}");
        let e = host_call(
            &rt,
            "scout_mail_archive",
            &json!({"account":"me@x.com","message_ids":["zz"],"request_id":"req-3"}),
        )
        .unwrap_err();
        assert!(e.contains("me@x.com") && e.contains("zz"), "{e}");
    }

    #[test]
    fn archive_partial_failure_is_a_recorded_result_and_replays_without_rerunning() {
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
        let rt = rt();
        let p = json!({"account":"me@x.com","message_ids":["18f0a","0bad"],"request_id":"req-p"});
        let v = host_call(&rt, "scout_mail_archive", &p).unwrap();
        assert_eq!(v["archived"], json!(["18f0a"]), "{v}");
        assert_eq!(v["failed"][0]["id"], json!("0bad"), "{v}");
        let again = host_call(&rt, "scout_mail_archive", &p).unwrap();
        assert_eq!(again["replayed"], json!(true));
        assert_eq!(again["archived"], json!(["18f0a"]), "{again}");
        assert_eq!(m.calls.lock().unwrap().len(), 2);
    }
}
