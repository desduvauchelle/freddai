//! Everything above `ScriptRunner`, driven through the scripted fake Mail. The `scout_mail` functions used here are the real ones.
use super::{
    fake::*,
    ids,
    ops::{html_to_plain, upload},
    *,
};
use crate::{
    connectors,
    scout_mail::{
        self,
        test_support::{install, uninstall},
        Mode, Outgoing,
    },
};
use base64::{engine::general_purpose::STANDARD, Engine};

const ME: &str = "me@gmail.com";
const ICLOUD: &str = "me@icloud.com";

fn tmp() -> PathBuf {
    let d = std::env::temp_dir().join(format!("scout-applemail-{}", uuid::Uuid::new_v4().simple()));
    std::fs::create_dir_all(&d).unwrap();
    d
}
fn cred(account: &str, enabled: bool) -> String {
    json!({"account": account, "enabled": enabled}).to_string()
}
fn now_ms() -> i64 {
    chrono::Utc::now().timestamp_millis()
}
fn ago(secs: i64) -> i64 {
    now_ms() - secs * 1000
}
fn gmail_sid() -> String {
    service_id(GMAIL_ACCOUNT)
}
fn hid(rfc: &str) -> String {
    ids::hash32(rfc)
}

struct Env {
    root: PathBuf,
    fake: Arc<FakeMail>,
    conn: Arc<AppleMail>,
}
impl Drop for Env {
    fn drop(&mut self) {
        uninstall();
    }
}
/// A connector over a fake Mail with the Gmail account enabled, installed as the scout_mail connector.
fn env() -> Env {
    let root = tmp();
    let fake = Arc::new(FakeMail::new());
    let conn = Arc::new(AppleMail::with_runner(&root, fake.clone()));
    conn.set_credential(Some(&cred(GMAIL_ACCOUNT, true)))
        .unwrap();
    install(conn.clone());
    Env { root, fake, conn }
}
impl Env {
    fn call(&self, slug: &str, args: Value) -> Result<Value> {
        self.conn
            .execute_tool("gmail", slug, Some(&gmail_sid()), args)
    }
    fn enable_icloud(&self) {
        self.conn
            .set_credential(Some(&cred(ICLOUD_ACCOUNT, true)))
            .unwrap();
    }
    /// Lists the inbox so the index knows the messages.
    fn list_inbox(&self) -> Value {
        scout_mail::fetch_inbox(&self.root, ME, Some("in:inbox newer_than:7d"), Some(100)).unwrap()
    }
}

fn inbox_msg(
    e: &Env,
    rfc: &str,
    from: &str,
    subject: &str,
    refs: Option<&str>,
    age_secs: i64,
    unread: bool,
) {
    e.fake.add_gmail_inbox(
        rfc,
        source(
            rfc,
            from,
            subject,
            refs,
            None,
            &format!("Body of {subject}"),
        ),
        ago(age_secs),
        unread,
    );
}

// ------------------------------------------------------------------ accounts

#[test]
fn account_discovery_lists_only_accounts_enabled_in_mail_with_scouts_choice() {
    let e = env();
    let v = e.conn.accounts_json().unwrap();
    let a = v["accounts"].as_array().unwrap();
    assert_eq!(
        a.len(),
        2,
        "the account switched off in Mail is not listed: {v}"
    );
    assert_eq!(
        a[0],
        json!({"id": GMAIL_ACCOUNT, "name": "Work", "email": ME, "enabled": true})
    );
    assert_eq!(
        a[1],
        json!({"id": ICLOUD_ACCOUNT, "name": "iCloud", "email": ICLOUD, "enabled": false}),
        "email is lowercased"
    );
}

