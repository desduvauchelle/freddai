//! Read-only "history signals" for Scout's suggested buckets: what the user actually did in Gmail over
//! the last 7 days (labelled, archived, replied, starred, deleted), normalised per message.
//!
//! Only `labels.list`, `messages.list` and `messages.get?format=metadata` are called (the existing
//! `gmail.modify` scope covers them; nothing is modified). Failures are loud: each one is a
//! `google.history_failed` event on stderr plus an `error` on that source's result, never an empty list.

use super::gmail::util::{enc, fetch_all, require_service};
use super::{log_event, GoogleClient, GoogleError};
use serde_json::{json, Value};
use std::collections::{HashMap, HashSet};

/// Hard cap on the look-back window (days).
pub const MAX_WINDOW_DAYS: i64 = 7;
/// Most messages read per source in one run; past it the result says `truncated: true`.
pub const MAX_MESSAGES: usize = 1500;
const PAGE_SIZE: usize = 500;
const MAX_RETRIES: u32 = 3;

/// Gmail system labels that are never reported as a user label.
fn is_user_label(id: &str, names: &HashMap<String, String>) -> bool {
    names.contains_key(id)
}

/// Header value by name (case-insensitive).
fn header(msg: &Value, name: &str) -> Option<String> {
    msg["payload"]["headers"]
        .as_array()?
        .iter()
        .find(|h| {
            h["name"]
                .as_str()
                .is_some_and(|n| n.eq_ignore_ascii_case(name))
        })
        .and_then(|h| h["value"].as_str())
        .map(str::to_owned)
}

/// `"Bob <Bob@X.com>"` → (`Some("Bob")`, `"bob@x.com"`); a bare address has no name.
pub fn parse_from(raw: &str) -> (Option<String>, String) {
    let raw = raw.trim();
    if let (Some(a), Some(b)) = (raw.rfind('<'), raw.rfind('>')) {
        if a < b {
            let name = raw[..a].trim().trim_matches('"').trim().to_owned();
            return (
                (!name.is_empty()).then_some(name),
                raw[a + 1..b].trim().to_lowercase(),
            );
        }
    }
    (
        None,
        raw.trim_matches(|c| c == '<' || c == '>').to_lowercase(),
    )
}

/// `"Newsletter <news.example.com>"` → `news.example.com`.
pub fn parse_list_id(raw: &str) -> Option<String> {
    let s = match (raw.rfind('<'), raw.rfind('>')) {
        (Some(a), Some(b)) if a < b => &raw[a + 1..b],
        _ => raw,
    };
    let s = s.trim().to_lowercase();
    (!s.is_empty()).then_some(s)
}

fn internal_ms(msg: &Value) -> Option<i64> {
    msg["internalDate"]
        .as_str()
        .and_then(|s| s.parse().ok())
        .or_else(|| msg["internalDate"].as_i64())
}

fn has_label(msg: &Value, id: &str) -> bool {
    msg["labelIds"]
        .as_array()
        .is_some_and(|a| a.iter().any(|l| l == id))
}

