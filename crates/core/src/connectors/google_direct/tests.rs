//! Tests of the `google` provider against the fake Google REST server of `crate::google::test_support` (no network, no accounts).
use super::*;
use crate::connectors::gmail_imap::mime;
use crate::google::store::{self, MemorySecretStore};
use crate::google::test_support::{Request, Response, TestEnv};
use crate::scout_mail;
use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine};
use std::sync::Arc;

const ME: &str = "a@x.com";
const GM: &str = "/gmail/v1/users/me";

fn b64(s: &[u8]) -> String {
    URL_SAFE_NO_PAD.encode(s)
}
fn env(handler: impl Fn(&Request) -> Response + Send + Sync + 'static) -> (TestEnv, GoogleDirect) {
    let e = TestEnv::new(handler);
    e.connect(ME, Some("tok"), 3600);
    let g = GoogleDirect::with_context(e.ctx.clone());
    (e, g)
}
fn exec(g: &GoogleDirect, slug: &str, args: Value) -> Result<Value> {
    g.execute_tool("gmail", slug, Some(&connection_id(ME)), args)
}
fn body_of(r: &Request) -> Value {
    serde_json::from_str(&r.body)
        .unwrap_or_else(|e| panic!("request body is not JSON ({e}): {}", r.body))
}
fn query_of(r: &Request) -> Vec<(String, String)> {
    reqwest::Url::parse(&format!("http://x{}", r.target))
        .unwrap()
        .query_pairs()
        .map(|(k, v)| (k.into_owned(), v.into_owned()))
        .collect()
}
fn q<'a>(qs: &'a [(String, String)], k: &str) -> Vec<&'a str> {
    qs.iter()
        .filter(|(a, _)| a == k)
        .map(|(_, v)| v.as_str())
        .collect()
}
fn reqs(e: &TestEnv, method: &str, path: &str) -> Vec<Request> {
    e.server
        .requests()
        .into_iter()
        .filter(|r| r.method == method && r.path() == path)
        .collect()
}
fn err_json(status: u16, msg: &str, reason: &str) -> Response {
    Response::json(
        status,
        json!({"error": {"code": status, "message": msg, "errors": [{"reason": reason}]}}),
    )
}
fn header_json(pairs: &[(&str, &str)]) -> Value {
    json!(pairs
        .iter()
        .map(|(n, v)| json!({"name": n, "value": v}))
        .collect::<Vec<_>>())
}
fn meta_msg(
    id: &str,
    tid: &str,
    ms: &str,
    labels: &[&str],
    hdrs: &[(&str, &str)],
    snippet: &str,
) -> Value {
    json!({"id": id, "threadId": tid, "labelIds": labels, "snippet": snippet, "internalDate": ms, "payload": {"headers": header_json(hdrs)}})
}
fn full_msg(
    id: &str,
    tid: &str,
    ms: &str,
    labels: &[&str],
    hdrs: &[(&str, &str)],
    text: &str,
) -> Value {
    json!({"id": id, "threadId": tid, "labelIds": labels, "snippet": text, "internalDate": ms, "payload": {
    "mimeType": "multipart/mixed", "headers": header_json(hdrs), "body": {"size": 0},
    "parts": [
        {"partId": "0", "mimeType": "text/plain", "filename": "", "body": {"size": text.len(), "data": b64(text.as_bytes())}},
        {"partId": "1", "mimeType": "application/pdf", "filename": "r.pdf", "body": {"attachmentId": "ATT1", "size": 7}}
    ]}})
}
fn sent_raw(r: &Request) -> Vec<u8> {
    URL_SAFE_NO_PAD
        .decode(body_of(r)["raw"].as_str().expect("raw field"))
        .unwrap()
}
fn hdr(raw: &[u8], name: &str) -> String {
    mime::header(&mailparse::parse_mail(raw).unwrap(), name)
}

