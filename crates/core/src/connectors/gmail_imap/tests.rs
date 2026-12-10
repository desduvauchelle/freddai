//! Everything above the `Wire` trait, driven through the in-memory fake. The `scout_mail` functions used here are the real ones.
use super::{fake::*, wire::*, *};
use crate::{
    connectors,
    google::store::MemorySecretStore,
    scout_mail::{
        self,
        test_support::{install, uninstall},
        Mode, Outgoing,
    },
};
use base64::{engine::general_purpose::STANDARD, Engine};
use mailparse::{parse_mail, MailHeaderMap};

const ME: &str = "me@gmail.com";

fn tmp() -> PathBuf {
    let d = std::env::temp_dir().join(format!("scout-imap-{}", uuid::Uuid::new_v4().simple()));
    std::fs::create_dir_all(&d).unwrap();
    d
}
fn crlf(s: &str) -> Vec<u8> {
    s.replace('\n', "\r\n").into_bytes()
}
fn cred(email: &str, pw: &str) -> String {
    json!({"email": email, "appPassword": pw}).to_string()
}

struct Env {
    root: PathBuf,
    fake: Arc<FakeFactory>,
    conn: Arc<GmailImap>,
}
impl Drop for Env {
    fn drop(&mut self) {
        uninstall();
    }
}
/// A connector with one account (`me@gmail.com`) on a fresh fake mailbox, installed as the scout_mail connector.
fn env() -> Env {
    let root = tmp();
    let fake = FakeFactory::new();
    let conn = Arc::new(GmailImap::with_parts(
        &root,
        Arc::new(MemorySecretStore::new()),
        fake.clone(),
    ));
    conn.set_credential(Some(&cred(ME, "abcd efgh ijkl mnop")))
        .unwrap();
    install(conn.clone());
    Env { root, fake, conn }
}

fn plain(msgid: &str, from: &str, subject: &str, body: &str) -> Vec<u8> {
    crlf(&format!("From: {from}\nTo: {ME}\nSubject: {subject}\nMessage-ID: <{msgid}>\nDate: Tue, 05 Mar 2024 14:30:00 +0100\nContent-Type: text/plain; charset=utf-8\n\n{body}\n"))
}

/// multipart/mixed( multipart/alternative( iso-8859-2 quoted-printable text, utf-8 base64 html ), pdf attachment ), RFC 2047 subject.
fn rich(msgid: &str, references: Option<&str>) -> Vec<u8> {
    let subj = format!("=?UTF-8?B?{}?=", STANDARD.encode("Caf\u{e9} report"));
    let html = STANDARD.encode("<p>Z\u{f3}\u{142}ty \u{10d}aj</p>");
    let refs = references
        .map(|r| format!("References: {r}\n"))
        .unwrap_or_default();
    crlf(&format!(
        "From: \"Ann, Example\" <ann@x.com>\nTo: {ME}, Bob <bob@y.com>\nSubject: {subj}\nMessage-ID: <{msgid}>\n{refs}Date: Tue, 05 Mar 2024 14:30:00 +0100\nMIME-Version: 1.0\nContent-Type: multipart/mixed; boundary=\"B1\"\n\n--B1\nContent-Type: multipart/alternative; boundary=\"B2\"\n\n--B2\nContent-Type: text/plain; charset=iso-8859-2\nContent-Transfer-Encoding: quoted-printable\n\nZ=F3=B3ty =E8aj\n--B2\nContent-Type: text/html; charset=utf-8\nContent-Transfer-Encoding: base64\n\n{html}\n--B2--\n--B1\nContent-Type: application/pdf; name=\"report.pdf\"\nContent-Disposition: attachment; filename=\"report.pdf\"\nContent-Transfer-Encoding: base64\n\nJVBERi0xLjQK\n--B1--\n"
    ))
}

fn hex(n: u64) -> String {
    hex_id(n)
}
fn acct_id() -> String {
    connection_id(ME)
}

// ------------------------------------------------------------------ accounts

#[test]
fn connection_id_format() {
    let id = connection_id(" Me@Gmail.com ");
    assert_eq!(id, connection_id("me@gmail.com"));
    assert!(
        id.starts_with("imap-") && id.len() == 17 && id[5..].chars().all(|c| c.is_ascii_hexdigit()),
        "{id}"
    );
    assert_ne!(id, connection_id("other@gmail.com"));
}