/// Gmail message JSON (metadata format) → a received-message signal, or `None` for messages that are
/// not "received mail" (the user's own sent mail, drafts, chats).
///
/// `sent_after` is the internalDate (ms) of the user's latest SENT message in the same thread:
/// the message counts as replied when that is later than the message itself.
pub fn derive_signal(
    msg: &Value,
    source_id: &str,
    names: &HashMap<String, String>,
    sent_after: Option<i64>,
) -> Option<Value> {
    if has_label(msg, "SENT") || has_label(msg, "DRAFT") || has_label(msg, "CHAT") {
        return None;
    }
    let id = msg["id"].as_str()?;
    let received = internal_ms(msg)?;
    let (from_name, from) = parse_from(&header(msg, "From").unwrap_or_default());
    let from_domain = from.split('@').nth(1).unwrap_or("").to_owned();
    let labels: Vec<&str> = msg["labelIds"]
        .as_array()
        .map(|a| a.iter().filter_map(Value::as_str).collect())
        .unwrap_or_default();
    let in_trash = labels.contains(&"TRASH");
    let in_spam = labels.contains(&"SPAM");

    let mut actions: Vec<Value> = Vec::new();
    if sent_after.is_some_and(|s| s > received) {
        actions.push(json!("replied"));
    }
    let mut label_names: Vec<&String> = labels
        .iter()
        .filter(|l| is_user_label(l, names))
        .filter_map(|l| names.get(*l))
        .collect();
    label_names.sort();
    for n in label_names {
        actions.push(json!({"label": n}));
    }
    if in_trash {
        actions.push(json!("deleted"));
    } else if !in_spam && !labels.contains(&"INBOX") {
        actions.push(json!("archived"));
    }
    if labels.contains(&"STARRED") {
        actions.push(json!("starred"));
    }
    if actions.is_empty() && !labels.contains(&"UNREAD") && labels.contains(&"INBOX") {
        actions.push(json!("read_only"));
    }
    let mut sig = json!({
        "messageId": id,
        "threadId": msg["threadId"],
        "sourceId": source_id,
        "from": from,
        "fromDomain": from_domain,
        "subject": header(msg, "Subject").unwrap_or_default(),
        "receivedAt": received,
        "actions": actions,
    });
    if let Some(n) = from_name {
        sig["fromName"] = json!(n);
    }
    if let Some(l) = header(msg, "List-Id").and_then(|v| parse_list_id(&v)) {
        sig["listId"] = json!(l);
    }
    Some(sig)
}

/// Label id → name for user labels only.
fn user_label_names(client: &GoogleClient) -> Result<HashMap<String, String>, GoogleError> {
    let v = get_retry(client, "labels", &[])?;
    Ok(v["labels"]
        .as_array()
        .map(|a| {
            a.iter()
                .filter(|l| l["type"].as_str() == Some("user"))
                .filter_map(|l| {
                    Some((l["id"].as_str()?.to_owned(), l["name"].as_str()?.to_owned()))
                })
                .collect()
        })
        .unwrap_or_default())
}

/// GET with bounded retries on rate limiting (429, 503, 403 rateLimitExceeded), honouring Retry-After.
fn get_retry(client: &GoogleClient, path: &str, q: &[(&str, &str)]) -> Result<Value, GoogleError> {
    let url = format!("{}/users/me/{path}", client.endpoints().gmail_api);
    let mut attempt = 0;
    loop {
        match client.get_json_checked(&url, q) {
            Ok(v) => return Ok(v),
            Err(e) => {
                let limited = matches!(e.status, Some(429) | Some(503))
                    || (e.status == Some(403) && {
                        let m = e.message.to_lowercase();
                        m.contains("ratelimit") || m.contains("rate limit")
                    });
                if !limited || attempt >= MAX_RETRIES {
                    return Err(e);
                }
                attempt += 1;
                let wait = e.retry_after_secs.unwrap_or(1u64 << attempt).min(30);
                log_event(
                    "google.history_rate_limited",
                    json!({"account":client.email(),"attempt":attempt,"wait_secs":wait}),
                );
                std::thread::sleep(std::time::Duration::from_secs(wait));
            }
        }
    }
}