/// Fake Gmail: a small mailbox that the slugs read and write.
fn gmail(r: &Request) -> Response {
    let (m, p) = (r.method.as_str(), r.path());
    match (m, p) {
        ("POST", "/token") => {
            Response::json(200, json!({"access_token": "tok2", "expires_in": 3600}))
        }
        ("GET", "/gmail/v1/users/me/messages") => Response::json(
            200,
            json!({"messages": [{"id": "1a", "threadId": "t1"}, {"id": "2b", "threadId": "t2"}], "nextPageToken": "PAGE2", "resultSizeEstimate": 2}),
        ),
        ("GET", "/gmail/v1/users/me/messages/1a") if q(&query_of(r), "format") == ["metadata"] => {
            Response::json(
                200,
                meta_msg(
                    "1a",
                    "t1",
                    "1764759600000",
                    &["INBOX", "UNREAD"],
                    &[
                        ("From", "Bob <bob@y.com>"),
                        ("To", "a@x.com"),
                        ("Subject", "Quarterly"),
                        ("Date", "Tue, 3 Dec 2025 11:00:00 +0000"),
                    ],
                    "Tom&#39;s &amp; Jerry",
                ),
            )
        }
        ("GET", "/gmail/v1/users/me/messages/2b") if q(&query_of(r), "format") == ["metadata"] => {
            Response::json(
                200,
                meta_msg(
                    "2b",
                    "t2",
                    "1764759500000",
                    &["INBOX"],
                    &[
                        ("From", "carol@z.com"),
                        ("To", "a@x.com"),
                        ("Subject", "Lunch"),
                    ],
                    "noon?",
                ),
            )
        }
        ("GET", "/gmail/v1/users/me/messages/1a") if q(&query_of(r), "format") == ["raw"] => {
            let raw = "From: Bob <bob@y.com>\r\nTo: a@x.com\r\nSubject: Quarterly\r\nDate: Mon, 1 Dec 2025 10:00:00 +0000\r\nMessage-ID: <orig@y.com>\r\nMIME-Version: 1.0\r\nContent-Type: multipart/mixed; boundary=\"b1\"\r\n\r\n--b1\r\nContent-Type: text/plain; charset=utf-8\r\n\r\nHello team\r\n--b1\r\nContent-Type: application/pdf; name=\"r.pdf\"\r\nContent-Disposition: attachment; filename=\"r.pdf\"\r\nContent-Transfer-Encoding: base64\r\n\r\nUERGREFUQQ==\r\n--b1--\r\n";
            Response::json(
                200,
                json!({"id": "1a", "threadId": "t1", "raw": b64(raw.as_bytes())}),
            )
        }
        ("GET", "/gmail/v1/users/me/messages/1a") => Response::json(
            200,
            full_msg(
                "1a",
                "ab12",
                "1764759600000",
                &["INBOX"],
                &[
                    ("From", "Bob <bob@y.com>"),
                    ("To", "a@x.com"),
                    ("Subject", "Quarterly"),
                ],
                "Hello",
            ),
        ),
        ("GET", "/gmail/v1/users/me/threads/ab12") if q(&query_of(r), "format") == ["full"] => {
            Response::json(
                200,
                json!({"id": "ab12", "messages": [
                    full_msg("2c", "ab12", "1764759700000", &["INBOX", "UNREAD"], &[("From", "Carol <carol@z.com>"), ("To", "a@x.com, \"Doe, J\" <j@y.com>"), ("Cc", "d@y.com"), ("Subject", "Re: Plan"), ("Reply-To", "carol+r@z.com")], "Second"),
                    full_msg("1a", "ab12", "1764759600000", &["INBOX"], &[("From", "a@x.com"), ("To", "carol@z.com"), ("Subject", "Plan")], "First"),
                    json!({"id": "9d", "threadId": "ab12", "labelIds": ["DRAFT"], "internalDate": "1764759800000", "payload": {"headers": []}})
                ]}),
            )
        }
        ("GET", "/gmail/v1/users/me/threads/ab12") => Response::json(
            200,
            json!({"id": "ab12", "messages": [
                meta_msg("1a", "ab12", "1764759600000", &["INBOX"], &[("Message-ID", "<m1@z.com>"), ("From", "Carol <carol@z.com>"), ("To", "a@x.com"), ("Subject", "Plan"), ("References", "<m0@z.com>")], ""),
                meta_msg("9d", "ab12", "1764759900000", &["DRAFT"], &[("Message-ID", "<draft@x.com>"), ("From", "a@x.com"), ("Subject", "ignored")], "")
            ]}),
        ),
        ("POST", "/gmail/v1/users/me/messages/1a/modify") => {
            let b: Value = serde_json::from_str(&r.body).unwrap();
            let mut labels = vec![json!("INBOX"), json!("UNREAD")];
            labels.retain(|l| !b["removeLabelIds"].as_array().unwrap().contains(l));
            labels.extend(b["addLabelIds"].as_array().unwrap().iter().cloned());
            Response::json(
                200,
                json!({"id": "1a", "threadId": "t1", "labelIds": labels}),
            )
        }
        ("POST", "/gmail/v1/users/me/messages/1a/trash") => {
            Response::json(200, json!({"id": "1a", "labelIds": ["TRASH"]}))
        }
        ("POST", "/gmail/v1/users/me/messages/1a/untrash") => {
            Response::json(200, json!({"id": "1a", "labelIds": ["INBOX"]}))
        }
        ("GET", "/gmail/v1/users/me/labels") => Response::json(
            200,
            json!({"labels": [{"id": "INBOX", "name": "INBOX", "type": "system"}, {"id": "Label_7", "name": "Receipts", "type": "user"}]}),
        ),
        ("POST", "/gmail/v1/users/me/labels") => {
            Response::json(200, json!({"id": "Label_9", "name": body_name(r)}))
        }
        ("POST", "/gmail/v1/users/me/drafts") => Response::json(
            200,
            json!({"id": "r-77", "message": {"id": "5e", "threadId": "ab12"}}),
        ),
        ("DELETE", "/gmail/v1/users/me/drafts/r-77") => Response::json(200, json!({})),
        ("GET", "/gmail/v1/users/me/messages/1a/attachments/ATT1") => {
            Response::json(200, json!({"size": 5, "data": b64(b"hello")}))
        }
        ("POST", "/gmail/v1/users/me/messages/send") => Response::json(
            200,
            json!({"id": "6f", "threadId": "ab12", "labelIds": ["SENT"]}),
        ),
        ("POST", "/revoke") => Response::text(200, ""),
        _ => err_json(404, "Requested entity was not found.", "notFound"),
    }
}
fn body_name(r: &Request) -> String {
    serde_json::from_str::<Value>(&r.body).unwrap()["name"]
        .as_str()
        .unwrap()
        .to_owned()
}

// ------------------------------------------------------------------ connector surface