#[test]
fn credential_validation_names_the_missing_field() {
    let e = env();
    let c = &e.conn;
    assert!(c
        .set_credential(Some("not json"))
        .unwrap_err()
        .contains("must be JSON"));
    assert!(c
        .set_credential(Some(r#"{"appPassword":"x"}"#))
        .unwrap_err()
        .contains("\"email\""));
    assert!(c
        .set_credential(Some(r#"{"email":"a@b.co"}"#))
        .unwrap_err()
        .contains("\"appPassword\""));
    assert!(c
        .set_credential(Some(r#"{"email":"a@b.co","appPassword":"  "}"#))
        .unwrap_err()
        .contains("\"appPassword\""));
    assert!(c
        .set_credential(Some(r#"{"email":"nope","appPassword":"x"}"#))
        .unwrap_err()
        .contains("not an email"));
    assert_eq!(
        e.fake.st().opens,
        1,
        "invalid input must not reach the network (only the setup login happened)"
    );
}

#[test]
fn accounts_add_update_list_remove() {
    let root = tmp();
    let fake = FakeFactory::new();
    fake.st().logins = Some(
        [
            ("a@gmail.com".to_string(), "aaaabbbbccccdddd".to_string()),
            ("b@gmail.com".to_string(), "zzzzyyyyxxxxwwww".to_string()),
        ]
        .into(),
    );
    let c = GmailImap::with_parts(&root, Arc::new(MemorySecretStore::new()), fake.clone());
    assert!(!c.configured());
    assert!(c.verify().unwrap_err().contains("no Gmail account"));
    // Whitespace groups are stripped, the email is lower-cased and trimmed.
    c.set_credential(Some(&cred(" A@Gmail.com ", "aaaa bbbb cccc dddd")))
        .unwrap();
    c.set_credential(Some(&cred("b@gmail.com", "zzzzyyyyxxxxwwww")))
        .unwrap();
    c.set_credential(Some(&cred("a@gmail.com", "aaaa bbbb cccc dddd")))
        .unwrap(); // update, not a duplicate
    assert!(c.configured());
    c.verify().unwrap();
    let list = c.list().unwrap();
    assert_eq!(list.len(), 2);
    assert_eq!(list[0].id, connection_id("a@gmail.com"));
    assert_eq!(
        (
            list[0].toolkit.as_str(),
            list[0].label.as_str(),
            list[0].provider.as_str()
        ),
        ("gmail", "Gmail", "imap")
    );
    assert_eq!(list[0].account.as_deref(), Some("a@gmail.com"));
    assert!(list.iter().all(|s| s.status == ServiceStatus::Active
        && s.last_error.is_none()
        && s.connected_at.is_some()));
    assert_eq!(
        c.secrets().unwrap(),
        ["aaaabbbbccccdddd", "zzzzyyyyxxxxwwww"]
    );
    let file = std::fs::read_to_string(root.join("connectors/imap-accounts.json")).unwrap();
    assert!(
        !file.contains("aaaabbbb"),
        "the accounts file holds no secrets"
    );
    c.disconnect(&connection_id("a@gmail.com")).unwrap();
    assert_eq!(c.list().unwrap().len(), 1);
    assert!(c
        .disconnect("imap-000000000000")
        .unwrap_err()
        .contains("no account"));
    c.set_credential(None).unwrap();
    assert!(!c.configured());
    assert!(c.list().unwrap().is_empty());
    assert!(c.secrets().unwrap().is_empty());
    assert!(!root.join("connectors/imap-accounts.json").exists());
    assert!(c.connect("gmail").unwrap_err().contains("app password"));
    assert!(c.mcp_server(ToolAccess::Full).unwrap().is_none());
    assert_eq!(c.toolkits().len(), 1);
}

#[test]
fn bad_login_returns_gmails_text_with_a_hint_and_stores_nothing() {
    let root = tmp();
    let fake = FakeFactory::new();
    fake.st().logins = Some(Default::default());
    let c = GmailImap::with_parts(&root, Arc::new(MemorySecretStore::new()), fake);
    let e = c
        .set_credential(Some(&cred("a@gmail.com", "wrong")))
        .unwrap_err();
    assert!(
        e.starts_with("imap:")
            && e.contains("Invalid credentials")
            && e.contains("Hint:")
            && e.contains("app password"),
        "{e}"
    );
    assert!(!c.configured());
    assert!(c.secrets().unwrap().is_empty());
}

#[test]
fn list_reports_failed_login_and_caches_success() {
    let e = env();
    let before = e.fake.st().opens;
    e.conn.list().unwrap();
    e.conn.list().unwrap();
    assert_eq!(
        e.fake.st().opens,
        before,
        "the login at set_credential time is cached for 5 minutes"
    );
    // A second connector on another root has its own cache and sees a server-side failure as Failed + last_error.
    let root = tmp();
    let fake = FakeFactory::new();
    let c = GmailImap::with_parts(&root, Arc::new(MemorySecretStore::new()), fake.clone());
    c.set_credential(Some(&cred(ME, "pw"))).unwrap();
    c.cache_set(&acct_id(), false);
    fake.st().logins = Some(Default::default());
    let l = c.list().unwrap();
    assert_eq!(l[0].status, ServiceStatus::Failed);
    assert!(l[0]
        .last_error
        .as_deref()
        .unwrap()
        .contains("Invalid credentials"));
    // scout_mail only offers Active accounts.
    install(Arc::new(c));
    assert!(scout_mail::gmail_accounts(&root).unwrap().is_empty());
}

// ------------------------------------------------------------------ unknown slugs

#[test]
fn unknown_slug_and_toolkit_fail_loudly_without_logging_in() {
    let e = env();
    let opens = e.fake.st().opens;
    let err = e
        .conn
        .execute_tool("gmail", "GMAIL_NOPE", Some(&acct_id()), json!({}))
        .unwrap_err();
    assert!(
        err.starts_with("imap:") && err.contains("GMAIL_NOPE"),
        "{err}"
    );
    let err = e
        .conn
        .execute_tool("slack", "SLACK_SEND", None, json!({}))
        .unwrap_err();
    assert!(
        err.starts_with("imap:") && err.contains("slack") && err.contains("SLACK_SEND"),
        "{err}"
    );
    assert!(e
        .conn
        .execute_tool("gmail", "GMAIL_LIST_LABELS", Some("imap-nope"), json!({}))
        .unwrap_err()
        .contains("no account"));
    assert_eq!(e.fake.st().opens, opens);
    for slug in ops::SLUGS {
        let r = e
            .conn
            .execute_tool("gmail", slug, Some(&acct_id()), json!({}));
        if let Err(m) = r {
            assert!(
                !m.contains("is not supported"),
                "{slug} is listed but not handled: {m}"
            );
        }
    }
}

// ------------------------------------------------------------------ reading

#[test]
fn fetch_emails_shape_labels_paging_and_no_mark_read() {
    let e = env();
    let ids: Vec<u64> = {
        let mut s = e.fake.st();
        (1..=5)
            .map(|i| {
                let flags: &[&str] = if i == 4 { &["\\Seen"] } else { &[] };
                let labels: &[&str] = if i == 4 {
                    &["\\Inbox", "\\Important", "Work"]
                } else {
                    &["\\Inbox"]
                };
                s.add(
                    &plain(
                        &format!("m{i}@x.com"),
                        "Ann Example <ann@x.com>",
                        &format!("Subject {i}"),
                        &format!("Body number {i}"),
                    ),
                    labels,
                    flags,
                    1_700_000_000_000 + i * 1000,
                    None,
                )
            })
            .collect()
    };
    e.fake.st().add(
        &plain("old@x.com", "old@x.com", "Archived", "in archive only"),
        &[],
        &["\\Seen"],
        1_600_000_000_000,
        None,
    );
    let call = |args: Value| {
        e.conn
            .execute_tool("gmail", "GMAIL_FETCH_EMAILS", Some(&acct_id()), args)
            .unwrap()
    };

    let p1 = call(json!({"query": "in:inbox", "max_results": 2}));
    let msgs = p1["messages"].as_array().unwrap();
    assert_eq!(msgs.len(), 2);
    assert_eq!(msgs[0]["messageId"], hex(ids[4]));
    assert_eq!(msgs[1]["messageId"], hex(ids[3]), "newest first");
    assert!(scout_mail::is_hex_id(
        msgs[0]["messageId"].as_str().unwrap()
    ));
    assert_eq!(msgs[0]["threadId"], hex(ids[4]));
    assert_eq!(msgs[0]["subject"], "Subject 5");
    assert_eq!(msgs[0]["sender"], "Ann Example <ann@x.com>");
    assert_eq!(msgs[0]["snippet"], "Body number 5");
    assert_eq!(msgs[0]["labelIds"], json!(["INBOX", "UNREAD"]));
    assert_eq!(
        msgs[1]["labelIds"],
        json!(["INBOX", "IMPORTANT", "Work"]),
        "\\Seen means no UNREAD; user label by name"
    );
    assert!(msgs[0]["messageTimestamp"].as_str().unwrap().ends_with('Z'));
    let tok = p1["nextPageToken"].as_str().unwrap();
    assert!(
        tok.starts_with('u') && tok[1..].parse::<u32>().is_ok(),
        "the token carries a UID upper bound: {tok}"
    );
    // New mail arriving between two pages must neither shift the next page nor repeat a row.
    let newcomer = e.fake.st().add(
        &plain("new@x.com", "n@x.com", "Arrived meanwhile", "fresh"),
        &["\\Inbox"],
        &[],
        1_700_000_000_000 + 9000,
        None,
    );
    let p2 = call(json!({"query": "in:inbox", "max_results": 2, "page_token": tok}));
    assert_eq!(p2["messages"][0]["messageId"], hex(ids[2]));
    assert_eq!(p2["messages"][1]["messageId"], hex(ids[1]));
    assert!(p2["messages"]
        .as_array()
        .unwrap()
        .iter()
        .all(|m| m["messageId"] != hex(newcomer)));
    let p3 =
        call(json!({"query": "in:inbox", "max_results": 2, "page_token": p2["nextPageToken"]}));
    assert_eq!(p3["messages"].as_array().unwrap().len(), 1);
    assert!(
        p3.get("nextPageToken").is_none(),
        "no token on the last page"
    );
    let all = call(json!({"query": "", "max_results": 100}));
    assert_eq!(all["messages"].as_array().unwrap().len(), 7);
    let none = call(json!({"query": "subject:nothing-matches"}));
    assert_eq!(none["messages"], json!([]));
    assert!(e
        .conn
        .execute_tool(
            "gmail",
            "GMAIL_FETCH_EMAILS",
            Some(&acct_id()),
            json!({"page_token": "junk"})
        )
        .unwrap_err()
        .contains("page_token"));
    for bad in ["u", "o3", "u-1", "ux", "u1.5", "3", "u99999999999999"] {
        let err = e
            .conn
            .execute_tool(
                "gmail",
                "GMAIL_FETCH_EMAILS",
                Some(&acct_id()),
                json!({"page_token": bad}),
            )
            .unwrap_err();
        assert!(
            err.starts_with("imap:") && err.contains("page_token"),
            "{bad}: {err}"
        );
    }
    // Reading never marks anything as read.
    assert!(e.fake.st().msg(ids[0]).flags.is_empty());
    // The real scout_mail row parser reads the shape.
    let row = scout_mail::row_of("me@gmail.com", &msgs[0]).unwrap();
    assert_eq!(row["messageId"], hex(ids[4]));
    assert_eq!(row["subject"], "Subject 5");
    assert_eq!(row["date"], 1_700_000_005_000i64);
}

#[test]
fn snippets_are_short_and_html_only_mail_is_stripped() {
    let e = env();
    let long = "word ".repeat(400);
    let html = crlf("From: a@x.com\nSubject: Promo\nMessage-ID: <h@x.com>\nContent-Type: text/html; charset=utf-8\n\n<html><head><style>p{color:red}</style></head><body><p>Big&nbsp;sale &amp; more</p><!-- c --><p>today</p></body></html>\n");
    {
        let mut s = e.fake.st();
        s.add(
            &plain("l@x.com", "a@x.com", "Long", &long),
            &["\\Inbox"],
            &[],
            1_700_000_001_000,
            None,
        );
        s.add(&html, &["\\Inbox"], &[], 1_700_000_002_000, None);
    }
    let r = e
        .conn
        .execute_tool(
            "gmail",
            "GMAIL_FETCH_EMAILS",
            None,
            json!({"query": "in:inbox"}),
        )
        .unwrap();
    assert_eq!(r["messages"][0]["snippet"], "Big sale & more today");
    let long_snip = r["messages"][1]["snippet"].as_str().unwrap();
    assert_eq!(long_snip.chars().count(), 300);
}

#[test]
fn thread_payload_is_parsed_by_the_real_scout_mail_parsers() {
    let e = env();
    let (m1, m2, other) = {
        let mut s = e.fake.st();
        let m1 = s.add(
            &plain(
                "m0@x.com",
                "Bob <bob@y.com>",
                "Re: Caf\u{e9} report",
                "first",
            ),
            &["\\Sent"],
            &["\\Seen"],
            1_700_000_000_000,
            Some(0x77),
        );
        let m2 = s.add(
            &rich("m2@x.com", Some("<m0@x.com>")),
            &["\\Inbox"],
            &[],
            1_709_645_400_000,
            Some(0x77),
        );
        let other = s.add(
            &plain("z@x.com", "z@x.com", "Unrelated", "z"),
            &["\\Inbox"],
            &[],
            1,
            None,
        );
        (m1, m2, other)
    };
    let t = scout_mail::thread(&e.root, ME, Some(&hex(0x77)), None).unwrap();
    assert_eq!(t["thread_id"], hex(0x77));
    let msgs = t["messages"].as_array().unwrap();
    assert_eq!(msgs.len(), 2, "{other} is another thread");
    assert_eq!(msgs[0]["id"], hex(m1));
    let m = &msgs[1];
    assert_eq!(m["id"], hex(m2));
    assert_eq!(m["thread_id"], hex(0x77));
    assert_eq!(
        m["from"],
        json!({"name": "Ann, Example", "email": "ann@x.com"})
    );
    assert_eq!(
        m["to"],
        json!([{"name": "", "email": ME}, {"name": "Bob", "email": "bob@y.com"}])
    );
    assert_eq!(m["subject"], "Caf\u{e9} report", "RFC 2047 subject decoded");
    assert_eq!(
        m["text"].as_str().unwrap().trim(),
        "Z\u{f3}\u{142}ty \u{10d}aj",
        "iso-8859-2 + quoted-printable decoded"
    );
    assert_eq!(
        m["html"].as_str().unwrap().trim(),
        "<p>Z\u{f3}\u{142}ty \u{10d}aj</p>",
        "utf-8 base64 html"
    );
    assert_eq!(
        m["attachments"],
        json!([{"id": "2", "name": "report.pdf", "mime": "application/pdf", "size": 9}])
    );
    assert_eq!(m["date"], 1_709_645_400_000i64);
    assert_eq!(m["labels"], json!(["INBOX", "UNREAD"]));
    assert_eq!(t["subject"], "Re: Caf\u{e9} report");
    // Looking the thread up by message id works too, and reading did not mark anything as read.
    let by_msg = scout_mail::thread(&e.root, ME, None, Some(&hex(m2))).unwrap();
    assert_eq!(by_msg["messages"].as_array().unwrap().len(), 2);
    assert!(e.fake.st().msg(m2).flags.is_empty());
    assert!(scout_mail::thread(&e.root, ME, Some(&hex(0x999)), None)
        .unwrap_err()
        .contains("not found"));
}

#[test]
fn attachment_goes_through_local_path_and_the_temp_file_is_cleaned_up() {
    let e = env();
    let m2 = e.fake.st().add(
        &rich("m2@x.com", None),
        &["\\Inbox"],
        &[],
        1_709_645_400_000,
        None,
    );
    let direct = e
        .conn
        .execute_tool(
            "gmail",
            "GMAIL_GET_ATTACHMENT",
            None,
            json!({"message_id": hex(m2), "attachment_id": "2"}),
        )
        .unwrap();
    let p = direct["file"]["localPath"].as_str().unwrap().to_owned();
    assert_eq!(direct["file"]["mimetype"], "application/pdf");
    assert_eq!(std::fs::read(&p).unwrap(), b"%PDF-1.4\n");
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        assert_eq!(
            std::fs::metadata(&p).unwrap().permissions().mode() & 0o777,
            0o600
        );
    }
    std::fs::remove_file(&p).unwrap();
    let out = scout_mail::attachment(&e.root, ME, &hex(m2), "2", "report.pdf").unwrap();
    assert_eq!(out["size"], 9);
    assert_eq!(out["mime"], "application/pdf");
    assert_eq!(
        std::fs::read(out["path"].as_str().unwrap()).unwrap(),
        b"%PDF-1.4\n"
    );
    assert!(scout_mail::attachment(&e.root, ME, &hex(m2), "9.9", "x")
        .unwrap_err()
        .contains("does not exist"));
}

#[test]
fn fetch_message_by_id_has_all_headers_for_unsubscribe() {
    let e = env();
    let raw = crlf("From: n@n.example\nSubject: News\nList-Unsubscribe: <mailto:u@n.example?subject=bye>\nMessage-ID: <n@n.example>\n\nhi\n");
    let id = e.fake.st().add(&raw, &["\\Inbox"], &[], 5, None);
    let v = e
        .conn
        .execute_tool(
            "gmail",
            "GMAIL_FETCH_MESSAGE_BY_MESSAGE_ID",
            None,
            json!({"message_id": hex(id), "format": "full"}),
        )
        .unwrap();
    assert_eq!(v["threadId"], hex(id));
    let headers = v["payload"]["headers"].as_array().unwrap();
    assert_eq!(
        scout_mail::header(headers, "List-Unsubscribe"),
        Some("<mailto:u@n.example?subject=bye>")
    );
}

// ------------------------------------------------------------------ labels, archive, trash

#[test]
fn archive_restore_label_and_remove_label() {
    let e = env();
    let id = e.fake.st().add(
        &plain("a@x.com", "a@x.com", "Hi", "x"),
        &["\\Inbox"],
        &[],
        1,
        None,
    );
    let ids = [hex(id)];
    let r = scout_mail::archive(&e.root, ME, &ids).unwrap();
    assert_eq!(r["removed_labels"], json!(["INBOX"]));
    assert!(!e.fake.st().labels_of(id).contains(&"\\Inbox".to_string()));
    assert!(
        e.fake
            .st()
            .log
            .iter()
            .any(|l| l.contains("remove") && l.contains("\\\\Inbox")),
        "INBOX is sent as \\Inbox: {:?}",
        e.fake.st().log
    );
    scout_mail::restore(&e.root, ME, &ids).unwrap();
    assert!(e.fake.st().labels_of(id).contains(&"\\Inbox".to_string()));
    // Labelling by display name: created when missing, then reused.
    let l = scout_mail::label(&e.root, ME, &ids, "Clients/Acme").unwrap();
    assert_eq!(l["label_id"], "Clients/Acme");
    assert_eq!(l["label_created"], true);
    assert!(e
        .fake
        .st()
        .labels_of(id)
        .contains(&"Clients/Acme".to_string()));
    let again = scout_mail::label(&e.root, ME, &ids, "clients/acme").unwrap();
    assert_eq!(
        again["label_created"], false,
        "case-insensitive lookup in GMAIL_LIST_LABELS"
    );
    scout_mail::remove_label(&e.root, ME, &ids, "Clients/Acme").unwrap();
    assert!(!e
        .fake
        .st()
        .labels_of(id)
        .contains(&"Clients/Acme".to_string()));
    // Unread handling and system labels.
    e.conn
        .execute_tool(
            "gmail",
            "GMAIL_ADD_LABEL_TO_EMAIL",
            None,
            json!({"message_id": hex(id), "add_label_ids": ["STARRED"], "remove_label_ids": ["UNREAD"]}),
        )
        .unwrap();
    let s = e.fake.st();
    assert!(s.msg(id).flags.contains(&"\\Seen".to_string()));
    assert!(s.labels_of(id).contains(&"\\Starred".to_string()));
    drop(s);
    let err = e
        .conn
        .execute_tool(
            "gmail",
            "GMAIL_ADD_LABEL_TO_EMAIL",
            None,
            json!({"message_id": hex(id), "add_label_ids": ["CATEGORY_PROMOTIONS"]}),
        )
        .unwrap_err();
    assert!(err.contains("CATEGORY_PROMOTIONS"), "{err}");
    let err = scout_mail::archive(&e.root, ME, &[hex(0xdead)]).unwrap_err();
    assert!(err.contains("not found"), "{err}");
}

#[test]
fn list_and_create_label_shapes() {
    let e = env();
    let c = |slug: &str, a: Value| e.conn.execute_tool("gmail", slug, None, a);
    let made = c("GMAIL_CREATE_LABEL", json!({"label_name": "R\u{e9}unions"})).unwrap();
    assert_eq!(made["id"], "R\u{e9}unions");
    let list = c("GMAIL_LIST_LABELS", json!({})).unwrap();
    let labels = list["labels"].as_array().unwrap();
    assert!(labels
        .iter()
        .any(|l| l["id"] == "R\u{e9}unions" && l["name"] == "R\u{e9}unions"));
    assert!(labels.iter().any(|l| l["id"] == "INBOX"));
    assert!(
        !labels
            .iter()
            .any(|l| l["name"].as_str().unwrap().starts_with("[Gmail]")),
        "special-use mailboxes are not user labels"
    );
    assert!(
        c("GMAIL_CREATE_LABEL", json!({"label_name": "R\u{e9}unions"}))
            .unwrap_err()
            .contains("ALREADYEXISTS")
    );
}

#[test]
fn trash_and_untrash_use_the_special_use_mailboxes() {
    let e = env();
    let id = e.fake.st().add(
        &plain("t@x.com", "a@x.com", "Bin me", "x"),
        &["\\Inbox"],
        &[],
        1,
        None,
    );
    let ids = [hex(id)];
    scout_mail::trash(&e.root, ME, &ids).unwrap();
    {
        let s = e.fake.st();
        assert!(s.labels_of(id).contains(&"\\Trash".to_string()));
        assert!(
            s.log.iter().any(|l| l == &format!("copy {ALL} -> {TRASH}")),
            "{:?}",
            s.log
        );
    }
    scout_mail::trash(&e.root, ME, &ids).unwrap(); // already trashed: fine
    scout_mail::untrash(&e.root, ME, &ids).unwrap();
    assert!(!e.fake.st().labels_of(id).contains(&"\\Trash".to_string()));
    assert!(e
        .conn
        .execute_tool(
            "gmail",
            "GMAIL_UNTRASH_MESSAGE",
            None,
            json!({"message_id": hex(0xbad)})
        )
        .unwrap_err()
        .contains("not found"));
}

#[test]
fn trash_and_untrash_try_the_second_strategy_and_fail_loudly_when_nothing_works() {
    let e = env();
    let id = e.fake.st().add(
        &plain("t@x.com", "a@x.com", "Bin me", "x"),
        &["\\Inbox"],
        &[],
        1,
        None,
    );
    e.fake.st().copy_to_trash_is_noop = true;
    scout_mail::trash(&e.root, ME, &[hex(id)]).unwrap();
    assert!(e
        .fake
        .st()
        .log
        .iter()
        .any(|l| l.contains("add") && l.contains("\\\\Trash")));
    e.fake.st().unlabel_trash_is_noop = true;
    scout_mail::untrash(&e.root, ME, &[hex(id)]).unwrap();
    assert!(e
        .fake
        .st()
        .log
        .iter()
        .any(|l| l == &format!("copy {TRASH} -> {ALL}")));
    // Neither strategy works on the server: the error says the message was NOT trashed.
    let id2 = e.fake.st().add(
        &plain("t2@x.com", "a@x.com", "Stuck", "x"),
        &["\\Inbox"],
        &[],
        2,
        None,
    );
    {
        let mut s = e.fake.st();
        s.copy_to_trash_is_noop = true;
        s.label_trash_is_noop = true;
    }
    let err = scout_mail::trash(&e.root, ME, &[hex(id2)]).unwrap_err();
    assert!(
        err.contains("imap:") && err.contains("NOT trashed"),
        "{err}"
    );
}

// ------------------------------------------------------------------ composing

fn sent_message(e: &Env, n: usize) -> (String, Vec<String>, Vec<u8>) {
    e.fake.st().sent[n].clone()
}
fn header_of(raw: &[u8], name: &str) -> Option<String> {
    parse_mail(raw).unwrap().headers.get_first_value(name)
}
fn outgoing(mode: Mode) -> Outgoing {
    Outgoing {
        mode,
        thread_id: None,
        message_id: None,
        to: vec![],
        cc: vec![],
        bcc: vec![],
        subject: None,
        body: String::new(),
        is_html: false,
        attachments: vec![],
    }
}

#[test]
fn send_new_mail_with_attachment_cc_bcc_and_html() {
    let e = env();
    let dir = tmp();
    let file = dir.join("notes.txt");
    std::fs::write(&file, b"attached text").unwrap();
    let files = scout_mail::prepare_attachments(
        &e.root,
        ME,
        "GMAIL_SEND_EMAIL",
        &[file.to_string_lossy().into_owned()],
    )
    .unwrap();
    assert_eq!(files[0]["name"], "notes.txt");
    assert_eq!(files[0]["mimetype"], "text/plain");
    assert!(Path::new(files[0]["s3key"].as_str().unwrap()).is_absolute());
    let mut o = outgoing(Mode::New);
    o.to = vec!["Ann <ann@x.com>".into(), "extra@x.com".into()];
    o.cc = vec!["cc@x.com".into()];
    o.bcc = vec!["secret@x.com".into()];
    o.subject = Some("Caf\u{e9} update".into());
    o.body = "<b>bold</b> caf\u{e9}".into();
    o.is_html = true;
    let r = scout_mail::send(&e.root, ME, &o, &files).unwrap();
    let (from, rcpt, raw) = sent_message(&e, 0);
    assert_eq!(from, ME);
    assert_eq!(
        rcpt,
        ["ann@x.com", "extra@x.com", "cc@x.com", "secret@x.com"]
    );
    let p = parse_mail(&raw).unwrap();
    assert_eq!(
        p.headers.get_first_value("Subject").unwrap(),
        "Caf\u{e9} update"
    );
    assert!(
        p.headers.get_first_value("Bcc").is_none(),
        "Bcc never appears in sent mail"
    );
    assert_eq!(p.headers.get_first_value("Cc").unwrap(), "cc@x.com");
    assert_eq!(p.subparts.len(), 2);
    assert_eq!(p.subparts[0].ctype.mimetype, "text/html");
    assert!(p.subparts[0]
        .get_body()
        .unwrap()
        .contains("<b>bold</b> caf\u{e9}"));
    assert_eq!(p.subparts[1].get_body_raw().unwrap(), b"attached text");
    assert!(r["message_id"].as_str().is_some_and(scout_mail::is_hex_id));
    assert!(r["thread_id"].as_str().is_some_and(scout_mail::is_hex_id));
}

#[test]
fn send_that_cannot_be_located_says_it_was_sent() {
    let e = env();
    e.fake.st().hide_sent = true;
    let mut o = outgoing(Mode::New);
    o.to = vec!["ann@x.com".into()];
    o.subject = Some("Hi".into());
    o.body = "hello".into();
    let err = scout_mail::send(&e.root, ME, &o, &[]).unwrap_err();
    assert!(
        err.starts_with("imap:")
            && err.contains("WAS sent")
            && err.contains("do not send it again"),
        "{err}"
    );
    assert_eq!(e.fake.st().sent.len(), 1);
}

#[test]
fn reply_sets_threading_headers_from_the_last_message() {
    let e = env();
    let thr = 0x55aa;
    {
        let mut s = e.fake.st();
        s.add(
            &rich("m2@x.com", Some("<m0@x.com> <m1@x.com>")),
            &["\\Inbox"],
            &[],
            1_709_645_400_000,
            Some(thr),
        );
        // A newer draft in the thread must not be answered.
        s.add(
            &plain("d@x.com", ME, "draft", "wip"),
            &["\\Draft"],
            &["\\Draft"],
            1_800_000_000_000,
            Some(thr),
        );
    }
    let mut o = outgoing(Mode::Reply);
    o.thread_id = Some(hex(thr));
    o.to = vec!["ann@x.com".into()];
    o.bcc = vec!["audit@x.com".into()];
    o.body = "Thanks, will do.".into();
    let r = scout_mail::send(&e.root, ME, &o, &[]).unwrap();
    let (_, rcpt, raw) = sent_message(&e, 0);
    assert_eq!(rcpt, ["ann@x.com", "audit@x.com"]);
    assert_eq!(header_of(&raw, "In-Reply-To").unwrap().trim(), "<m2@x.com>");
    assert_eq!(
        header_of(&raw, "References").unwrap().trim(),
        "<m0@x.com> <m1@x.com> <m2@x.com>"
    );
    assert_eq!(header_of(&raw, "Subject").unwrap(), "Re: Caf\u{e9} report");
    assert_eq!(
        parse_mail(&raw).unwrap().get_body().unwrap().trim(),
        "Thanks, will do."
    );
    assert_eq!(
        r["thread_id"],
        hex(thr),
        "Gmail threads the reply by its headers"
    );
    // Reply by message id (no thread id) resolves the thread through GMAIL_FETCH_MESSAGE_BY_MESSAGE_ID.
    let mut o2 = outgoing(Mode::Reply);
    let first = e.fake.st().msgs[0].msgid;
    o2.message_id = Some(hex(first));
    o2.to = vec!["ann@x.com".into()];
    o2.body = "again".into();
    scout_mail::send(&e.root, ME, &o2, &[]).unwrap();
    assert_eq!(
        header_of(&sent_message(&e, 1).2, "In-Reply-To")
            .unwrap()
            .trim(),
        "<m2@x.com>"
    );
}

#[test]
fn forward_includes_original_text_and_attachments() {
    let e = env();
    let id = e.fake.st().add(
        &rich("m2@x.com", None),
        &["\\Inbox"],
        &[],
        1_709_645_400_000,
        None,
    );
    let mut o = outgoing(Mode::Forward);
    o.message_id = Some(hex(id));
    o.to = vec!["bob@y.com".into()];
    o.cc = vec!["cc@y.com".into()];
    o.body = "FYI".into();
    scout_mail::send(&e.root, ME, &o, &[]).unwrap();
    let (_, rcpt, raw) = sent_message(&e, 0);
    assert_eq!(rcpt, ["bob@y.com", "cc@y.com"]);
    assert_eq!(header_of(&raw, "Subject").unwrap(), "Fwd: Caf\u{e9} report");
    let p = parse_mail(&raw).unwrap();
    let body = p.subparts[0].get_body().unwrap();
    assert!(body.starts_with("FYI"), "{body}");
    assert!(
        body.contains("Forwarded message")
            && body.contains("From: \"Ann, Example\" <ann@x.com>")
            && body.contains("Subject: Caf\u{e9} report"),
        "{body}"
    );
    assert!(body.contains("Z\u{f3}\u{142}ty \u{10d}aj"), "{body}");
    assert_eq!(p.subparts.len(), 2);
    let ctype = &p.subparts[1];
    assert_eq!(ctype.ctype.mimetype, "application/pdf");
    assert_eq!(ctype.get_body_raw().unwrap(), b"%PDF-1.4\n");
    assert!(ctype
        .headers
        .get_first_value("Content-Disposition")
        .unwrap()
        .contains("report.pdf"));
}

#[test]
fn draft_in_thread_has_threading_headers_and_can_be_deleted() {
    let e = env();
    let thr = 0x4242;
    e.fake.st().add(
        &rich("m2@x.com", Some("<m0@x.com>")),
        &["\\Inbox"],
        &[],
        1_709_645_400_000,
        Some(thr),
    );
    let r = scout_mail::create_draft(&e.root, ME, &hex(thr), "ann@x.com", "Draft answer").unwrap();
    let draft_id = r["draft_id"].as_str().unwrap().to_owned();
    assert!(scout_mail::is_hex_id(&draft_id));
    assert_eq!(r["message_id"], draft_id);
    let (raw, labels, flags, thrid) = {
        let s = e.fake.st();
        let m = s
            .msgs
            .iter()
            .find(|m| hex(m.msgid) == draft_id)
            .expect("draft stored");
        (m.raw.clone(), m.labels.clone(), m.flags.clone(), m.thrid)
    };
    assert_eq!(labels, ["\\Draft"]);
    assert!(flags.contains(&"\\Draft".to_string()));
    assert_eq!(thrid, thr, "threaded by In-Reply-To");
    assert_eq!(header_of(&raw, "In-Reply-To").unwrap().trim(), "<m2@x.com>");
    assert_eq!(
        header_of(&raw, "References").unwrap().trim(),
        "<m0@x.com> <m2@x.com>"
    );
    assert_eq!(header_of(&raw, "Subject").unwrap(), "Re: Caf\u{e9} report");
    assert_eq!(header_of(&raw, "To").unwrap(), "ann@x.com");
    assert_eq!(
        parse_mail(&raw).unwrap().get_body().unwrap().trim(),
        "Draft answer"
    );
    assert!(e
        .fake
        .st()
        .log
        .iter()
        .any(|l| l == &format!("append {DRAFTS} [\"\\\\Draft\"]")));
    // The thread reader skips the draft.
    let t = scout_mail::thread(&e.root, ME, Some(&hex(thr)), None).unwrap();
    assert_eq!(t["messages"].as_array().unwrap().len(), 1);
    // Delete it again.
    scout_mail::delete_draft(&e.root, ME, &draft_id).unwrap();
    assert!(e.fake.st().msgs.iter().all(|m| hex(m.msgid) != draft_id));
    assert!(scout_mail::delete_draft(&e.root, ME, &draft_id)
        .unwrap_err()
        .contains("not found"));
}

#[test]
fn compose_draft_keeps_bcc_and_attachments_and_new_subject() {
    let e = env();
    let dir = tmp();
    let file = dir.join("a.png");
    std::fs::write(&file, [1u8, 2, 3]).unwrap();
    let files = scout_mail::prepare_attachments(
        &e.root,
        ME,
        "GMAIL_CREATE_EMAIL_DRAFT",
        &[file.to_string_lossy().into_owned()],
    )
    .unwrap();
    let mut o = outgoing(Mode::New);
    o.to = vec!["ann@x.com".into()];
    o.bcc = vec!["hidden@x.com".into()];
    o.subject = Some("Plan".into());
    o.body = "see attached".into();
    let r = scout_mail::draft(&e.root, ME, &o, &files).unwrap();
    let id = r["draft_id"].as_str().unwrap();
    let raw = e
        .fake
        .st()
        .msgs
        .iter()
        .find(|m| hex(m.msgid) == id)
        .unwrap()
        .raw
        .clone();
    assert_eq!(header_of(&raw, "Bcc").unwrap(), "hidden@x.com");
    assert_eq!(header_of(&raw, "Subject").unwrap(), "Plan");
    assert_eq!(
        parse_mail(&raw).unwrap().subparts[1]
            .get_body_raw()
            .unwrap(),
        [1, 2, 3]
    );
}

// ------------------------------------------------------------------ end to end with provider selection

#[test]
fn provider_imap_selected_in_a_temp_root_drives_scout_mail_end_to_end() {
    uninstall();
    let root = tmp();
    connectors::set_provider(&root, "imap").unwrap();
    let c = connectors::active(&root).unwrap();
    assert_eq!(c.id(), "imap");
    assert!(
        scout_mail::gmail_accounts(&root).unwrap().is_empty(),
        "no account yet"
    );
    // Same wiring as `active()`, with the fake instead of Gmail (AGENTS.md: no live accounts in tests).
    let fake = FakeFactory::new();
    let conn = Arc::new(GmailImap::with_parts(
        &root,
        Arc::new(MemorySecretStore::new()),
        fake.clone(),
    ));
    conn.set_credential(Some(&cred("Me@Gmail.com", "abcdefghijklmnop")))
        .unwrap();
    install(conn);
    let id = fake.st().add(
        &plain(
            "e2e@x.com",
            "Ann <ann@x.com>",
            "Quarterly numbers",
            "please review",
        ),
        &["\\Inbox"],
        &[],
        1_700_000_000_000,
        None,
    );
    assert_eq!(
        scout_mail::gmail_accounts(&root).unwrap(),
        [(ME.to_string(), acct_id())]
    );
    let inbox =
        scout_mail::fetch_inbox(&root, ME, Some("in:inbox newer_than:7d"), Some(10)).unwrap();
    assert_eq!(inbox["count"], 1);
    assert_eq!(inbox["messages"][0]["messageId"], hex(id));
    let listed = scout_mail::list_archived(&root, &[], None, None, None).unwrap();
    assert_eq!(listed["rows"], json!([]), "inbox mail is not archived yet");
    scout_mail::archive(&root, ME, &[hex(id)]).unwrap();
    let listed = scout_mail::list_archived(&root, &[], Some("quarterly"), None, None).unwrap();
    assert_eq!(listed["rows"][0]["messageId"], hex(id));
    assert_eq!(listed["rows"][0]["subject"], "Quarterly numbers");
    assert_eq!(listed["rows"][0]["from"], "Ann <ann@x.com>");
    let t = scout_mail::thread(&root, ME, None, Some(&hex(id))).unwrap();
    assert_eq!(
        t["messages"][0]["text"].as_str().unwrap().trim(),
        "please review"
    );
    uninstall();
}

// ------------------------------------------------------------------ session pool

fn lookup(e: &Env, id: u64) -> R<Value> {
    e.conn.execute_tool(
        "gmail",
        "GMAIL_FETCH_MESSAGE_BY_MESSAGE_ID",
        None,
        json!({"message_id": hex(id)}),
    )
}
fn one_message(e: &Env) -> u64 {
    e.fake.st().add(
        &plain("p@x.com", "a@x.com", "Pooled", "x"),
        &["\\Inbox"],
        &[],
        1,
        None,
    )
}

#[test]
fn twenty_parallel_calls_open_at_most_three_sessions_and_cache_the_mailbox_map() {
    let e = env();
    let id = one_message(&e);
    let opens_before = e.fake.st().opens;
    e.fake.st().op_delay_ms = 25;
    std::thread::scope(|s| {
        for _ in 0..20 {
            s.spawn(|| lookup(&e, id).expect("call succeeds"));
        }
    });
    let st = e.fake.st();
    let opened = st.opens - opens_before;
    assert!(
        (2..=3).contains(&opened),
        "20 parallel calls opened {opened} sessions (want 2..=3)"
    );
    assert!(
        st.max_live <= 3,
        "never more than 3 live sessions, saw {}",
        st.max_live
    );
    assert!(
        st.lists <= opened,
        "LIST once per session, not once per call: {} lists for {opened} sessions",
        st.lists
    );
    drop(st);
    assert!(e.conn.pool.live(ME) <= 3);
}

#[test]
fn a_session_that_errored_is_not_reused_and_a_healthy_one_is() {
    let e = env();
    let id = one_message(&e);
    let base = e.fake.st().opens;
    lookup(&e, id).unwrap();
    lookup(&e, id).unwrap();
    {
        let st = e.fake.st();
        assert_eq!(
            st.opens - base,
            1,
            "the second call reused the pooled session"
        );
        assert_eq!(st.noops, 1, "a reused session is validated with NOOP");
        assert!(
            st.invalidations >= 1,
            "a reused session re-selects its mailbox"
        );
    }
    e.fake.st().fail_next_search = true;
    assert!(lookup(&e, id).unwrap_err().starts_with("imap:"));
    assert_eq!(
        e.conn.pool.live(ME),
        0,
        "the failed session was dropped, not returned"
    );
    lookup(&e, id).unwrap();
    assert_eq!(
        e.fake.st().opens - base,
        2,
        "the call after the failure needed a new login"
    );
    assert_eq!(e.fake.st().live, 1);
}

#[test]
fn a_pooled_session_whose_noop_fails_is_discarded_and_replaced() {
    let e = env();
    let id = one_message(&e);
    let base = e.fake.st().opens;
    lookup(&e, id).unwrap();
    e.fake.st().noop_fails = true;
    lookup(&e, id).unwrap();
    assert_eq!(e.fake.st().opens - base, 2);
    assert_eq!(e.fake.st().live, 1, "the dead session was dropped");
}

#[test]
fn idle_sessions_older_than_the_limit_are_not_reused() {
    let root = tmp();
    let fake = FakeFactory::new();
    let pool = Arc::new(pool::Pool::new(3, Duration::ZERO, Duration::from_secs(5)));
    let conn = Arc::new(GmailImap::with_pool(
        &root,
        Arc::new(MemorySecretStore::new()),
        fake.clone(),
        pool,
    ));
    conn.set_credential(Some(&cred(ME, "abcdefghijklmnop")))
        .unwrap();
    let id = fake.st().add(
        &plain("p@x.com", "a@x.com", "Pooled", "x"),
        &["\\Inbox"],
        &[],
        1,
        None,
    );
    let base = fake.st().opens;
    for _ in 0..2 {
        conn.execute_tool(
            "gmail",
            "GMAIL_FETCH_MESSAGE_BY_MESSAGE_ID",
            None,
            json!({"message_id": hex(id)}),
        )
        .unwrap();
    }
    assert_eq!(
        fake.st().opens - base,
        2,
        "an expired idle session is replaced"
    );
    assert_eq!(fake.st().live, 1);
}

#[test]
fn changing_the_password_or_removing_the_account_drops_its_pooled_sessions() {
    let e = env();
    let id = one_message(&e);
    lookup(&e, id).unwrap();
    assert_eq!(e.conn.pool.live(ME), 1);
    e.conn
        .set_credential(Some(&cred(ME, "new new new new!")))
        .unwrap();
    assert_eq!(e.conn.pool.live(ME), 0, "password change");
    assert_eq!(e.fake.st().live, 0, "and the connection was really closed");
    lookup(&e, id).unwrap();
    assert_eq!(e.conn.pool.live(ME), 1);
    e.conn.disconnect(&acct_id()).unwrap();
    assert_eq!(e.conn.pool.live(ME), 0, "disconnect");
    e.conn
        .set_credential(Some(&cred(ME, "abcdefghijklmnop")))
        .unwrap();
    lookup(&e, id).unwrap();
    e.conn.set_credential(None).unwrap();
    assert_eq!(e.conn.pool.live(ME), 0, "set_credential(None)");
}

#[test]
fn callers_beyond_the_session_limit_wait_then_fail_loudly_with_an_imap_error() {
    let fake = FakeFactory::new();
    let pool = Arc::new(pool::Pool::new(
        1,
        Duration::from_secs(60),
        Duration::from_millis(150),
    ));
    let mut first = pool.checkout(fake.as_ref(), ME, "pw").unwrap();
    first.finish(true);
    let t = std::time::Instant::now();
    let e = pool
        .checkout(fake.as_ref(), ME, "pw")
        .err()
        .expect("the pool is exhausted");
    assert!(
        e.starts_with("imap:")
            && e.contains("waiting for a free Gmail session")
            && e.contains("0.15s"),
        "{e}"
    );
    assert!(t.elapsed() >= Duration::from_millis(140));
    assert_eq!(
        fake.st().opens,
        1,
        "no second session was opened past the limit"
    );
    // A release wakes the waiter well before its deadline, and it gets the same (reused) session.
    let long = Arc::new(pool::Pool::new(
        1,
        Duration::from_secs(60),
        Duration::from_secs(5),
    ));
    let held = long.checkout(fake.as_ref(), ME, "pw").unwrap();
    std::thread::scope(|s| {
        let waiter = s.spawn(|| long.checkout(fake.as_ref(), ME, "pw").map(|_| ()));
        std::thread::sleep(Duration::from_millis(80));
        let mut held = held;
        held.finish(true);
        drop(held);
        waiter
            .join()
            .unwrap()
            .expect("the waiter got the released session");
    });
}

#[test]
fn a_login_failure_frees_the_slot() {
    let fake = FakeFactory::new();
    fake.st().logins = Some(HashMap::from([(ME.to_string(), "right".to_string())]));
    let pool = pool::Pool::new(1, Duration::from_secs(60), Duration::from_millis(100));
    assert!(pool
        .checkout(fake.as_ref(), ME, "wrong")
        .err()
        .unwrap()
        .contains("login failed"));
    assert_eq!(pool.live(ME), 0);
    assert!(
        pool.checkout(fake.as_ref(), ME, "right").is_ok(),
        "the failed login did not leak the only slot"
    );
}

// ------------------------------------------------------------------ stale selection, vanished rows, trash/spam, drafts

#[test]
fn locating_a_sent_message_forces_a_fresh_selection_on_every_attempt() {
    let e = env();
    e.fake.st().hide_sent = true;
    let before = e.fake.st().invalidations;
    let err = e
        .conn
        .execute_tool(
            "gmail",
            "GMAIL_SEND_EMAIL",
            None,
            json!({"recipient_email": "a@x.com", "subject": "s", "body": "b"}),
        )
        .unwrap_err();
    assert!(err.contains("WAS sent"), "{err}");
    assert!(
        e.fake.st().invalidations - before >= 6,
        "6 locate attempts, each with a fresh selection"
    );
}

#[test]
fn fetch_emails_skips_a_message_that_vanished_and_keeps_the_rest() {
    let e = env();
    let ids: Vec<u64> = (1..=3)
        .map(|i| {
            e.fake.st().add(
                &plain(&format!("v{i}@x.com"), "a@x.com", &format!("S{i}"), "body"),
                &["\\Inbox"],
                &[],
                i,
                None,
            )
        })
        .collect();
    e.fake.st().vanish_on_fetch = vec![ids[1]];
    let r = e
        .conn
        .execute_tool(
            "gmail",
            "GMAIL_FETCH_EMAILS",
            None,
            json!({"query": "in:inbox", "max_results": 3}),
        )
        .unwrap();
    let got: Vec<&str> = r["messages"]
        .as_array()
        .unwrap()
        .iter()
        .map(|m| m["subject"].as_str().unwrap())
        .collect();
    assert_eq!(got, ["S3", "S1"]);
    assert!(r.get("nextPageToken").is_none());
}

#[test]
fn a_message_with_no_preview_body_gets_an_empty_snippet_not_an_error() {
    let e = env();
    e.fake.st().add(
        &plain("n@x.com", "a@x.com", "Empty", ""),
        &["\\Inbox"],
        &[],
        1,
        None,
    );
    e.fake.st().no_preview = true;
    let r = e
        .conn
        .execute_tool(
            "gmail",
            "GMAIL_FETCH_EMAILS",
            None,
            json!({"query": "in:inbox"}),
        )
        .unwrap();
    assert_eq!(r["messages"].as_array().unwrap().len(), 1);
    assert_eq!(r["messages"][0]["snippet"], "");
    assert_eq!(
        r["messages"][0]["subject"], "",
        "no preview means no headers either"
    );
}

fn labels(e: &Env, id: u64, add: &[&str], remove: &[&str]) -> R<Value> {
    e.conn.execute_tool(
        "gmail",
        "GMAIL_ADD_LABEL_TO_EMAIL",
        None,
        json!({"message_id": hex(id), "add_label_ids": add, "remove_label_ids": remove}),
    )
}

#[test]
fn add_label_trash_and_spam_are_verified_in_the_destination_mailbox() {
    let e = env();
    let a = e.fake.st().add(
        &plain("a@x.com", "a@x.com", "A", "x"),
        &["\\Inbox"],
        &[],
        1,
        None,
    );
    let b = e.fake.st().add(
        &plain("b@x.com", "a@x.com", "B", "x"),
        &["\\Inbox"],
        &[],
        2,
        None,
    );
    labels(&e, a, &["TRASH"], &[]).unwrap();
    assert!(e.fake.st().labels_of(a).contains(&"\\Trash".to_string()));
    labels(&e, b, &["SPAM"], &["INBOX"]).unwrap();
    assert!(e.fake.st().labels_of(b).contains(&"\\Spam".to_string()));
    // The server accepted the STORE but nothing moved: loud, not Ok.
    let c = e.fake.st().add(
        &plain("c@x.com", "a@x.com", "C", "x"),
        &["\\Inbox"],
        &[],
        3,
        None,
    );
    e.fake.st().label_trash_is_noop = true;
    let err = labels(&e, c, &["TRASH"], &[]).unwrap_err();
    assert!(err.starts_with("imap:") && err.contains("TRASH"), "{err}");
}

#[test]
fn add_label_says_exactly_which_part_was_applied_when_a_later_step_fails() {
    let e = env();
    let id = e.fake.st().add(
        &plain("p@x.com", "a@x.com", "P", "x"),
        &["\\Inbox"],
        &[],
        1,
        None,
    );
    e.fake.st().fail_store_flags = true;
    let err = labels(&e, id, &["STARRED"], &["INBOX", "UNREAD"]).unwrap_err();
    assert!(err.starts_with("imap:"), "{err}");
    assert!(err.contains("Applied: removed labels"), "{err}");
    assert!(
        err.contains("Failed: marked read") && err.contains("flag store refused"),
        "{err}"
    );
    assert!(err.contains("Not attempted: added labels"), "{err}");
    assert!(
        !e.fake.st().labels_of(id).contains(&"\\Inbox".to_string()),
        "the first part really was applied"
    );
    assert!(
        !e.fake.st().labels_of(id).contains(&"\\Starred".to_string()),
        "the last part really was not"
    );
    // The first step failing says nothing was applied.
    let err = {
        e.fake.st().fail_store_flags = true;
        labels(&e, id, &[], &["UNREAD"]).unwrap_err()
    };
    assert!(err.contains("Applied: nothing"), "{err}");
}

fn draft_in_all_mail(e: &Env) -> u64 {
    e.fake.st().add(
        &plain("d@x.com", "me@gmail.com", "Draft", "wip"),
        &["\\Draft"],
        &["\\Draft"],
        1,
        None,
    )
}
fn delete_draft(e: &Env, id: u64) -> R<Value> {
    e.conn.execute_tool(
        "gmail",
        "GMAIL_DELETE_DRAFT",
        None,
        json!({"draft_id": hex(id)}),
    )
}

#[test]
fn delete_draft_also_clears_the_copy_in_all_mail() {
    let e = env();
    let id = draft_in_all_mail(&e);
    e.fake.st().delete_keeps_in_all = true;
    delete_draft(&e, id).unwrap();
    let labels = e.fake.st().labels_of(id);
    assert!(
        labels.contains(&"\\Trash".to_string()),
        "the leftover copy was moved to Trash: {labels:?}"
    );
    // Plain deletion (message really gone) needs no Trash round trip.
    let e2 = env();
    let id2 = draft_in_all_mail(&e2);
    delete_draft(&e2, id2).unwrap();
    assert!(e2.fake.st().msgs.is_empty());
    assert!(e2.fake.st().log.iter().all(|l| !l.starts_with("copy")));
}

#[test]
fn delete_draft_fails_when_a_copy_stays_outside_trash() {
    let e = env();
    let id = draft_in_all_mail(&e);
    {
        let mut s = e.fake.st();
        s.delete_keeps_in_all = true;
        s.copy_to_trash_is_noop = true;
    }
    let err = delete_draft(&e, id).unwrap_err();
    assert!(
        err.starts_with("imap:") && err.contains("still exists outside Trash"),
        "{err}"
    );
}

// ------------------------------------------------------------------ attachment temp files

#[test]
fn attachment_files_live_under_one_private_per_process_directory_and_old_ones_are_swept() {
    let e = env();
    let m = e.fake.st().add(
        &rich("m2@x.com", None),
        &["\\Inbox"],
        &[],
        1_709_645_400_000,
        None,
    );
    let get = || {
        let r = e
            .conn
            .execute_tool(
                "gmail",
                "GMAIL_GET_ATTACHMENT",
                None,
                json!({"message_id": hex(m), "attachment_id": "2"}),
            )
            .unwrap();
        PathBuf::from(r["file"]["localPath"].as_str().unwrap())
    };
    let (a, b) = (get(), get());
    let dir = std::env::temp_dir().join(format!("scout-imap-{}", std::process::id()));
    assert_eq!(a.parent().unwrap(), dir);
    assert_ne!(
        a, b,
        "random prefix: two downloads of one attachment never collide"
    );
    let name = a.file_name().unwrap().to_str().unwrap();
    assert!(
        name.ends_with("-report.pdf") && name.len() > "report.pdf".len() + 8,
        "{name}"
    );
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        assert_eq!(
            std::fs::metadata(&dir).unwrap().permissions().mode() & 0o777,
            0o700
        );
    }
    // Construction of a connector sweeps entries older than an hour and keeps the fresh ones.
    let old = dir.join("old-leftover.bin");
    std::fs::write(&old, b"x").unwrap();
    let two_hours_ago = std::time::SystemTime::now() - Duration::from_secs(2 * 3600);
    std::fs::OpenOptions::new()
        .write(true)
        .open(&old)
        .unwrap()
        .set_modified(two_hours_ago)
        .unwrap();
    let old_dir = dir.join("old-dir");
    std::fs::create_dir_all(&old_dir).unwrap();
    std::fs::write(old_dir.join("f"), b"x").unwrap();
    std::fs::File::open(&old_dir)
        .unwrap()
        .set_modified(two_hours_ago)
        .unwrap();
    let _fresh_connector = GmailImap::with_parts(
        &tmp(),
        Arc::new(MemorySecretStore::new()),
        FakeFactory::new(),
    );
    assert!(!old.exists(), "an old file was swept");
    assert!(!old_dir.exists(), "an old directory was swept");
    assert!(a.exists() && b.exists(), "fresh files are kept");
    std::fs::remove_file(a).unwrap();
    std::fs::remove_file(b).unwrap();
}