/// Signals for one connected Gmail account over the last `window_days` (clamped to 1..=7) before `now_ms`.
pub fn fetch_account(
    client: &GoogleClient,
    source_id: &str,
    now_ms: i64,
    window_days: i64,
) -> Result<Value, GoogleError> {
    let days = window_days.clamp(1, MAX_WINDOW_DAYS);
    let cutoff_ms = now_ms - days * 86_400_000;
    let after = (cutoff_ms / 1000).to_string();
    let q = format!("after:{after} -in:chats");
    let names = user_label_names(client)?;

    // Page through ids (spam and trash included: deleted mail is a signal).
    let mut ids: Vec<String> = Vec::new();
    let mut truncated = false;
    let mut token: Option<String> = None;
    loop {
        let size = PAGE_SIZE.to_string();
        let mut params: Vec<(&str, &str)> = vec![
            ("q", &q),
            ("maxResults", &size),
            ("includeSpamTrash", "true"),
        ];
        if let Some(t) = token.as_deref() {
            params.push(("pageToken", t));
        }
        let page = get_retry(client, "messages", &params)?;
        ids.extend(
            page["messages"]
                .as_array()
                .into_iter()
                .flatten()
                .filter_map(|m| m["id"].as_str().map(str::to_owned)),
        );
        token = page["nextPageToken"].as_str().map(str::to_owned);
        if ids.len() >= MAX_MESSAGES {
            truncated = token.is_some() || ids.len() > MAX_MESSAGES;
            ids.truncate(MAX_MESSAGES);
            break;
        }
        if token.is_none() {
            break;
        }
    }

    let msgs = fetch_all(&ids, |id| {
        get_retry(
            client,
            &format!("messages/{}", enc(id)),
            &[
                ("format", "metadata"),
                ("metadataHeaders", "From"),
                ("metadataHeaders", "Subject"),
                ("metadataHeaders", "List-Id"),
                ("metadataHeaders", "Date"),
            ],
        )
        .map_err(String::from)
    })?;

    // Latest message the user sent per thread, from the same window (a reply is always later than its parent).
    let mut sent: HashMap<String, i64> = HashMap::new();
    for m in msgs.iter().filter(|m| has_label(m, "SENT")) {
        if let (Some(t), Some(ms)) = (m["threadId"].as_str(), internal_ms(m)) {
            let e = sent.entry(t.to_owned()).or_insert(ms);
            *e = (*e).max(ms);
        }
    }
    let mut seen = HashSet::new();
    let signals: Vec<Value> = msgs
        .iter()
        .filter(|m| internal_ms(m).is_some_and(|ms| ms >= cutoff_ms && ms <= now_ms))
        .filter(|m| m["id"].as_str().is_some_and(|i| seen.insert(i.to_owned())))
        .filter_map(|m| {
            derive_signal(
                m,
                source_id,
                &names,
                m["threadId"].as_str().and_then(|t| sent.get(t)).copied(),
            )
        })
        .collect();
    Ok(json!({"signals": signals, "scanned": msgs.len(), "truncated": truncated}))
}

fn now_ms() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