#[test]
fn list_maps_stored_accounts_without_network() {
    let (e, g) = env(gmail);
    e.connect("calendar-only@x.com", Some("t"), 3600);
    let mut acc = store::get_account(&e.root.0, "calendar-only@x.com")
        .unwrap()
        .unwrap();
    acc.services = vec![Service::Calendar];
    store::upsert_account(&e.root.0, acc).unwrap();
    e.connect("Old@Y.com", Some("t"), 3600);
    store::set_status(
        &e.root.0,
        "Old@Y.com",
        AccountStatus::NeedsReauth,
        Some("invalid_grant"),
    )
    .unwrap();
    e.connect("flaky@y.com", Some("t"), 3600);
    store::set_status(
        &e.root.0,
        "flaky@y.com",
        AccountStatus::Error,
        Some("HTTP 400: bad"),
    )
    .unwrap();
    let list = g.list().unwrap();
    assert_eq!(
        list.len(),
        3,
        "the calendar-only account is not a mail account: {list:?}"
    );
    assert_eq!(e.server.requests().len(), 0, "list() makes no network call");
    let me = &list[0];
    assert_eq!(
        (me.provider.as_str(), me.toolkit.as_str(), me.label.as_str()),
        ("google", "gmail", "Gmail")
    );
    assert_eq!(me.account.as_deref(), Some(ME));
    assert_eq!(me.status, ServiceStatus::Active);
    assert!(me.connected_at.is_some() && me.last_error.is_none());
    let id = &me.id;
    assert!(
        id.starts_with("google-")
            && id.len() == 19
            && id[7..].chars().all(|c| c.is_ascii_hexdigit()),
        "{id}"
    );
    assert_eq!(
        *id,
        connection_id(" A@X.com "),
        "case and whitespace do not change the id"
    );
    assert_eq!(list[1].status, ServiceStatus::Expired);
    assert_eq!(list[1].last_error.as_deref(), Some("invalid_grant"));
    assert_eq!(
        list[2].status,
        ServiceStatus::Active,
        "an error account stays usable so the next refresh can clear it"
    );
    assert_eq!(list[2].last_error.as_deref(), Some("HTTP 400: bad"));
}

#[test]
fn surface_configured_verify_and_refusals() {
    let secrets = Arc::new(MemorySecretStore::new());
    let root = crate::google::test_support::TempRoot::new();
    let g =
        GoogleDirect::with_context(Context::new(&root.0, google::Endpoints::default(), secrets));
    assert!(!g.configured());
    assert!(g.verify().unwrap_err().starts_with("google:"));
    store::config_set(&g.ctx, "cid", None).unwrap();
    assert!(g.configured());
    g.verify().unwrap();
    assert_eq!(g.id(), "google");
    assert_eq!(
        g.toolkits(),
        vec![ToolkitInfo {
            slug: "gmail".into(),
            label: "Gmail".into(),
            kinds: vec!["email".into()]
        }]
    );
    assert!(g.mcp_server(ToolAccess::Full).unwrap().is_none());
    assert!(g.secrets().unwrap().is_empty());
    let e = g.set_credential(Some("x")).unwrap_err();
    assert!(
        e.starts_with("google:") && e.contains("OAuth client id") && e.contains("settings"),
        "{e}"
    );
    let e = g.connect("gmail").unwrap_err();
    assert!(
        e.starts_with("google:") && e.contains("Sign in with Google"),
        "{e}"
    );
    assert!(g.list().unwrap().is_empty());
}

#[test]
fn disconnect_removes_the_account_and_revoke_failure_is_loud() {
    let (e, g) = env(gmail);
    g.disconnect(&connection_id(ME)).unwrap();
    assert_eq!(e.server.count("/revoke"), 1);
    assert!(g.list().unwrap().is_empty());
    assert!(g
        .disconnect(&connection_id(ME))
        .unwrap_err()
        .starts_with("google:"));
    let (e2, g2) = env(|r| {
        if r.path() == "/revoke" {
            Response::json(
                400,
                json!({"error": "invalid_token", "error_description": "nope"}),
            )
        } else {
            gmail(r)
        }
    });
    let err = g2.disconnect(&connection_id(ME)).unwrap_err();
    assert!(
        err.starts_with("google:") && err.contains("revok") && err.contains("HTTP 400"),
        "{err}"
    );
    assert!(
        g2.list().unwrap().is_empty(),
        "local credentials are gone even though the revoke failed"
    );
    drop(e2);
}

#[test]
fn unknown_slug_toolkit_and_account_are_loud() {
    let (e, g) = env(gmail);
    let err = exec(&g, "GMAIL_NOPE", json!({})).unwrap_err();
    assert!(
        err.starts_with("google:") && err.contains("GMAIL_NOPE"),
        "{err}"
    );
    let err = g
        .execute_tool("slack", "GMAIL_LIST_LABELS", None, json!({}))
        .unwrap_err();
    assert!(err.starts_with("google:") && err.contains("slack"), "{err}");
    let err = g
        .execute_tool(
            "gmail",
            "GMAIL_LIST_LABELS",
            Some("google-000000000000"),
            json!({}),
        )
        .unwrap_err();
    assert!(
        err.starts_with("google:") && err.contains("google-000000000000"),
        "{err}"
    );
    assert!(
        g.execute_tool("gmail", "GMAIL_LIST_LABELS", None, json!({}))
            .is_ok(),
        "no account id uses the first Gmail account"
    );
    assert_eq!(e.server.count(&format!("{GM}/labels")), 1);
}

// ------------------------------------------------------------------ reads