#[test]
fn enable_disable_and_json_validation() {
    let e = env();
    let c = &e.conn;
    assert!(c.configured());
    c.verify().unwrap();
    let list = c.list().unwrap();
    assert_eq!(list.len(), 1);
    let s = &list[0];
    assert_eq!(
        (
            s.id.as_str(),
            s.provider.as_str(),
            s.toolkit.as_str(),
            s.label.as_str()
        ),
        (gmail_sid().as_str(), "apple_mail", "gmail", "Apple Mail")
    );
    assert_eq!(
        (s.account.as_deref(), s.status),
        (Some(ME), ServiceStatus::Active)
    );
    assert!(s.connected_at.is_some() && s.last_error.is_none());
    assert!(s.id.starts_with("applemail-") && s.id.len() == 22);
    let file: Value = serde_json::from_str(
        &std::fs::read_to_string(e.root.join("connectors/apple-mail-accounts.json")).unwrap(),
    )
    .unwrap();
    assert_eq!(file["accounts"][0]["id"], GMAIL_ACCOUNT);
    assert_eq!(file["accounts"][0]["email"], ME);
    assert!(file["accounts"][0]["enabledAt"].is_string());
    let first_at = file["accounts"][0]["enabledAt"].clone();

    // list() reads the file only: no script runs.
    let before = e.fake.with(|s| s.calls.len());
    c.list().unwrap();
    c.configured();
    c.verify().unwrap();
    assert_eq!(e.fake.with(|s| s.calls.len()), before);

    // enabling again keeps the original enabled-at
    c.set_credential(Some(&cred(GMAIL_ACCOUNT, true))).unwrap();
    let again: Value = serde_json::from_str(
        &std::fs::read_to_string(e.root.join("connectors/apple-mail-accounts.json")).unwrap(),
    )
    .unwrap();
    assert_eq!(again["accounts"][0]["enabledAt"], first_at);
    assert_eq!(again["accounts"].as_array().unwrap().len(), 1);

    // validation
    assert!(c
        .set_credential(Some("not json"))
        .unwrap_err()
        .contains("must be JSON"));
    assert!(c
        .set_credential(Some("{}"))
        .unwrap_err()
        .contains("\"account\""));
    assert!(c
        .set_credential(Some(r#"{"account":"x"}"#))
        .unwrap_err()
        .contains("\"enabled\""));
    assert!(c
        .set_credential(Some(&cred("NOPE", true)))
        .unwrap_err()
        .contains("not one of the enabled accounts"));
    assert!(
        c.set_credential(Some(&cred("ACC-OFF", true)))
            .unwrap_err()
            .contains("not one of the enabled accounts"),
        "disabled in Mail"
    );
    assert!(c
        .set_credential(Some(&cred("NOPE", false)))
        .unwrap_err()
        .contains("not one of the accounts"));
    c.set_credential(Some(&cred(ICLOUD_ACCOUNT, false)))
        .unwrap(); // known to Mail, not enabled: nothing to do

    // second account, then disable one, then disconnect the other
    c.set_credential(Some(&cred(ICLOUD_ACCOUNT, true))).unwrap();
    assert_eq!(c.list().unwrap().len(), 2);
    c.set_credential(Some(&cred(GMAIL_ACCOUNT, false))).unwrap();
    let l = c.list().unwrap();
    assert_eq!(l.len(), 1);
    assert_eq!(l[0].account.as_deref(), Some(ICLOUD));
    assert!(c
        .disconnect("applemail-000000000000")
        .unwrap_err()
        .contains("no account"));
    c.disconnect(&service_id(ICLOUD_ACCOUNT)).unwrap();
    assert!(!c.configured());
    assert!(c
        .verify()
        .unwrap_err()
        .contains("no Mail account is enabled"));

    // None disables everything
    c.set_credential(Some(&cred(GMAIL_ACCOUNT, true))).unwrap();
    c.set_credential(Some(&cred(ICLOUD_ACCOUNT, true))).unwrap();
    c.set_credential(None).unwrap();
    assert!(!c.configured() && c.list().unwrap().is_empty());
    assert!(!e.root.join("connectors/apple-mail-accounts.json").exists());
}

#[test]
fn static_connector_surface() {
    let e = env();
    let c = &e.conn;
    assert_eq!(c.id(), "apple_mail");
    assert_eq!(
        c.toolkits(),
        vec![ToolkitInfo {
            slug: "gmail".into(),
            label: "Apple Mail".into(),
            kinds: vec!["email".into()]
        }]
    );
    assert!(c
        .connect("gmail")
        .unwrap_err()
        .contains("Mail accounts list"));
    assert!(c.mcp_server(ToolAccess::Full).unwrap().is_none());
    assert!(c.secrets().unwrap().is_empty());
    assert!(c
        .execute_tool("slack", "X", None, json!({}))
        .unwrap_err()
        .contains("only implements gmail"));
    assert!(c
        .execute_tool("gmail", "GMAIL_NOPE", None, json!({}))
        .unwrap_err()
        .contains("not supported"));
    assert!(c
        .execute_tool(
            "gmail",
            "GMAIL_LIST_LABELS",
            Some("applemail-bogus"),
            json!({})
        )
        .unwrap_err()
        .contains("no account with connection id"));
}

#[test]
fn disabling_an_account_forgets_its_index() {
    let e = env();
    inbox_msg(&e, "a@x", "a@x.com", "Hello", None, 100, true);
    e.list_inbox();
    assert!(e
        .conn
        .index()
        .get(GMAIL_ACCOUNT, &hid("a@x"))
        .unwrap()
        .is_some());
    e.conn
        .set_credential(Some(&cred(GMAIL_ACCOUNT, false)))
        .unwrap();
    assert!(e
        .conn
        .index()
        .get(GMAIL_ACCOUNT, &hid("a@x"))
        .unwrap()
        .is_none());
}

#[test]
fn host_command_returns_accounts_json_and_is_registered() {
    assert!(connectors::is_host_command(
        "connectors_apple_mail_accounts"
    ));
    // The real osascript is not used here: AppleMail::new on macOS would run it, so only the fake-backed method is exercised.
    let e = env();
    let v = e.conn.accounts_json().unwrap();
    assert!(v["accounts"][0]["id"].is_string() && v["accounts"][0]["enabled"].is_boolean());
}

#[test]
fn accounts_errors_are_returned_as_errors() {
    let e = env();
    e.fake.fail_op(
        "accounts",
        &runner::map_failure(
            "accounts",
            "execution error: Not authorized to send Apple events to Mail. (-1743)",
        ),
    );
    let err = e.conn.accounts_json().unwrap_err();
    assert!(
        err.starts_with("apple_mail: accounts:") && err.contains("not allowed to control Mail"),
        "{err}"
    );
}

// ------------------------------------------------------------------ fetch emails: rows and paging

#[test]
fn fetch_emails_rows_have_the_scout_shape() {
    let e = env();
    inbox_msg(
        &e,
        "root@x",
        "Ann <ann@x.com>",
        "Quarterly numbers",
        None,
        300,
        true,
    );
    inbox_msg(
        &e,
        "reply@x",
        "Bob <bob@y.com>",
        "Re: Quarterly numbers",
        Some("<root@x> <other@x>"),
        200,
        false,
    );
    let v = e
        .call(
            "GMAIL_FETCH_EMAILS",
            json!({"query": "in:inbox newer_than:7d", "max_results": 50, "user_id": "me"}),
        )
        .unwrap();
    let m = v["messages"].as_array().unwrap();
    assert_eq!(m.len(), 2);
    assert!(v.get("nextPageToken").is_none());
    // newest first
    assert_eq!(m[0]["subject"], "Re: Quarterly numbers");
    assert_eq!(m[0]["messageId"], hid("reply@x"));
    assert_eq!(m[0]["id"], hid("reply@x"));
    assert_eq!(
        m[0]["threadId"],
        hid("root@x"),
        "thread root is the first References id"
    );
    assert_eq!(m[0]["sender"], "Bob <bob@y.com>");
    assert_eq!(m[0]["labelIds"], json!(["INBOX"]));
    assert_eq!(m[1]["labelIds"], json!(["INBOX", "UNREAD"]));
    assert_eq!(
        m[1]["threadId"],
        hid("root@x"),
        "a root message is its own thread"
    );
    assert_eq!(m[1]["snippet"], "Body of Quarterly numbers");
    assert!(m[1]["messageTimestamp"].as_str().unwrap().ends_with('Z'));
    assert!(
        scout_mail::is_hex_id(m[0]["messageId"].as_str().unwrap())
            && scout_mail::is_hex_id(m[0]["threadId"].as_str().unwrap())
    );
    // the pipeline's own row parser accepts them
    let row = scout_mail::row_of(ME, &m[1]).unwrap();
    assert_eq!(row["messageId"], hid("root@x"));
    // listing is bulk: one list + one sources call for the whole page
    assert_eq!(e.fake.calls_of("list").len(), 1);
    assert_eq!(e.fake.calls_of("sources").len(), 1);
    assert_eq!(
        e.fake.calls_of("sources")[0]["items"]
            .as_array()
            .unwrap()
            .len(),
        2
    );
    // the index now knows them
    assert_eq!(
        e.conn
            .index()
            .get(GMAIL_ACCOUNT, &hid("reply@x"))
            .unwrap()
            .unwrap()
            .thread_id,
        hid("root@x")
    );
}

#[test]
fn fetch_emails_pages_with_a_stable_bound_not_an_offset() {
    let e = env();
    // three distinct times, two of them identical (tie broken by message id)
    let t = ago(1000);
    e.fake.add_gmail_inbox(
        "c@x",
        source("c@x", "c@x.com", "C", None, None, "c"),
        ago(100),
        false,
    );
    e.fake.add_gmail_inbox(
        "b2@x",
        source("b2@x", "b@x.com", "B2", None, None, "b"),
        t,
        false,
    );
    e.fake.add_gmail_inbox(
        "b1@x",
        source("b1@x", "b@x.com", "B1", None, None, "b"),
        t,
        false,
    );
    e.fake.add_gmail_inbox(
        "a@x",
        source("a@x", "a@x.com", "A", None, None, "a"),
        ago(2000),
        false,
    );
    let q = |token: Option<&str>| {
        let mut a = json!({"query": "in:inbox newer_than:7d", "max_results": 2});
        if let Some(t) = token {
            a["page_token"] = json!(t);
        }
        e.call("GMAIL_FETCH_EMAILS", a).unwrap()
    };
    let p1 = q(None);
    let subjects = |v: &Value| {
        v["messages"]
            .as_array()
            .unwrap()
            .iter()
            .map(|m| m["subject"].as_str().unwrap().to_owned())
            .collect::<Vec<_>>()
    };
    assert_eq!(subjects(&p1), ["C", "B2"]);
    let tok = p1["nextPageToken"].as_str().expect("more pages").to_owned();
    assert!(tok.starts_with("am1:"));
    // new mail arriving between pages does not shift the next page
    e.fake.add_gmail_inbox(
        "new@x",
        source("new@x", "n@x.com", "NEW", None, None, "n"),
        ago(1),
        true,
    );
    let p2 = q(Some(&tok));
    assert_eq!(subjects(&p2), ["B1", "A"]);
    assert!(
        p2.get("nextPageToken").is_none(),
        "no token on the last page"
    );
    assert!(e
        .call(
            "GMAIL_FETCH_EMAILS",
            json!({"query": "in:inbox newer_than:7d", "page_token": "o2"})
        )
        .unwrap_err()
        .contains("not a token from this provider"));
}

#[test]
fn fetch_emails_handles_the_queries_scout_sends() {
    let e = env();
    inbox_msg(
        &e,
        "n1@x",
        "News <news@x.com>",
        "Weekly newsletter digest",
        None,
        100,
        true,
    );
    inbox_msg(&e, "p1@x", "Pat <pat@x.com>", "Lunch?", None, 200, true);
    let after = (ago(3600) / 1000).to_string();
    let rows = |q: &str| {
        e.call(
            "GMAIL_FETCH_EMAILS",
            json!({"query": q, "max_results": 100}),
        )
        .map(|v| v["messages"].as_array().unwrap().len())
    };
    assert_eq!(rows(&format!("in:inbox after:{after}")).unwrap(), 2);
    assert_eq!(rows("in:inbox after:99999999999").unwrap(), 0);
    // newsletter poll: category:promotions is dropped inside the OR group, the other words still match
    assert_eq!(
        rows("in:inbox {category:promotions unsubscribe newsletter digest}").unwrap(),
        1
    );
    // as a required term it is a loud error naming the term
    let err = rows("in:inbox category:promotions").unwrap_err();
    assert!(
        err.contains("category:promotions") && err.starts_with("apple_mail:"),
        "{err}"
    );
    assert!(rows("newer_than:7d")
        .unwrap_err()
        .contains("no mailbox scope"));
    // the script is told the same filter
    let list = e.fake.calls_of("list");
    assert_eq!(list[2]["clauses"][0]["t"], "or");
    assert_eq!(list[2]["clauses"][0]["c"].as_array().unwrap().len(), 3);
}

#[test]
fn archive_query_lists_all_mail_minus_inbox_sent_and_drafts_for_gmail() {
    let e = env();
    inbox_msg(&e, "inbox@x", "a@x.com", "in the inbox", None, 100, false);
    e.fake.add(
        GMAIL_ACCOUNT,
        "All Mail",
        Some("[Gmail]"),
        "arch@x",
        source("arch@x", "b@x.com", "archived invoice", None, None, "b"),
        ago(500),
        false,
    );
    let sent = source("sent@x", "me@gmail.com", "sent by me", None, None, "s");
    e.fake.add(
        GMAIL_ACCOUNT,
        "All Mail",
        Some("[Gmail]"),
        "sent@x",
        sent.clone(),
        ago(400),
        false,
    );
    e.fake.add(
        GMAIL_ACCOUNT,
        "Sent Mail",
        Some("[Gmail]"),
        "sent@x",
        sent,
        ago(400),
        false,
    );
    let q = scout_mail::archived_query(None);
    let v = e
        .call("GMAIL_FETCH_EMAILS", json!({"query": q, "max_results": 50}))
        .unwrap();
    let subjects: Vec<&str> = v["messages"]
        .as_array()
        .unwrap()
        .iter()
        .map(|m| m["subject"].as_str().unwrap())
        .collect();
    assert_eq!(subjects, ["archived invoice"]);
    assert!(
        v["messages"][0]["labelIds"].as_array().unwrap().is_empty(),
        "not in the inbox"
    );
    let l = &e.fake.calls_of("list")[0];
    assert_eq!(l["mailbox"]["name"], "All Mail");
    assert_eq!(
        l["exclude"].as_array().unwrap().len(),
        3,
        "inbox, sent and drafts are excluded from All Mail"
    );
    // with the user's text
    let r = scout_mail::list_archived(&e.root, &[ME.to_owned()], Some("invoice"), None, Some(10))
        .unwrap();
    assert_eq!(r["rows"].as_array().unwrap().len(), 1);
    assert_eq!(r["rows"][0]["messageId"], hid("arch@x"));
    let none =
        scout_mail::list_archived(&e.root, &[ME.to_owned()], Some("zzz"), None, Some(10)).unwrap();
    assert!(none["rows"].as_array().unwrap().is_empty());
}

// ------------------------------------------------------------------ threads and messages

#[test]
fn thread_fetch_goes_through_the_real_parse_thread_and_includes_sent_replies() {
    let e = env();
    inbox_msg(&e, "root@x", "Ann <ann@x.com>", "Plans", None, 5000, false);
    inbox_msg(
        &e,
        "r2@x",
        "Bob <bob@y.com>",
        "Re: Plans",
        Some("<root@x>"),
        4000,
        true,
    );
    // our own reply lives in Sent Mail and was never listed
    let sent = source(
        "s1@x",
        "me@gmail.com",
        "Re: Plans",
        Some("<root@x> <r2@x>"),
        Some("<r2@x>"),
        "On it.",
    );
    e.fake.add(
        GMAIL_ACCOUNT,
        "Sent Mail",
        Some("[Gmail]"),
        "s1@x",
        sent,
        ago(3000),
        false,
    );
    // an unrelated Sent message must not join
    e.fake.add(
        GMAIL_ACCOUNT,
        "Sent Mail",
        Some("[Gmail]"),
        "other@x",
        source("other@x", "me@gmail.com", "Unrelated", None, None, "x"),
        ago(3000),
        false,
    );
    e.list_inbox();
    let tid = hid("root@x");
    let t = scout_mail::thread(&e.root, ME, Some(&tid), None).unwrap();
    assert_eq!(t["thread_id"], tid);
    let ms = t["messages"].as_array().unwrap();
    assert_eq!(ms.len(), 3, "{t}");
    assert_eq!(
        ms.iter()
            .map(|m| m["subject"].as_str().unwrap())
            .collect::<Vec<_>>(),
        ["Plans", "Re: Plans", "Re: Plans"]
    );
    assert_eq!(ms[0]["id"], hid("root@x"));
    assert_eq!(ms[2]["id"], hid("s1@x"));
    assert_eq!(ms[0]["from"]["email"], "ann@x.com");
    assert_eq!(ms[0]["text"].as_str().unwrap().trim(), "Body of Plans");
    assert!(ms[1]["labels"]
        .as_array()
        .unwrap()
        .iter()
        .any(|l| l == "UNREAD"));
    assert!(ms[2]["labels"]
        .as_array()
        .unwrap()
        .iter()
        .any(|l| l == "SENT"));
    assert!(
        ms[0]["date"].as_i64().unwrap() < ms[2]["date"].as_i64().unwrap(),
        "sorted oldest first"
    );
    // by message id: threadId comes back
    let by_msg = scout_mail::thread(&e.root, ME, None, Some(&hid("r2@x"))).unwrap();
    assert_eq!(by_msg["thread_id"], tid);
    // the sent reply is indexed now
    assert_eq!(
        e.conn
            .index()
            .get(GMAIL_ACCOUNT, &hid("s1@x"))
            .unwrap()
            .unwrap()
            .thread_id,
        tid
    );
    // unknown thread: loud
    let err = scout_mail::thread(&e.root, ME, Some(&hid("nothing@x")), None).unwrap_err();
    assert!(err.contains("not in Scout's Apple Mail index"), "{err}");
}

#[test]
fn fetch_message_by_id_and_unindexed_ids_are_loud() {
    let e = env();
    inbox_msg(&e, "m@x", "Ann <ann@x.com>", "Hi", None, 100, false);
    e.list_inbox();
    let m = e
        .call(
            "GMAIL_FETCH_MESSAGE_BY_MESSAGE_ID",
            json!({"message_id": hid("m@x"), "format": "full"}),
        )
        .unwrap();
    assert_eq!(m["threadId"], hid("m@x"));
    assert_eq!(
        m["payload"]["headers"]
            .as_array()
            .unwrap()
            .iter()
            .find(|h| h["name"] == "Subject")
            .unwrap()["value"],
        "Hi"
    );
    let err = e
        .call(
            "GMAIL_FETCH_MESSAGE_BY_MESSAGE_ID",
            json!({"message_id": hid("never@x")}),
        )
        .unwrap_err();
    assert!(
        err.contains("not in Scout's Apple Mail index") && err.starts_with("apple_mail:"),
        "{err}"
    );
    assert!(e
        .call("GMAIL_MOVE_TO_TRASH", json!({"message_id": "zz-not-hex"}))
        .unwrap_err()
        .contains("not an Apple Mail message id"));
    // indexed, but Mail no longer has it anywhere
    e.fake.with(|s| s.msgs.retain(|x| x.rfc != "m@x"));
    let err = e
        .call(
            "GMAIL_FETCH_MESSAGE_BY_MESSAGE_ID",
            json!({"message_id": hid("m@x")}),
        )
        .unwrap_err();
    assert!(err.contains("was not found in Mail"), "{err}");
}

// ------------------------------------------------------------------ archive / restore

#[test]
fn gmail_archive_leaves_the_inbox_and_restore_copies_back_without_touching_all_mail() {
    let e = env();
    inbox_msg(&e, "a@x", "a@x.com", "Archive me", None, 100, false);
    e.list_inbox();
    let id = hid("a@x");
    let r = scout_mail::archive(&e.root, ME, std::slice::from_ref(&id)).unwrap();
    assert_eq!(r["removed_labels"][0], "INBOX");
    assert!(!e.fake.in_box(GMAIL_ACCOUNT, "INBOX", None, "a@x"));
    assert!(e
        .fake
        .in_box(GMAIL_ACCOUNT, "All Mail", Some("[Gmail]"), "a@x"));
    let ix = e.conn.index().get(GMAIL_ACCOUNT, &id).unwrap().unwrap();
    assert_eq!(
        (ix.mailbox.name.as_str(), ix.mailbox.container.as_deref()),
        ("All Mail", Some("[Gmail]")),
        "index follows the message"
    );
    // idempotent
    scout_mail::archive(&e.root, ME, std::slice::from_ref(&id)).unwrap();
    // restore: Gmail copies from All Mail so All Mail is never emptied
    scout_mail::restore(&e.root, ME, std::slice::from_ref(&id)).unwrap();
    assert!(e.fake.in_box(GMAIL_ACCOUNT, "INBOX", None, "a@x"));
    assert!(e
        .fake
        .in_box(GMAIL_ACCOUNT, "All Mail", Some("[Gmail]"), "a@x"));
    assert_eq!(e.fake.calls_of("move").last().unwrap()["mode"], "copy");
    assert_eq!(
        e.conn
            .index()
            .get(GMAIL_ACCOUNT, &id)
            .unwrap()
            .unwrap()
            .mailbox
            .name,
        "INBOX"
    );
    // the archive is visible to the archived listing, the inbox listing sees it again
    assert_eq!(e.list_inbox()["count"], 1);
}

#[test]
fn icloud_archive_moves_to_the_archive_mailbox_and_back() {
    let e = env();
    e.enable_icloud();
    e.fake.add(
        ICLOUD_ACCOUNT,
        "INBOX",
        None,
        "i@x",
        source("i@x", "a@x.com", "iCloud mail", None, None, "b"),
        ago(100),
        false,
    );
    scout_mail::fetch_inbox(&e.root, ICLOUD, Some("in:inbox newer_than:7d"), None).unwrap();
    let id = hid("i@x");
    scout_mail::archive(&e.root, ICLOUD, std::slice::from_ref(&id)).unwrap();
    assert!(
        e.fake.in_box(ICLOUD_ACCOUNT, "Archive", None, "i@x")
            && !e.fake.in_box(ICLOUD_ACCOUNT, "INBOX", None, "i@x")
    );
    scout_mail::restore(&e.root, ICLOUD, std::slice::from_ref(&id)).unwrap();
    assert!(
        e.fake.in_box(ICLOUD_ACCOUNT, "INBOX", None, "i@x")
            && !e.fake.in_box(ICLOUD_ACCOUNT, "Archive", None, "i@x")
    );
    assert_eq!(e.fake.calls_of("move").last().unwrap()["mode"], "move");
    let archived = scout_mail::archive_each(&e.root, ICLOUD, std::slice::from_ref(&id)).unwrap();
    assert_eq!(archived["archived"][0], id);
}

#[test]
fn no_archive_mailbox_is_a_loud_error_listing_the_mailboxes_and_nothing_moves() {
    let e = env();
    e.enable_icloud();
    e.fake.with(|s| {
        s.accounts
            .iter_mut()
            .find(|a| a.id == ICLOUD_ACCOUNT)
            .unwrap()
            .boxes
            .retain(|(n, _)| n != "Archive")
    });
    e.fake.add(
        ICLOUD_ACCOUNT,
        "INBOX",
        None,
        "i@x",
        source("i@x", "a@x.com", "x", None, None, "b"),
        ago(100),
        false,
    );
    scout_mail::fetch_inbox(&e.root, ICLOUD, Some("in:inbox newer_than:7d"), None).unwrap();
    let err = scout_mail::archive(&e.root, ICLOUD, &[hid("i@x")]).unwrap_err();
    assert!(
        err.contains("no archive mailbox found")
            && err.contains("INBOX")
            && err.contains("Sent Messages"),
        "{err}"
    );
    assert!(e.fake.calls_of("move").is_empty());
    assert!(e.fake.in_box(ICLOUD_ACCOUNT, "INBOX", None, "i@x"));
}

#[test]
fn an_unverified_move_is_an_error_not_a_success() {
    let e = env();
    inbox_msg(&e, "a@x", "a@x.com", "x", None, 100, false);
    e.list_inbox();
    e.fake.with(|s| s.move_is_noop = true);
    let err = scout_mail::archive(&e.root, ME, &[hid("a@x")]).unwrap_err();
    assert!(
        err.contains("still in its old mailbox") || err.contains("not confirmed"),
        "{err}"
    );
    // the index still says INBOX
    assert_eq!(
        e.conn
            .index()
            .get(GMAIL_ACCOUNT, &hid("a@x"))
            .unwrap()
            .unwrap()
            .mailbox
            .name,
        "INBOX"
    );
}

#[test]
fn archive_refuses_a_message_that_is_not_in_the_inbox() {
    let e = env();
    inbox_msg(&e, "a@x", "a@x.com", "x", None, 100, false);
    e.list_inbox();
    e.fake
        .with(|s| s.msgs.retain(|m| !(m.rfc == "a@x" && m.name == "INBOX")));
    e.fake.add(
        GMAIL_ACCOUNT,
        "Trash",
        Some("[Gmail]"),
        "a@x",
        "Subject: x\n\n".into(),
        ago(100),
        false,
    );
    e.fake
        .with(|s| s.msgs.retain(|m| !(m.rfc == "a@x" && m.name == "All Mail")));
    let err = e
        .call(
            "GMAIL_ADD_LABEL_TO_EMAIL",
            json!({"message_id": hid("a@x"), "remove_label_ids": ["INBOX"]}),
        )
        .unwrap_err();
    assert!(err.contains("not in the inbox"), "{err}");
}

// ------------------------------------------------------------------ trash

#[test]
fn trash_and_untrash_are_verified_and_update_the_index() {
    let e = env();
    inbox_msg(&e, "t@x", "a@x.com", "Trash me", None, 100, false);
    e.list_inbox();
    let id = hid("t@x");
    let r = scout_mail::trash(&e.root, ME, std::slice::from_ref(&id)).unwrap();
    assert_eq!(r["trashed"], true);
    assert!(e
        .fake
        .in_box(GMAIL_ACCOUNT, "Trash", Some("[Gmail]"), "t@x"));
    assert!(!e.fake.in_box(GMAIL_ACCOUNT, "INBOX", None, "t@x"));
    assert_eq!(
        e.conn
            .index()
            .get(GMAIL_ACCOUNT, &id)
            .unwrap()
            .unwrap()
            .mailbox
            .name,
        "Trash"
    );
    // the roles ignore the local top-level "Trash" placeholder
    assert_eq!(
        e.fake.calls_of("trash")[0]["trash"],
        json!([{"name": "Trash", "container": "[Gmail]"}])
    );
    // trashing again does not delete from Trash
    scout_mail::trash(&e.root, ME, std::slice::from_ref(&id)).unwrap();
    assert_eq!(e.fake.calls_of("trash").len(), 2);
    let r = scout_mail::untrash(&e.root, ME, std::slice::from_ref(&id)).unwrap();
    assert_eq!(r["trashed"], false);
    assert!(
        e.fake.in_box(GMAIL_ACCOUNT, "INBOX", None, "t@x")
            && !e
                .fake
                .in_box(GMAIL_ACCOUNT, "Trash", Some("[Gmail]"), "t@x")
    );
    assert_eq!(
        e.conn
            .index()
            .get(GMAIL_ACCOUNT, &id)
            .unwrap()
            .unwrap()
            .mailbox
            .name,
        "INBOX"
    );
    // untrash of something already in the inbox is fine
    scout_mail::untrash(&e.root, ME, std::slice::from_ref(&id)).unwrap();
}

#[test]
fn an_unverified_trash_is_an_error() {
    let e = env();
    inbox_msg(&e, "t@x", "a@x.com", "x", None, 100, false);
    e.list_inbox();
    e.fake.with(|s| s.move_is_noop = true);
    let err = scout_mail::trash(&e.root, ME, &[hid("t@x")]).unwrap_err();
    assert!(err.contains("NOT verified as trashed"), "{err}");
}

// ------------------------------------------------------------------ labels

#[test]
fn adding_a_label_copies_into_a_mailbox_and_keeps_the_message_in_place() {
    let e = env();
    inbox_msg(&e, "l@x", "a@x.com", "Receipt", None, 100, false);
    e.list_inbox();
    let id = hid("l@x");
    let r = scout_mail::label(&e.root, ME, std::slice::from_ref(&id), "Receipts").unwrap();
    assert_eq!(r["label_id"], "Receipts");
    assert_eq!(r["label_created"], true);
    assert!(
        e.fake.in_box(GMAIL_ACCOUNT, "Receipts", None, "l@x"),
        "copied into the new mailbox"
    );
    assert!(
        e.fake.in_box(GMAIL_ACCOUNT, "INBOX", None, "l@x"),
        "still in the inbox"
    );
    assert_eq!(
        e.conn
            .index()
            .get(GMAIL_ACCOUNT, &id)
            .unwrap()
            .unwrap()
            .mailbox
            .name,
        "INBOX"
    );
    let again = scout_mail::label(&e.root, ME, std::slice::from_ref(&id), "receipts").unwrap();
    assert_eq!(
        again["label_created"], false,
        "case-insensitive match of the existing mailbox"
    );
    let labels = e.call("GMAIL_LIST_LABELS", json!({})).unwrap();
    let names: Vec<&str> = labels["labels"]
        .as_array()
        .unwrap()
        .iter()
        .map(|l| l["name"].as_str().unwrap())
        .collect();
    assert!(
        names.contains(&"INBOX") && names.contains(&"Receipts"),
        "{names:?}"
    );
    assert!(
        !names.contains(&"All Mail") && !names.contains(&"Spam"),
        "{names:?}"
    );
    let made = e
        .call("GMAIL_CREATE_LABEL", json!({"label_name": "Travel"}))
        .unwrap();
    assert_eq!(made["id"], "Travel");
}

#[test]
fn removing_a_label_is_a_loud_error_and_does_nothing() {
    let e = env();
    inbox_msg(&e, "l@x", "a@x.com", "Receipt", None, 100, false);
    e.list_inbox();
    let before = e.fake.with(|s| s.calls.len());
    let err = scout_mail::remove_label(&e.root, ME, &[hid("l@x")], "Receipts").unwrap_err();
    assert!(err.contains("Apple Mail cannot remove labels"), "{err}");
    assert_eq!(e.fake.with(|s| s.calls.len()), before, "no script ran");
    let err = e
        .call(
            "GMAIL_ADD_LABEL_TO_EMAIL",
            json!({"message_id": hid("l@x"), "add_label_ids": ["STARRED"]}),
        )
        .unwrap_err();
    assert!(err.contains("cannot be set through Apple Mail"), "{err}");
}

#[test]
fn unread_label_toggles_the_read_status() {
    let e = env();
    inbox_msg(&e, "u@x", "a@x.com", "x", None, 100, true);
    e.list_inbox();
    e.call(
        "GMAIL_ADD_LABEL_TO_EMAIL",
        json!({"message_id": hid("u@x"), "remove_label_ids": ["UNREAD"]}),
    )
    .unwrap();
    assert!(e.fake.with(|s| s
        .msgs
        .iter()
        .filter(|m| m.rfc == "u@x" && m.name == "INBOX")
        .all(|m| !m.unread)));
    let r = e
        .call(
            "GMAIL_ADD_LABEL_TO_EMAIL",
            json!({"message_id": hid("u@x"), "add_label_ids": ["UNREAD"]}),
        )
        .unwrap();
    assert!(r["labelIds"]
        .as_array()
        .unwrap()
        .iter()
        .any(|l| l == "UNREAD"));
}

// ------------------------------------------------------------------ drafts and sending

#[test]
fn reply_draft_is_threaded_never_sent_and_can_be_deleted() {
    let e = env();
    inbox_msg(&e, "root@x", "Ann <ann@x.com>", "Plans", None, 5000, false);
    inbox_msg(
        &e,
        "r2@x",
        "Bob <bob@y.com>",
        "Re: Plans",
        Some("<root@x>"),
        4000,
        false,
    );
    e.list_inbox();
    let tid = hid("root@x");
    let d = scout_mail::create_draft(&e.root, ME, &tid, "ann@x.com", "Sounds good.").unwrap();
    let draft_id = d["draft_id"].as_str().unwrap().to_owned();
    assert!(scout_mail::is_hex_id(&draft_id));
    let c = &e.fake.calls_of("compose")[0];
    assert_eq!(
        (c["kind"].as_str(), c["send"].clone()),
        (Some("reply"), json!(false))
    );
    assert_eq!(c["rfc"], "r2@x", "answers the newest message of the thread");
    assert_eq!(c["to"], json!(["ann@x.com"]));
    assert_eq!(c["replaceTo"], true);
    assert_eq!(c["sender"], ME);
    assert_eq!(
        c["drafts"],
        json!({"name": "Drafts", "container": "[Gmail]"})
    );
    assert!(e.fake.with(|s| s.sent.is_empty()), "nothing was sent");
    assert!(e.fake.with(|s| s.msgs.iter().any(|m| m.name == "Drafts")));
    // delete works with the returned id
    scout_mail::delete_draft(&e.root, ME, &draft_id).unwrap();
    assert!(e.fake.with(|s| !s.msgs.iter().any(|m| m.name == "Drafts")));
    // a second delete says the draft is gone; an unknown id is refused instead of guessed
    assert!(scout_mail::delete_draft(&e.root, ME, &draft_id)
        .unwrap_err()
        .contains("not a draft Scout created"));
    assert!(scout_mail::delete_draft(&e.root, ME, "deadbeef")
        .unwrap_err()
        .contains("refusing to delete"));
}

#[test]
fn new_draft_via_scout_mail_draft_and_draft_without_a_message_id_is_loud() {
    let e = env();
    let o = Outgoing {
        mode: Mode::New,
        thread_id: None,
        message_id: None,
        to: vec!["x@y.com".into()],
        cc: vec![],
        bcc: vec![],
        subject: Some("Hello".into()),
        body: "Hi there".into(),
        is_html: false,
        attachments: vec![],
    };
    let r = scout_mail::draft(&e.root, ME, &o, &[]).unwrap();
    assert!(scout_mail::is_hex_id(r["draft_id"].as_str().unwrap()));
    let c = &e.fake.calls_of("compose")[0];
    assert_eq!(
        (
            c["kind"].as_str(),
            c["subject"].as_str(),
            c["body"].as_str()
        ),
        (Some("new"), Some("Hello"), Some("Hi there"))
    );
    assert!(e.fake.with(|s| s.sent.is_empty()));
    e.fake.with(|s| s.draft_without_id = true);
    let err = scout_mail::draft(&e.root, ME, &o, &[]).unwrap_err();
    assert!(err.contains("gave it no Message-ID"), "{err}");
}

#[test]
fn send_with_html_is_downgraded_to_plain_text_with_a_warning() {
    let e = env();
    let o = Outgoing {
        mode: Mode::New,
        thread_id: None,
        message_id: None,
        to: vec!["x@y.com".into()],
        cc: vec!["c@y.com".into()],
        bcc: vec![],
        subject: Some("Offer".into()),
        body: "<p>Hello <b>there</b>,</p><p>See <a href=\"https://example.com/a\">our page</a>.</p><ul><li>one</li><li>two</li></ul>".into(),
        is_html: true,
        attachments: vec![],
    };
    let r = scout_mail::send(&e.root, ME, &o, &[]).unwrap();
    assert!(
        r["message_id"].is_null(),
        "no fabricated id: Mail sends asynchronously"
    );
    let sent = e.fake.with(|s| s.sent.clone());
    assert_eq!(sent.len(), 1);
    assert_eq!(sent[0]["to"], json!(["x@y.com"]));
    assert_eq!(sent[0]["cc"], json!(["c@y.com"]));
    let body = sent[0]["body"].as_str().unwrap();
    assert!(
        !body.contains('<')
            && body.contains("Hello there,")
            && body.contains("our page (https://example.com/a)")
            && body.contains("- one")
            && body.contains("- two"),
        "{body:?}"
    );
    // the slug itself reports the downgrade
    let (slug, args) = scout_mail::send_call(&o, None, &[]);
    let v = e.call(slug, args).unwrap();
    assert_eq!(
        v["warning"],
        "Sent as plain text: Apple Mail cannot send formatted mail from Scout."
    );
    assert_eq!(v["queued"], true);
    assert!(v.get("id").is_none());
    // plain text sends carry no warning
    let mut plain = o.clone();
    plain.is_html = false;
    plain.body = "hi".into();
    let (slug, args) = scout_mail::send_call(&plain, None, &[]);
    assert!(e.call(slug, args).unwrap().get("warning").is_none());
}

#[test]
fn reply_and_forward_use_the_threaded_message_and_never_fabricate_ids() {
    let e = env();
    inbox_msg(&e, "root@x", "Ann <ann@x.com>", "Plans", None, 5000, false);
    e.list_inbox();
    let tid = hid("root@x");
    let o = Outgoing {
        mode: Mode::Reply,
        thread_id: Some(tid.clone()),
        message_id: None,
        to: vec![],
        cc: vec![],
        bcc: vec![],
        subject: None,
        body: "Thanks".into(),
        is_html: false,
        attachments: vec![],
    };
    let r = scout_mail::send(&e.root, ME, &o, &[]).unwrap();
    assert_eq!(
        r["thread_id"], tid,
        "the thread id is the one we replied to"
    );
    assert!(r["message_id"].is_null());
    let sent = e.fake.with(|s| s.sent.clone());
    assert_eq!(
        (
            sent[0]["kind"].as_str(),
            sent[0]["rfc"].as_str(),
            sent[0]["replaceTo"].clone()
        ),
        (Some("reply"), Some("root@x"), json!(false)),
        "default recipients come from Mail's reply"
    );
    let f = Outgoing {
        mode: Mode::Forward,
        thread_id: None,
        message_id: Some(hid("root@x")),
        to: vec!["z@z.com".into()],
        cc: vec![],
        bcc: vec![],
        subject: None,
        body: "FYI".into(),
        is_html: false,
        attachments: vec![],
    };
    scout_mail::send(&e.root, ME, &f, &[]).unwrap();
    let sent = e.fake.with(|s| s.sent.clone());
    assert_eq!(
        (
            sent[1]["kind"].as_str(),
            sent[1]["body"].as_str(),
            sent[1]["to"].clone()
        ),
        (Some("forward"), Some("FYI"), json!(["z@z.com"]))
    );
}

#[test]
fn attachments_are_passed_as_local_paths_and_prepare_attachments_uses_upload_file() {
    let e = env();
    let dir = tmp();
    let f = dir.join("note.txt");
    std::fs::write(&f, "hello").unwrap();
    let files = scout_mail::prepare_attachments(
        &e.root,
        ME,
        "GMAIL_SEND_EMAIL",
        &[f.to_string_lossy().into_owned()],
    )
    .unwrap();
    assert_eq!(files[0]["name"], "note.txt");
    assert!(Path::new(files[0]["s3key"].as_str().unwrap()).is_absolute());
    let o = Outgoing {
        mode: Mode::New,
        thread_id: None,
        message_id: None,
        to: vec!["x@y.com".into()],
        cc: vec![],
        bcc: vec![],
        subject: Some("s".into()),
        body: "b".into(),
        is_html: false,
        attachments: vec![],
    };
    scout_mail::send(&e.root, ME, &o, &files).unwrap();
    let canon = crate::platform::canonicalize(&f).unwrap();
    assert_eq!(
        e.fake.with(|s| s.sent[0]["attachments"].clone()),
        json!([canon.to_string_lossy()])
    );
    // a missing file fails before anything is sent
    let err = e
        .call(
            "GMAIL_SEND_EMAIL",
            json!({"recipient_email": "x@y.com", "body": "b", "attachment": [{"name": "gone", "mimetype": "text/plain", "s3key": "/nonexistent/gone.txt"}]}),
        )
        .unwrap_err();
    assert!(
        err.contains("cannot read attachment") && err.contains("nothing was sent"),
        "{err}"
    );
    assert_eq!(e.fake.with(|s| s.sent.len()), 1);
}

// ------------------------------------------------------------------ attachments

#[test]
fn get_attachment_hands_over_a_private_temp_file_through_scout_mails_local_path_branch() {
    let e = env();
    let src = format!(
        "From: Ann <ann@x.com>\nTo: me@gmail.com\nSubject: Report\nMessage-ID: <att@x>\nDate: Tue, 05 Mar 2024 14:30:00 +0100\nMIME-Version: 1.0\nContent-Type: multipart/mixed; boundary=\"B1\"\n\n--B1\nContent-Type: text/plain\n\nSee attached.\n--B1\nContent-Type: application/pdf; name=\"report.pdf\"\nContent-Disposition: attachment; filename=\"report.pdf\"\nContent-Transfer-Encoding: base64\n\n{}\n--B1--\n",
        STANDARD.encode(b"%PDF-1.4\n")
    );
    e.fake.add_gmail_inbox("att@x", src, ago(100), false);
    e.list_inbox();
    let t = scout_mail::thread(&e.root, ME, Some(&hid("att@x")), None).unwrap();
    let a = &t["messages"][0]["attachments"][0];
    assert_eq!(
        (a["name"].as_str(), a["mime"].as_str()),
        (Some("report.pdf"), Some("application/pdf"))
    );
    let r = scout_mail::attachment(
        &e.root,
        ME,
        &hid("att@x"),
        a["id"].as_str().unwrap(),
        "report.pdf",
    )
    .unwrap();
    assert_eq!(
        std::fs::read(r["path"].as_str().unwrap()).unwrap(),
        b"%PDF-1.4\n"
    );
    assert_eq!(r["mime"], "application/pdf");
    // the raw slug result: 0600 temp file outside the root
    let raw = e
        .call(
            "GMAIL_GET_ATTACHMENT",
            json!({"message_id": hid("att@x"), "attachment_id": a["id"], "file_name": "report.pdf"}),
        )
        .unwrap();
    let p = raw["file"]["localPath"].as_str().unwrap();
    assert_eq!(raw["file"]["mimetype"], "application/pdf");
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        assert_eq!(
            std::fs::metadata(p).unwrap().permissions().mode() & 0o777,
            0o600
        );
    }
    std::fs::remove_file(p).unwrap();
    assert!(e
        .call(
            "GMAIL_GET_ATTACHMENT",
            json!({"message_id": hid("att@x"), "attachment_id": "9.9"})
        )
        .unwrap_err()
        .contains("does not exist"));
}

// ------------------------------------------------------------------ errors

#[test]
fn permission_error_surfaces_with_the_clear_message_and_names_the_operation() {
    let e = env();
    e.fake.fail_op(
        "mailboxes",
        &runner::map_failure(
            "mailboxes",
            "execution error: Error: Error: Not authorized to send Apple events to Mail. (-1743)",
        ),
    );
    let err = e
        .call(
            "GMAIL_FETCH_EMAILS",
            json!({"query": "in:inbox newer_than:7d"}),
        )
        .unwrap_err();
    assert_eq!(
        err,
        format!("apple_mail: mailboxes: {}", runner::PERMISSION_MESSAGE)
    );
}

#[test]
fn script_errors_are_prefixed_with_the_slug_when_they_lack_the_provider_prefix() {
    let e = env();
    e.fake.fail_op("mailboxes", "Mail blew up");
    let err = e.call("GMAIL_LIST_LABELS", json!({})).unwrap_err();
    assert_eq!(err, "apple_mail: GMAIL_LIST_LABELS: Mail blew up");
}

#[test]
fn html_to_plain_is_readable() {
    assert_eq!(
        html_to_plain("<div>Hi&nbsp;you &amp; me</div><br>Bye"),
        "Hi you & me\n\nBye"
    );
    assert_eq!(
        html_to_plain("<style>p{color:red}</style><p>One</p><p>Two</p>"),
        "One\n\nTwo"
    );
    assert_eq!(
        html_to_plain("<a href=\"https://x.test/p\">x.test</a>"),
        "x.test (https://x.test/p)"
    );
    assert_eq!(
        html_to_plain("<a href=\"https://x.test\">https://x.test</a>"),
        "https://x.test"
    );
    assert_eq!(html_to_plain("plain text"), "plain text");
}

#[test]
fn upload_is_a_canonical_path_with_a_mime_and_rejects_bad_files() {
    let d = tmp();
    let f = d.join("a.pdf");
    std::fs::write(&f, b"x").unwrap();
    let (p, m) = upload(&f).unwrap();
    assert_eq!(
        (Path::new(&p).is_absolute(), m.as_str()),
        (true, "application/pdf")
    );
    assert!(upload(&d).unwrap_err().contains("not a file"));
    assert!(upload(&d.join("missing"))
        .unwrap_err()
        .contains("cannot read"));
}

// ------------------------------------------------------------------ end to end

#[test]
fn end_to_end_through_the_public_scout_mail_functions_with_provider_apple_mail() {
    let e = env();
    #[cfg(target_os = "macos")]
    {
        connectors::set_provider(&e.root, "apple_mail").unwrap();
        assert_eq!(connectors::provider(&e.root).unwrap(), "apple_mail");
    }
    inbox_msg(
        &e,
        "root@x",
        "Ann <ann@x.com>",
        "Project kickoff",
        None,
        5000,
        true,
    );
    inbox_msg(
        &e,
        "r2@x",
        "Bob <bob@y.com>",
        "Re: Project kickoff",
        Some("<root@x>"),
        4000,
        true,
    );
    e.fake.add(
        GMAIL_ACCOUNT,
        "All Mail",
        Some("[Gmail]"),
        "old@x",
        source("old@x", "Old <old@x.com>", "Old receipt", None, None, "r"),
        ago(9_000_000),
        false,
    );
    // account discovery
    assert_eq!(
        scout_mail::gmail_accounts(&e.root).unwrap(),
        vec![(ME.to_owned(), gmail_sid())]
    );
    // read the inbox
    let inbox = scout_mail::fetch_inbox(&e.root, ME, None, None).unwrap();
    assert_eq!(inbox["count"], 2);
    let first = &inbox["messages"][0];
    assert_eq!(first["subject"], "Re: Project kickoff");
    // read the thread
    let tid = first["threadId"].as_str().unwrap().to_owned();
    let t = scout_mail::thread(&e.root, ME, Some(&tid), None).unwrap();
    assert_eq!(t["messages"].as_array().unwrap().len(), 2);
    assert_eq!(t["subject"], "Project kickoff");
    // archive one, see it in the archived listing, restore it
    let id = hid("r2@x");
    let a = scout_mail::archive_each(&e.root, ME, std::slice::from_ref(&id)).unwrap();
    assert_eq!(a["archived"][0], id);
    let archived = scout_mail::list_archived(&e.root, &[], None, None, Some(10)).unwrap();
    let got: Vec<&str> = archived["rows"]
        .as_array()
        .unwrap()
        .iter()
        .map(|r| r["messageId"].as_str().unwrap())
        .collect();
    assert!(
        got.contains(&id.as_str()) && got.contains(&hid("old@x").as_str()),
        "{got:?}"
    );
    assert!(!got.contains(&hid("root@x").as_str()));
    scout_mail::restore(&e.root, ME, std::slice::from_ref(&id)).unwrap();
    assert_eq!(
        scout_mail::fetch_inbox(&e.root, ME, None, None).unwrap()["count"],
        2
    );
    // trash and untrash
    scout_mail::trash(&e.root, ME, std::slice::from_ref(&id)).unwrap();
    assert_eq!(
        scout_mail::fetch_inbox(&e.root, ME, None, None).unwrap()["count"],
        1
    );
    scout_mail::untrash(&e.root, ME, std::slice::from_ref(&id)).unwrap();
    // draft a reply, then delete the draft
    let d =
        scout_mail::create_draft(&e.root, ME, &tid, "ann@x.com", "Thanks, see you there.").unwrap();
    scout_mail::delete_draft(&e.root, ME, d["draft_id"].as_str().unwrap()).unwrap();
    // send a reply
    let o = Outgoing {
        mode: Mode::Reply,
        thread_id: Some(tid.clone()),
        message_id: None,
        to: vec!["ann@x.com".into()],
        cc: vec![],
        bcc: vec![],
        subject: None,
        body: "Confirmed".into(),
        is_html: false,
        attachments: vec![],
    };
    let s = scout_mail::send(&e.root, ME, &o, &[]).unwrap();
    assert_eq!(s["thread_id"], tid);
    assert_eq!(e.fake.with(|s| s.sent.len()), 1);
    // no fallback to anything else happened: every call went to the fake
    assert!(e.fake.with(|s| s
        .calls
        .iter()
        .all(|(op, _)| scripts::ops().any(|o| o == op))));
}