/// Host operation `google_history_signals`.
/// Params: `{ sources: [{ sourceId, account }], windowDays?, now? }`.
/// Result: `{ windowDays, signals: [...], sources: [{ sourceId, account, ok, count, scanned, truncated, error?, status? }], errors: [...] }`.
/// A source that fails is reported in `sources`/`errors` (and logged); the others still return.
pub fn host_call(ctx: &super::Context, p: &Value) -> Result<Value, String> {
    let sources = p["sources"]
        .as_array()
        .ok_or("Missing sources (list of {sourceId, account})")?;
    let now = p["now"].as_i64().unwrap_or_else(now_ms);
    let days = p["windowDays"]
        .as_i64()
        .unwrap_or(MAX_WINDOW_DAYS)
        .clamp(1, MAX_WINDOW_DAYS);
    let mut signals: Vec<Value> = Vec::new();
    let mut report: Vec<Value> = Vec::new();
    let mut errors: Vec<Value> = Vec::new();
    for s in sources {
        let (Some(sid), Some(account)) = (s["sourceId"].as_str(), s["account"].as_str()) else {
            return Err("Each source needs sourceId and account".into());
        };
        let outcome = require_service(&ctx.root, account, super::Service::Gmail)
            .map_err(|m| GoogleError {
                message: m,
                status: None,
                retry_after_secs: None,
            })
            .and_then(|_| {
                fetch_account(
                    &GoogleClient::with_context(ctx.clone(), account),
                    sid,
                    now,
                    days,
                )
            });
        match outcome {
            Ok(r) => {
                let list = r["signals"].as_array().cloned().unwrap_or_default();
                log_event(
                    "scout.suggest.history",
                    json!({"source":sid,"account":account,"status":"ok","signals":list.len(),"scanned":r["scanned"],"truncated":r["truncated"]}),
                );
                report.push(json!({"sourceId":sid,"account":account,"ok":true,"count":list.len(),"scanned":r["scanned"],"truncated":r["truncated"]}));
                signals.extend(list);
            }
            Err(e) => {
                log_event(
                    "google.history_failed",
                    json!({"source":sid,"account":account,"status":e.status,"reason":e.message}),
                );
                let err =
                    json!({"sourceId":sid,"account":account,"status":e.status,"reason":e.message});
                report.push(json!({"sourceId":sid,"account":account,"ok":false,"count":0,"error":e.message,"status":e.status}));
                errors.push(err);
            }
        }
    }
    Ok(json!({"windowDays":days,"signals":signals,"sources":report,"errors":errors}))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::google::test_support::{Response, TestEnv};

    fn names() -> HashMap<String, String> {
        HashMap::from([
            ("Label_1".to_owned(), "Receipts".to_owned()),
            ("Label_2".to_owned(), "Clients/Acme".to_owned()),
        ])
    }
    fn msg(id: &str, thread: &str, labels: &[&str], at: i64, extra_headers: Value) -> Value {
        let mut headers = vec![
            json!({"name":"From","value":"Stripe <Receipts@Stripe.com>"}),
            json!({"name":"Subject","value":"Your receipt from Acme"}),
        ];
        if let Some(a) = extra_headers.as_array() {
            headers.extend(a.iter().cloned());
        }
        json!({"id":id,"threadId":thread,"labelIds":labels,"internalDate":at.to_string(),"payload":{"headers":headers}})
    }
    fn actions(v: &Value) -> Vec<Value> {
        v["actions"].as_array().unwrap().clone()
    }

    #[test]
    fn parses_from_and_list_id() {
        assert_eq!(
            parse_from("Bob <Bob@X.com>"),
            (Some("Bob".into()), "bob@x.com".into())
        );
        assert_eq!(parse_from("\"Doe, J\" <j@x.com>").1, "j@x.com");
        assert_eq!(parse_from("a@x.com"), (None, "a@x.com".into()));
        assert_eq!(
            parse_list_id("Weekly <weekly.news.example.com>").as_deref(),
            Some("weekly.news.example.com")
        );
        assert_eq!(parse_list_id("   "), None);
    }

    #[test]
    fn labelled_and_archived() {
        let m = msg(
            "m1",
            "t1",
            &["Label_1", "CATEGORY_UPDATES", "UNREAD"],
            1000,
            json!([{"name":"List-Id","value":"Stripe <stripe.list.stripe.com>"}]),
        );
        let s = derive_signal(&m, "src", &names(), None).unwrap();
        // Not in INBOX, not trash/spam: archived. System labels never appear. Unknown label ids are skipped.
        assert_eq!(
            actions(&s),
            vec![json!({"label":"Receipts"}), json!("archived")]
        );
        assert_eq!(s["from"], "receipts@stripe.com");
        assert_eq!(s["fromDomain"], "stripe.com");
        assert_eq!(s["fromName"], "Stripe");
        assert_eq!(s["listId"], "stripe.list.stripe.com");
        assert_eq!(s["receivedAt"], 1000);
        assert_eq!(s["sourceId"], "src");
    }

    #[test]
    fn inbox_states() {
        let n = names();
        let unread = derive_signal(
            &msg("a", "t", &["INBOX", "UNREAD"], 1, json!([])),
            "s",
            &n,
            None,
        )
        .unwrap();
        assert!(actions(&unread).is_empty());
        let read = derive_signal(&msg("a", "t", &["INBOX"], 1, json!([])), "s", &n, None).unwrap();
        assert_eq!(actions(&read), vec![json!("read_only")]);
        let starred = derive_signal(
            &msg("a", "t", &["INBOX", "STARRED"], 1, json!([])),
            "s",
            &n,
            None,
        )
        .unwrap();
        assert_eq!(actions(&starred), vec![json!("starred")]);
        let trash = derive_signal(&msg("a", "t", &["TRASH"], 1, json!([])), "s", &n, None).unwrap();
        assert_eq!(actions(&trash), vec![json!("deleted")]);
        let spam = derive_signal(&msg("a", "t", &["SPAM"], 1, json!([])), "s", &n, None).unwrap();
        assert!(
            actions(&spam).is_empty(),
            "spam is neither archived nor deleted"
        );
    }

    #[test]
    fn replied_needs_a_later_sent_message() {
        let n = names();
        let m = msg("a", "t", &["INBOX"], 1000, json!([]));
        assert_eq!(
            actions(&derive_signal(&m, "s", &n, Some(2000)).unwrap()),
            vec![json!("replied")]
        );
        assert_eq!(
            actions(&derive_signal(&m, "s", &n, Some(500)).unwrap()),
            vec![json!("read_only")]
        );
        assert!(
            derive_signal(&msg("o", "t", &["SENT"], 1, json!([])), "s", &n, None).is_none(),
            "own mail is not a signal"
        );
        assert!(derive_signal(&msg("d", "t", &["DRAFT"], 1, json!([])), "s", &n, None).is_none());
    }

    fn history_env(list_status: u16) -> (TestEnv, GoogleClient) {
        let now = 10 * 86_400_000i64;
        let env = TestEnv::new(move |req| {
            let path = req.path().to_owned();
            if path.ends_with("/labels") {
                return Response::json(
                    200,
                    json!({"labels":[{"id":"Label_1","name":"Receipts","type":"user"},{"id":"INBOX","name":"INBOX","type":"system"}]}),
                );
            }
            if path.ends_with("/messages") {
                if list_status != 200 {
                    return Response::json(list_status, json!({"error":{"message":"quota"}}));
                }
                assert!(
                    req.target.contains("includeSpamTrash=true") && req.target.contains("after%3A"),
                    "{}",
                    req.target
                );
                return Response::json(
                    200,
                    json!({"messages":[{"id":"m1"},{"id":"m2"},{"id":"s1"},{"id":"old"}]}),
                );
            }
            let id = path.rsplit('/').next().unwrap();
            let m = match id {
                "m1" => msg("m1", "t1", &["Label_1"], now - 1000, json!([])),
                "m2" => msg("m2", "t2", &["INBOX"], now - 3000, json!([])),
                "s1" => msg("s1", "t2", &["SENT"], now - 2000, json!([])),
                _ => msg("old", "t9", &["INBOX"], now - 9 * 86_400_000, json!([])),
            };
            Response::json(200, m)
        });
        env.connect("a@x.com", Some("tok"), 3600);
        let c = GoogleClient::with_context(env.ctx.clone(), "a@x.com");
        (env, c)
    }

    #[test]
    fn fetches_window_and_derives_replied_from_sent_in_thread() {
        let (_env, c) = history_env(200);
        let r = fetch_account(&c, "src", 10 * 86_400_000, 7).unwrap();
        let sigs = r["signals"].as_array().unwrap();
        assert_eq!(
            sigs.len(),
            2,
            "sent mail and mail older than 7 days are dropped: {sigs:?}"
        );
        let by = |id: &str| sigs.iter().find(|s| s["messageId"] == id).unwrap();
        assert_eq!(
            actions(by("m1")),
            vec![json!({"label":"Receipts"}), json!("archived")]
        );
        assert_eq!(actions(by("m2")), vec![json!("replied")]);
        assert_eq!(r["scanned"], 4);
        assert_eq!(r["truncated"], false);
    }

    #[test]
    fn failure_is_loud_not_empty() {
        let (env, _c) = history_env(403);
        let out = host_call(
            &env.ctx,
            &json!({"sources":[{"sourceId":"src","account":"a@x.com"}],"now":10 * 86_400_000i64}),
        )
        .unwrap();
        assert_eq!(out["sources"][0]["ok"], false);
        assert_eq!(out["errors"][0]["status"], 403);
        assert!(out["errors"][0]["reason"].as_str().unwrap().contains("403"));
        assert_eq!(out["signals"].as_array().unwrap().len(), 0);
        let none = host_call(
            &env.ctx,
            &json!({"sources":[{"sourceId":"src","account":"nobody@x.com"}]}),
        )
        .unwrap();
        assert!(none["errors"][0]["reason"]
            .as_str()
            .unwrap()
            .contains("not connected"));
    }
}