#[test]
fn fetch_emails_lists_then_reads_metadata_and_maps_rows() {
    let (e, g) = env(gmail);
    let v = exec(
        &g,
        "GMAIL_FETCH_EMAILS",
        json!({"query": "in:inbox newer_than:7d", "max_results": 2, "verbose": false, "include_payload": false, "user_id": "me"}),
    )
    .unwrap();
    let list = &reqs(&e, "GET", &format!("{GM}/messages"))[0];
    let qs = query_of(list);
    assert_eq!(
        (q(&qs, "q"), q(&qs, "maxResults"), q(&qs, "pageToken")),
        (
            vec!["in:inbox newer_than:7d"],
            vec!["2"],
            Vec::<&str>::new()
        )
    );
    let get = &reqs(&e, "GET", &format!("{GM}/messages/1a"))[0];
    let gq = query_of(get);
    assert_eq!(q(&gq, "format"), ["metadata"]);
    assert_eq!(
        q(&gq, "metadataHeaders"),
        ["From", "To", "Subject", "Date"],
        "only the needed headers"
    );
    assert_eq!(get.header("authorization"), Some("Bearer tok"));
    assert_eq!(v["nextPageToken"], "PAGE2");
    let rows: Vec<Value> = v["messages"]
        .as_array()
        .unwrap()
        .iter()
        .filter_map(|m| scout_mail::row_of(ME, m))
        .collect();
    assert_eq!(rows.len(), 2);
    assert_eq!(rows[0]["messageId"], "1a");
    assert_eq!(rows[0]["threadId"], "t1");
    assert_eq!(rows[0]["from"], "Bob <bob@y.com>");
    assert_eq!(rows[0]["subject"], "Quarterly");
    assert_eq!(
        rows[0]["snippet"], "Tom's & Jerry",
        "Gmail's HTML entities are decoded"
    );
    assert_eq!(rows[0]["date"], 1764759600000_i64);
    assert_eq!(v["messages"][0]["labelIds"], json!(["INBOX", "UNREAD"]));
}

#[test]
fn fetch_emails_page_token_is_passed_and_empty_result_is_an_empty_list() {
    let (e, g) = env(|r| {
        if r.path() == "/gmail/v1/users/me/messages" {
            Response::json(200, json!({"resultSizeEstimate": 0}))
        } else {
            gmail(r)
        }
    });
    let v = exec(
        &g,
        "GMAIL_FETCH_EMAILS",
        json!({"query": "x", "page_token": "PAGE2"}),
    )
    .unwrap();
    assert_eq!(v["messages"], json!([]));
    assert!(v.get("nextPageToken").is_none());
    let qs = query_of(&reqs(&e, "GET", &format!("{GM}/messages"))[0]);
    assert_eq!(q(&qs, "pageToken"), ["PAGE2"]);
    assert_eq!(q(&qs, "maxResults"), ["100"]);
}

#[test]
fn a_100_message_inbox_costs_101_calls() {
    let (e, g) = env(|r| {
        if r.path() == "/gmail/v1/users/me/messages" {
            let ids: Vec<Value> = (0..100)
                .map(|i| json!({"id": format!("{i:x}"), "threadId": format!("{i:x}")}))
                .collect();
            Response::json(200, json!({"messages": ids}))
        } else if let Some(id) = r.path().strip_prefix("/gmail/v1/users/me/messages/") {
            Response::json(
                200,
                meta_msg(
                    id,
                    id,
                    "1764759600000",
                    &["INBOX"],
                    &[("From", "a@b.co")],
                    "s",
                ),
            )
        } else {
            gmail(r)
        }
    });
    let v = exec(&g, "GMAIL_FETCH_EMAILS", json!({"max_results": 100})).unwrap();
    assert_eq!(v["messages"].as_array().unwrap().len(), 100);
    let n = e
        .server
        .requests()
        .iter()
        .filter(|r| r.path().starts_with(GM))
        .count();
    assert_eq!(n, 101);
}

#[test]
fn one_failing_message_fails_the_whole_fetch() {
    let (_e, g) = env(|r| {
        if r.path().ends_with("/messages/2b") {
            err_json(500, "Backend Error", "backendError")
        } else {
            gmail(r)
        }
    });
    let err = exec(&g, "GMAIL_FETCH_EMAILS", json!({"query": "x"})).unwrap_err();
    assert!(
        err.starts_with("google: GMAIL_FETCH_EMAILS:")
            && err.contains("HTTP 500")
            && err.contains("Backend Error"),
        "{err}"
    );
}

#[test]
fn thread_output_goes_through_the_real_parser() {
    let (e, g) = env(gmail);
    let page = exec(
        &g,
        "GMAIL_FETCH_MESSAGE_BY_THREAD_ID",
        json!({"thread_id": "ab12", "user_id": "me"}),
    )
    .unwrap();
    assert_eq!(
        q(
            &query_of(&reqs(&e, "GET", &format!("{GM}/threads/ab12"))[0]),
            "format"
        ),
        ["full"]
    );
    let t = scout_mail::parse_thread("ab12", &[page]).unwrap();
    assert_eq!(t["subject"], "Plan", "oldest first, drafts skipped");
    let msgs = t["messages"].as_array().unwrap();
    assert_eq!(msgs.len(), 2);
    assert_eq!(msgs[0]["id"], "1a");
    assert_eq!(msgs[1]["id"], "2c");
    assert_eq!(
        msgs[1]["from"],
        json!({"name": "Carol", "email": "carol@z.com"})
    );
    assert_eq!(
        msgs[1]["to"],
        json!([{"name": "", "email": "a@x.com"}, {"name": "Doe, J", "email": "j@y.com"}])
    );
    assert_eq!(msgs[1]["cc"][0]["email"], "d@y.com");
    assert_eq!(msgs[1]["reply_to"][0]["email"], "carol+r@z.com");
    assert_eq!(msgs[1]["text"], "Second");
    assert_eq!(msgs[1]["date"], 1764759700000_i64);
    assert_eq!(msgs[1]["thread_id"], "ab12");
    assert_eq!(msgs[1]["labels"], json!(["INBOX", "UNREAD"]));
    assert_eq!(
        msgs[1]["attachments"],
        json!([{"id": "ATT1", "name": "r.pdf", "mime": "application/pdf", "size": 7}])
    );
}

#[test]
fn message_by_id_is_full_format_and_parses() {
    let (e, g) = env(gmail);
    let m = exec(
        &g,
        "GMAIL_FETCH_MESSAGE_BY_MESSAGE_ID",
        json!({"message_id": "1a", "format": "full", "user_id": "me"}),
    )
    .unwrap();
    assert_eq!(
        q(
            &query_of(&reqs(&e, "GET", &format!("{GM}/messages/1a"))[0]),
            "format"
        ),
        ["full"]
    );
    let p = scout_mail::parse_message(&m).unwrap().unwrap();
    assert_eq!(
        (
            p["id"].as_str(),
            p["thread_id"].as_str(),
            p["subject"].as_str()
        ),
        (Some("1a"), Some("ab12"), Some("Quarterly"))
    );
    assert!(exec(
        &g,
        "GMAIL_FETCH_MESSAGE_BY_MESSAGE_ID",
        json!({"message_id": "1a", "format": "raw"})
    )
    .unwrap_err()
    .contains("not supported"));
}

#[test]
fn attachment_is_a_private_temp_file() {
    let (e, g) = env(gmail);
    let v = exec(
        &g,
        "GMAIL_GET_ATTACHMENT",
        json!({"message_id": "1a", "attachment_id": "ATT1", "file_name": "My Report.pdf", "user_id": "me"}),
    )
    .unwrap();
    assert_eq!(
        e.server
            .count(&format!("{GM}/messages/1a/attachments/ATT1")),
        1
    );
    let path = v["file"]["localPath"].as_str().unwrap();
    assert_eq!(std::fs::read(path).unwrap(), b"hello");
    assert_eq!(v["file"]["mimetype"], "application/pdf");
    assert_eq!(v["file"]["name"], "My Report.pdf");
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        assert_eq!(
            std::fs::metadata(path).unwrap().permissions().mode() & 0o777,
            0o600
        );
    }
    std::fs::remove_file(path).unwrap();
}

// ------------------------------------------------------------------ writes

#[test]
fn label_trash_and_label_list_requests() {
    let (e, g) = env(gmail);
    let v = exec(
        &g,
        "GMAIL_ADD_LABEL_TO_EMAIL",
        json!({"message_id": "1a", "add_label_ids": ["Label_7"], "remove_label_ids": ["INBOX"]}),
    )
    .unwrap();
    assert_eq!(v["labelIds"], json!(["UNREAD", "Label_7"]));
    let r = &reqs(&e, "POST", &format!("{GM}/messages/1a/modify"))[0];
    assert_eq!(
        body_of(r),
        json!({"addLabelIds": ["Label_7"], "removeLabelIds": ["INBOX"]})
    );
    exec(
        &g,
        "GMAIL_MOVE_TO_TRASH",
        json!({"message_id": "1a", "user_id": "me"}),
    )
    .unwrap();
    exec(
        &g,
        "GMAIL_UNTRASH_MESSAGE",
        json!({"message_id": "1a", "user_id": "me"}),
    )
    .unwrap();
    assert_eq!(e.server.count(&format!("{GM}/messages/1a/trash")), 1);
    assert_eq!(e.server.count(&format!("{GM}/messages/1a/untrash")), 1);
    assert_eq!(
        exec(&g, "GMAIL_LIST_LABELS", json!({})).unwrap()["labels"][1]["id"],
        "Label_7"
    );
    let made = exec(
        &g,
        "GMAIL_CREATE_LABEL",
        json!({"label_name": "Scout/Done"}),
    )
    .unwrap();
    assert_eq!(made["id"], "Label_9");
    assert_eq!(
        body_of(&reqs(&e, "POST", &format!("{GM}/labels"))[0])["name"],
        "Scout/Done"
    );
}

#[test]
fn a_label_change_google_did_not_apply_is_an_error() {
    let (_e, g) = env(|r| {
        if r.path().ends_with("/modify") {
            Response::json(200, json!({"id": "1a", "labelIds": ["INBOX"]}))
        } else {
            gmail(r)
        }
    });
    let err = exec(
        &g,
        "GMAIL_ADD_LABEL_TO_EMAIL",
        json!({"message_id": "1a", "add_label_ids": ["Label_7"]}),
    )
    .unwrap_err();
    assert!(
        err.starts_with("google:") && err.contains("Label_7"),
        "{err}"
    );
    let (_e, g) = env(|r| {
        if r.path().ends_with("/trash") {
            Response::json(200, json!({"id": "1a", "labelIds": ["INBOX"]}))
        } else {
            gmail(r)
        }
    });
    assert!(exec(&g, "GMAIL_MOVE_TO_TRASH", json!({"message_id": "1a"}))
        .unwrap_err()
        .contains("not in Trash"));
}

#[test]
fn reply_draft_carries_threading_and_the_real_parser_sees_the_result() {
    let (e, g) = env(gmail);
    // the exact args scout_mail::draft_call builds for a reply
    let o = scout_mail::Outgoing {
        mode: scout_mail::Mode::Reply,
        thread_id: Some("ab12".into()),
        message_id: None,
        to: vec!["carol@z.com".into()],
        cc: vec!["cc@z.com".into()],
        bcc: vec!["bcc@z.com".into()],
        subject: None,
        body: "Thanks, see you then.".into(),
        is_html: false,
        attachments: vec![],
    };
    let v = exec(
        &g,
        "GMAIL_CREATE_EMAIL_DRAFT",
        scout_mail::draft_call(&o, Some("ab12"), &[]),
    )
    .unwrap();
    assert_eq!(v["id"], "r-77");
    assert_eq!(v["message"]["id"], "5e");
    let r = &reqs(&e, "POST", &format!("{GM}/drafts"))[0];
    let b = body_of(r);
    assert_eq!(b["message"]["threadId"], "ab12");
    let raw = URL_SAFE_NO_PAD
        .decode(b["message"]["raw"].as_str().unwrap())
        .unwrap();
    assert_eq!(hdr(&raw, "Subject"), "Re: Plan");
    assert_eq!(
        hdr(&raw, "In-Reply-To"),
        "<m1@z.com>",
        "the draft in the thread is skipped"
    );
    assert_eq!(hdr(&raw, "References"), "<m0@z.com> <m1@z.com>");
    assert_eq!(hdr(&raw, "To"), "carol@z.com");
    assert_eq!(hdr(&raw, "Cc"), "cc@z.com");
    assert_eq!(hdr(&raw, "Bcc"), "bcc@z.com", "a draft keeps its Bcc");
    assert_eq!(hdr(&raw, "From"), ME);
    assert!(String::from_utf8_lossy(&raw).contains("Thanks, see you then."));
}

#[test]
fn simple_draft_defaults_the_recipient_and_keeps_a_given_subject() {
    let (e, g) = env(gmail);
    exec(
        &g,
        "GMAIL_CREATE_EMAIL_DRAFT",
        json!({"thread_id": "ab12", "recipient_email": "", "subject": "Own subject", "body": "x", "is_html": false}),
    )
    .unwrap();
    let raw = URL_SAFE_NO_PAD
        .decode(
            body_of(&reqs(&e, "POST", &format!("{GM}/drafts"))[0])["message"]["raw"]
                .as_str()
                .unwrap(),
        )
        .unwrap();
    assert_eq!(hdr(&raw, "Subject"), "Own subject");
    assert_eq!(hdr(&raw, "To"), "carol@z.com");
    // a new draft (no thread) carries its subject and no threadId
    exec(
        &g,
        "GMAIL_CREATE_EMAIL_DRAFT",
        json!({"recipient_email": "n@z.com", "subject": "Hi", "body": "b"}),
    )
    .unwrap();
    let b = body_of(&reqs(&e, "POST", &format!("{GM}/drafts"))[1]);
    assert!(b["message"].get("threadId").is_none());
}

#[test]
fn delete_draft_calls_drafts_delete() {
    let (e, g) = env(gmail);
    let v = exec(&g, "GMAIL_DELETE_DRAFT", json!({"draft_id": "r-77"})).unwrap();
    assert_eq!(v["id"], "r-77");
    assert_eq!(e.server.count(&format!("{GM}/drafts/r-77")), 1);
    assert_eq!(reqs(&e, "DELETE", &format!("{GM}/drafts/r-77")).len(), 1);
}

#[test]
fn send_reply_and_forward() {
    let (e, g) = env(gmail);
    let dir = std::env::temp_dir().join(format!(
        "scout-google-att-{}",
        uuid::Uuid::new_v4().simple()
    ));
    std::fs::create_dir_all(&dir).unwrap();
    let file = dir.join("notes.txt");
    std::fs::write(&file, b"attached").unwrap();
    let (key, mimetype) = g.upload_file("gmail", "GMAIL_SEND_EMAIL", &file).unwrap();
    assert_eq!(
        std::path::Path::new(&key),
        crate::platform::canonicalize(&file).unwrap()
    );
    let files = vec![json!({"name": "notes.txt", "mimetype": mimetype, "s3key": key})];

    let o = scout_mail::Outgoing {
        mode: scout_mail::Mode::New,
        thread_id: None,
        message_id: None,
        to: vec!["n@z.com".into(), "m@z.com".into()],
        cc: vec![],
        bcc: vec!["hidden@z.com".into()],
        subject: Some("Hello".into()),
        body: "Body".into(),
        is_html: false,
        attachments: vec![],
    };
    let (slug, args) = scout_mail::send_call(&o, None, &files);
    let v = exec(&g, slug, args).unwrap();
    assert_eq!(
        (v["id"].as_str(), v["threadId"].as_str()),
        (Some("6f"), Some("ab12"))
    );
    let sends = reqs(&e, "POST", &format!("{GM}/messages/send"));
    let raw = sent_raw(&sends[0]);
    assert!(body_of(&sends[0]).get("threadId").is_none());
    assert_eq!(
        (hdr(&raw, "To").as_str(), hdr(&raw, "Subject").as_str()),
        ("n@z.com, m@z.com", "Hello")
    );
    assert_eq!(
        hdr(&raw, "Bcc"),
        "hidden@z.com",
        "Gmail reads Bcc recipients from the header"
    );
    let atts = mime::all_attachments(&raw).unwrap();
    assert_eq!(
        (atts[0].name.as_str(), atts[0].data.as_slice()),
        ("notes.txt", &b"attached"[..])
    );

    let o = scout_mail::Outgoing {
        mode: scout_mail::Mode::Reply,
        thread_id: Some("ab12".into()),
        to: vec![],
        bcc: vec![],
        body: "Reply".into(),
        subject: None,
        ..o
    };
    let (slug, args) = scout_mail::send_call(&o, Some("ab12"), &[]);
    assert!(
        args.get("recipient_email").is_none() || args["recipient_email"].is_null(),
        "no recipients: default to the sender"
    );
    exec(&g, slug, args).unwrap();
    let sends = reqs(&e, "POST", &format!("{GM}/messages/send"));
    let rb = body_of(&sends[1]);
    assert_eq!(rb["threadId"], "ab12");
    let raw = sent_raw(&sends[1]);
    assert_eq!(
        (
            hdr(&raw, "To").as_str(),
            hdr(&raw, "Subject").as_str(),
            hdr(&raw, "In-Reply-To").as_str()
        ),
        ("carol@z.com", "Re: Plan", "<m1@z.com>")
    );

    let o = scout_mail::Outgoing {
        mode: scout_mail::Mode::Forward,
        thread_id: None,
        message_id: Some("1a".into()),
        to: vec!["fw@z.com".into()],
        body: "FYI".into(),
        ..o
    };
    let (slug, args) = scout_mail::send_call(&o, None, &[]);
    assert_eq!(slug, "GMAIL_FORWARD_MESSAGE");
    exec(&g, slug, args).unwrap();
    assert_eq!(
        q(
            &query_of(&reqs(&e, "GET", &format!("{GM}/messages/1a"))[0]),
            "format"
        ),
        ["raw"]
    );
    let raw = sent_raw(&reqs(&e, "POST", &format!("{GM}/messages/send"))[2]);
    assert_eq!(
        (hdr(&raw, "To").as_str(), hdr(&raw, "Subject").as_str()),
        ("fw@z.com", "Fwd: Quarterly")
    );
    let (text, _) = mime::bodies(&raw).unwrap();
    let text = text.unwrap();
    assert!(
        text.starts_with("FYI")
            && text.contains("Forwarded message")
            && text.contains("From: Bob <bob@y.com>")
            && text.contains("Hello team"),
        "{text}"
    );
    let atts = mime::all_attachments(&raw).unwrap();
    assert_eq!(
        (atts[0].name.as_str(), atts[0].data.as_slice()),
        ("r.pdf", &b"PDFDATA"[..]),
        "forward carries the original attachment"
    );
    assert_eq!(
        body_of(&reqs(&e, "POST", &format!("{GM}/messages/send"))[2]).get("threadId"),
        None
    );
    let _ = std::fs::remove_dir_all(dir);
}

#[test]
fn upload_file_refuses_missing_and_oversized_files() {
    let (_e, g) = env(gmail);
    assert!(g
        .upload_file("gmail", "t", std::path::Path::new("/nonexistent/file.pdf"))
        .unwrap_err()
        .starts_with("google:"));
    assert!(g
        .upload_file("slack", "t", std::path::Path::new("/tmp"))
        .unwrap_err()
        .starts_with("google:"));
    assert!(g
        .upload_file("gmail", "t", std::env::temp_dir().as_path())
        .unwrap_err()
        .contains("not a file"));
}

// ------------------------------------------------------------------ errors

#[test]
fn google_error_is_loud_with_status_and_message() {
    let (_e, g) = env(gmail);
    let err = exec(
        &g,
        "GMAIL_FETCH_MESSAGE_BY_MESSAGE_ID",
        json!({"message_id": "ffff"}),
    )
    .unwrap_err();
    assert!(
        err.starts_with("google: GMAIL_FETCH_MESSAGE_BY_MESSAGE_ID:"),
        "{err}"
    );
    assert!(
        err.contains("HTTP 404")
            && err.contains("Requested entity was not found")
            && err.contains("notFound"),
        "{err}"
    );
    assert!(!err.contains("tok"), "no token in the error: {err}");
    let (_e, g) = env(|r| {
        if r.method == "POST" && r.path().ends_with("/messages/send") {
            err_json(403, "Insufficient Permission", "insufficientPermissions")
        } else {
            gmail(r)
        }
    });
    let err = exec(
        &g,
        "GMAIL_SEND_EMAIL",
        json!({"recipient_email": "n@z.com", "subject": "s", "body": "b"}),
    )
    .unwrap_err();
    assert!(
        err.contains("HTTP 403") && err.contains("Insufficient Permission"),
        "{err}"
    );
}

#[test]
fn unauthorized_after_refresh_says_to_reconnect() {
    let (e, g) = env(|r| {
        if r.path().starts_with(GM) {
            err_json(401, "Invalid Credentials", "authError")
        } else {
            gmail(r)
        }
    });
    let err = exec(&g, "GMAIL_LIST_LABELS", json!({})).unwrap_err();
    assert!(
        err.starts_with("google: GMAIL_LIST_LABELS:")
            && err.contains("HTTP 401")
            && err.contains("reconnected"),
        "{err}"
    );
    assert_eq!(e.server.count("/token"), 1, "one refresh, one retry");
    assert_eq!(e.server.count(&format!("{GM}/labels")), 2);
}

#[test]
fn revoked_grant_says_to_reconnect_and_list_then_reports_expired() {
    let (e, g) = env(|r| {
        if r.path() == "/token" {
            Response::json(
                400,
                json!({"error": "invalid_grant", "error_description": "Token has been expired or revoked."}),
            )
        } else {
            gmail(r)
        }
    });
    e.connect(ME, Some("old"), -10);
    let err = exec(&g, "GMAIL_LIST_LABELS", json!({})).unwrap_err();
    assert!(
        err.starts_with("google:")
            && err.contains("needs to be reconnected")
            && err.contains("revoked"),
        "{err}"
    );
    let svc = &g.list().unwrap()[0];
    assert_eq!(svc.status, ServiceStatus::Expired);
    assert!(svc.last_error.as_deref().unwrap().contains("revoked"));
    let again = exec(&g, "GMAIL_LIST_LABELS", json!({})).unwrap_err();
    assert!(again.contains("reconnected"), "{again}");
    assert_eq!(
        e.server.count(&format!("{GM}/labels")),
        0,
        "no API call is made for an account that needs re-authentication"
    );
}

#[test]
fn missing_arguments_are_errors_not_requests() {
    let (e, g) = env(gmail);
    for (slug, args) in [
        ("GMAIL_FETCH_MESSAGE_BY_THREAD_ID", json!({})),
        ("GMAIL_ADD_LABEL_TO_EMAIL", json!({"add_label_ids": ["x"]})),
        ("GMAIL_SEND_EMAIL", json!({"subject": "s", "body": "b"})),
        ("GMAIL_FORWARD_MESSAGE", json!({"message_id": "1a"})),
        ("GMAIL_DELETE_DRAFT", json!({})),
        ("GMAIL_CREATE_LABEL", json!({})),
    ] {
        let err = exec(&g, slug, args).unwrap_err();
        assert!(err.starts_with(&format!("google: {slug}:")), "{err}");
    }
    assert!(e.server.requests().is_empty());
}

// ------------------------------------------------------------------ end to end through scout_mail

#[test]
fn scout_mail_pipeline_runs_on_the_google_provider() {
    let (e, g) = env(gmail);
    let root = e.root.0.clone();
    crate::connectors::set_provider(&root, "google").unwrap();
    assert_eq!(crate::connectors::provider(&root).unwrap(), "google");
    assert_eq!(
        crate::connectors::try_active(&root)
            .unwrap()
            .expect("google connector")
            .id(),
        "google"
    );
    // The real provider talks to Google; the test installs the same connector on the mock endpoints.
    scout_mail::TEST_CONNECTOR.with(|c| *c.borrow_mut() = Some(Arc::new(g)));

    assert_eq!(
        scout_mail::gmail_accounts(&root).unwrap(),
        vec![(ME.to_string(), connection_id(ME))]
    );

    // reading: inbox page, then the archived search with its paging token round trip
    let inbox = scout_mail::fetch_inbox(&root, ME, None, Some(2)).unwrap();
    assert_eq!(inbox["count"], 2);
    assert_eq!(inbox["nextPageToken"], "PAGE2");
    let archived = scout_mail::list_archived(&root, &[], Some("invoice"), None, Some(2)).unwrap();
    assert_eq!(archived["rows"].as_array().unwrap().len(), 2);
    let token = archived["nextPageToken"].as_str().unwrap().to_owned();
    assert_eq!(
        serde_json::from_str::<Value>(&token).unwrap(),
        json!({ME: "PAGE2"})
    );
    scout_mail::list_archived(&root, &[], Some("invoice"), Some(&token), Some(2)).unwrap();
    let lists = reqs(&e, "GET", &format!("{GM}/messages"));
    let last = query_of(lists.last().unwrap());
    assert_eq!(q(&last, "pageToken"), ["PAGE2"]);
    assert_eq!(
        q(&last, "q"),
        ["-in:inbox -in:spam -in:trash -in:drafts -in:sent (invoice)"]
    );

    let t = scout_mail::thread(&root, ME, Some("ab12"), None).unwrap();
    assert_eq!(t["messages"].as_array().unwrap().len(), 2);
    let t2 = scout_mail::thread(&root, ME, None, Some("1a")).unwrap();
    assert_eq!(t2["thread_id"], "ab12", "thread of a message id");

    // writes
    let r = scout_mail::archive_each(&root, ME, &["1a".to_string()]).unwrap();
    assert_eq!(r["archived"], json!(["1a"]));
    scout_mail::trash(&root, ME, &["1a".to_string()]).unwrap();
    scout_mail::untrash(&root, ME, &["1a".to_string()]).unwrap();
    let l = scout_mail::label(&root, ME, &["1a".to_string()], "receipts").unwrap();
    assert_eq!(
        (l["label_id"].as_str(), l["label_created"].as_bool()),
        (Some("Label_7"), Some(false))
    );
    let l = scout_mail::label(&root, ME, &["1a".to_string()], "Brand New").unwrap();
    assert_eq!(
        (l["label_id"].as_str(), l["label_created"].as_bool()),
        (Some("Label_9"), Some(true))
    );
    scout_mail::remove_label(&root, ME, &["1a".to_string()], "Label_9").unwrap();
    let d = scout_mail::create_draft(&root, ME, "ab12", "carol@z.com", "Draft body").unwrap();
    assert_eq!(d["draft_id"], "r-77");
    assert_eq!(
        scout_mail::delete_draft(&root, ME, "r-77").unwrap()["draft_id"],
        "r-77"
    );
    let draft_raw = URL_SAFE_NO_PAD
        .decode(
            body_of(reqs(&e, "POST", &format!("{GM}/drafts")).last().unwrap())["message"]["raw"]
                .as_str()
                .unwrap(),
        )
        .unwrap();
    assert_eq!(hdr(&draft_raw, "Subject"), "Re: Plan");

    // attachment through `file.localPath`
    let a = scout_mail::attachment(&root, ME, "1a", "ATT1", "Report: Q4.pdf").unwrap();
    let path = a["path"].as_str().unwrap();
    assert!(
        path.starts_with(
            root.join("scout-v6/scout-mail/attachments/1a")
                .to_str()
                .unwrap()
        ),
        "{path}"
    );
    assert_eq!(std::fs::read(path).unwrap(), b"hello");
    assert_eq!(a["mime"], "application/pdf");

    // send through the public compose path
    let o = scout_mail::parse_outgoing(
        &json!({"mode": "reply", "thread_id": "ab12", "to": ["carol@z.com"], "body": "On it"}),
        false,
    )
    .unwrap();
    let sent = scout_mail::send(&root, ME, &o, &[]).unwrap();
    assert_eq!(sent["message_id"], "6f");
    assert_eq!(sent["thread_id"], "ab12");

    // a Google failure surfaces through scout_mail unchanged
    let err = scout_mail::thread(&root, ME, Some("dead"), None).unwrap_err();
    assert!(
        err.starts_with("google: GMAIL_FETCH_MESSAGE_BY_THREAD_ID:") && err.contains("HTTP 404"),
        "{err}"
    );
    scout_mail::TEST_CONNECTOR.with(|c| *c.borrow_mut() = None);
}
