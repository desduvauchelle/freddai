//! Scout Feed: the `feed` bucket step. A matched email is summarised by an LLM and appended as a post to
//! `<root>/scout-v6/scout-feed.json` (`{version: 1, entries: [FeedEntry]}`, newest 1000 kept, one entry per (itemId, bucketId)).
//! Writing goes through `scout_auto::guard::write_feed`; reading is the `scout_feed_list` host command.
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::{path::Path, sync::Mutex};

type R<T> = Result<T, String>;
pub const FILE: &str = "scout-v6/scout-feed.json";
pub const CAP: usize = 1000;
pub const DEFAULT_LIMIT: usize = 50;
const MAX_BODY_CHARS: usize = 12_000;
const SNIPPET_CHARS: usize = 280;
static LOCK: Mutex<()> = Mutex::new(());
fn lock() -> std::sync::MutexGuard<'static, ()> {
    LOCK.lock().unwrap_or_else(|e| e.into_inner())
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct FeedEntry {
    pub id: String,
    pub item_id: String,
    pub account: String,
    pub thread_id: String,
    pub message_id: String,
    pub bucket_id: String,
    pub bucket_name: String,
    pub from_name: String,
    pub from_email: String,
    pub subject: String,
    pub summary: String,
    pub highlights: Vec<String>,
    pub received_at: String,
    pub created_at: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
    /// The chat model that wrote the summary (set by the Feed step).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub model: Option<String>,
}

pub const SYSTEM_PROMPT: &str = "You summarise one email for a fast-scrolling personal feed. Say what matters to the reader: concrete, no fluff, no greetings, no sign-offs. \
If the user gives an instruction, prioritise it. Reply with JSON only: {\"summary\": \"1-3 plain-text sentences\", \"highlights\": [\"0-4 short bullet facts such as dates, amounts, asks\"]}.";

fn iso(ms: i64) -> String {
    chrono::DateTime::from_timestamp_millis(ms)
        .unwrap_or_default()
        .to_rfc3339_opts(chrono::SecondsFormat::Millis, true)
}
fn truncate(s: &str, n: usize) -> String {
    let t: String = s.chars().take(n).collect();
    if s.chars().count() > n {
        format!("{}...", t.trim_end())
    } else {
        t
    }
}

/// The user prompt: the step's instruction (if any), from/subject/date, and the body (cut to ~12k chars).
pub fn user_prompt(
    instruction: Option<&str>,
    from: &str,
    subject: &str,
    date: &str,
    body: &str,
) -> String {
    let mut s = String::new();
    if let Some(i) = instruction.map(str::trim).filter(|i| !i.is_empty()) {
        s.push_str(&format!("Instruction from the reader: {i}\n\n"));
    }
    s.push_str(&format!(
        "From: {from}\nSubject: {subject}\nDate: {date}\n\n{}",
        truncate(body, MAX_BODY_CHARS)
    ));
    s
}

/// Parses the model reply: `{"summary", "highlights"}`, tolerating code fences and prose around the object.
pub fn parse_reply(text: &str) -> R<(String, Vec<String>)> {
    let (a, b) = (text.find('{'), text.rfind('}'));
    let (Some(a), Some(b)) = (a, b) else {
        return Err(format!(
            "the model reply has no JSON object: {}",
            truncate(text, 200)
        ));
    };
    if b < a {
        return Err(format!(
            "the model reply has no JSON object: {}",
            truncate(text, 200)
        ));
    }
    let v: Value = serde_json::from_str(&text[a..=b]).map_err(|e| {
        format!(
            "the model reply is not valid JSON ({e}): {}",
            truncate(text, 200)
        )
    })?;
    let summary = v["summary"]
        .as_str()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| format!("the model reply has no summary: {}", truncate(text, 200)))?;
    let highlights = v["highlights"]
        .as_array()
        .map(|a| {
            a.iter()
                .filter_map(Value::as_str)
                .map(str::trim)
                .filter(|h| !h.is_empty())
                .take(4)
                .map(|h| truncate(h, 200))
                .collect()
        })
        .unwrap_or_default();
    Ok((truncate(summary, 600), highlights))
}

/// Builds the post for `item`. Returns the entry and, when summarising failed, the specific reason (the entry is
/// still returned, with `error` set and `summary` = the first ~280 characters of the email). Nothing is written here.
pub(crate) fn build_entry(
    item: &Value,
    account: &str,
    bucket: (&str, &str),
    instruction: Option<&str>,
    fetch: impl FnOnce() -> R<String>,
    complete: impl FnOnce(&str, &str) -> R<String>,
) -> (FeedEntry, Option<String>) {
    let s = |v: &Value| v.as_str().unwrap_or("").trim().to_owned();
    let (from_name, from_email) = (s(&item["from"]["name"]), s(&item["from"]["email"]));
    let subject = s(&item["title"]);
    let received_ms = item["receivedAt"]
        .as_i64()
        .filter(|m| *m > 0)
        .unwrap_or_else(|| chrono::Utc::now().timestamp_millis());
    let mut entry = FeedEntry {
        id: uuid::Uuid::new_v4().to_string(),
        item_id: s(&item["id"]),
        account: account.to_owned(),
        thread_id: s(&item["externalThreadId"]),
        message_id: s(&item["externalId"]),
        bucket_id: bucket.0.to_owned(),
        bucket_name: bucket.1.to_owned(),
        from_name,
        from_email,
        subject,
        received_at: iso(received_ms),
        created_at: iso(chrono::Utc::now().timestamp_millis()),
        ..Default::default()
    };
    let preview = s(&item["preview"]);
    let fail = |mut e: FeedEntry, fallback: &str, reason: String| {
        e.summary = truncate(fallback, SNIPPET_CHARS);
        e.error = Some(reason.clone());
        (e, Some(reason))
    };
    let body = match fetch() {
        Ok(b) => b,
        Err(e) => {
            return fail(
                entry,
                &preview,
                format!("could not read the email body: {e}"),
            )
        }
    };
    let from = if entry.from_name.is_empty() || entry.from_name == entry.from_email {
        entry.from_email.clone()
    } else {
        format!("{} <{}>", entry.from_name, entry.from_email)
    };
    let user = user_prompt(
        instruction,
        &from,
        &entry.subject,
        &entry.received_at,
        &body,
    );
    match complete(SYSTEM_PROMPT, &user).and_then(|t| parse_reply(&t)) {
        Ok((summary, highlights)) => {
            entry.summary = summary;
            entry.highlights = highlights;
            (entry, None)
        }
        Err(e) => fail(entry, &body, format!("summary failed: {e}")),
    }
}

fn read_file(root: &Path) -> R<Vec<FeedEntry>> {
    let p = root.join(FILE);
    let t = match std::fs::read_to_string(&p) {
        Ok(t) => t,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(vec![]),
        Err(e) => return Err(format!("{}: cannot read: {e}", p.display())),
    };
    let v: Value = serde_json::from_str(&t)
        .map_err(|e| format!("{}: not valid JSON ({e}); left untouched", p.display()))?;
    if v["version"] != json!(1) {
        return Err(format!(
            "{}: unsupported version {}; left untouched",
            p.display(),
            v["version"]
        ));
    }
    serde_json::from_value(v["entries"].clone()).map_err(|e| {
        format!(
            "{}: unexpected entries shape ({e}); left untouched",
            p.display()
        )
    })
}

/// Appends a post. One entry per (itemId, bucketId): a repeat is dropped, except that a successful post replaces an
/// earlier failed one (a retry heals it). Keeps the newest [`CAP`]. Only `scout_auto::guard::write_feed` calls this.
pub(crate) fn append(root: &Path, entry: FeedEntry) -> R<()> {
    let _g = lock();
    let mut rows = read_file(root)?;
    match rows
        .iter()
        .position(|e| e.item_id == entry.item_id && e.bucket_id == entry.bucket_id)
    {
        Some(i) if rows[i].error.is_some() && entry.error.is_none() => rows[i] = entry,
        Some(_) => return Ok(()),
        None => rows.push(entry),
    }
    rows.sort_by(|a, b| a.created_at.cmp(&b.created_at));
    if rows.len() > CAP {
        rows.drain(..rows.len() - CAP);
    }
    let bytes = serde_json::to_vec_pretty(&json!({"version": 1, "entries": rows}))
        .map_err(|e| e.to_string())?;
    crate::scout_auto::write_private_atomic(&root.join(FILE), &bytes)
}

/// `scout_feed_list {limit?, before?, account?}` -> `{entries, nextBefore?}`, newest first. `before` is a `createdAt` cursor
/// (entries strictly older); `nextBefore` is present when more remain. `account` (optional) keeps only the posts of that mail address
/// (case-insensitive), applied BEFORE paging so `limit` and `nextBefore` count the filtered list: a filtered view can page until it runs out.
pub fn list(root: &Path, p: &Value) -> R<Value> {
    let limit = match &p["limit"] {
        Value::Null => DEFAULT_LIMIT,
        v => v
            .as_u64()
            .filter(|n| *n > 0)
            .ok_or("limit: must be a positive integer")? as usize,
    }
    .min(CAP);
    let before = match &p["before"] {
        Value::Null => None,
        v => Some(
            v.as_str()
                .ok_or("before: must be a createdAt string")?
                .to_owned(),
        ),
    };
    let account = match &p["account"] {
        Value::Null => None,
        v => Some(
            v.as_str()
                .map(str::trim)
                .filter(|a| !a.is_empty())
                .ok_or("account: must be a non-empty mail address")?
                .to_lowercase(),
        ),
    };
    let mut rows = read_file(root)?;
    rows.sort_by(|a, b| b.created_at.cmp(&a.created_at));
    let mut rest: Vec<FeedEntry> = rows
        .into_iter()
        .filter(|e| before.as_ref().is_none_or(|b| e.created_at < *b))
        .filter(|e| {
            account
                .as_ref()
                .is_none_or(|a| e.account.trim().to_lowercase() == *a)
        })
        .collect();
    let more = rest.len() > limit;
    rest.truncate(limit);
    let mut out = json!({"entries": rest});
    if more {
        if let Some(last) = rest.last() {
            out["nextBefore"] = json!(last.created_at);
        }
    }
    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::PathBuf;

    fn tmp() -> PathBuf {
        let d = std::env::temp_dir().join(format!("scout-feed-{}", uuid::Uuid::new_v4().simple()));
        std::fs::create_dir_all(&d).unwrap();
        d
    }
    fn entry(item: &str, bucket: &str, n: i64) -> FeedEntry {
        FeedEntry {
            id: format!("{item}-{bucket}"),
            item_id: item.into(),
            bucket_id: bucket.into(),
            summary: "s".into(),
            created_at: iso(1_700_000_000_000 + n),
            ..Default::default()
        }
    }
    fn item() -> Value {
        json!({"id": "gmail:me@x.com:aa", "externalId": "aa", "externalThreadId": "t1", "title": "Invoice due", "preview": "snippet text", "receivedAt": 1_700_000_000_000i64, "from": {"name": "Acme", "email": "a@acme.example"}})
    }

    #[test]
    fn dedupes_by_item_and_bucket_and_heals_a_failed_post() {
        let root = tmp();
        append(&root, entry("i1", "b1", 1)).unwrap();
        append(&root, entry("i1", "b1", 2)).unwrap();
        append(&root, entry("i1", "b2", 3)).unwrap();
        assert_eq!(
            list(&root, &json!({})).unwrap()["entries"]
                .as_array()
                .unwrap()
                .len(),
            2
        );
        let mut bad = entry("i2", "b1", 4);
        bad.error = Some("boom".into());
        append(&root, bad).unwrap();
        append(&root, entry("i2", "b1", 5)).unwrap();
        let l = list(&root, &json!({})).unwrap();
        let e = l["entries"]
            .as_array()
            .unwrap()
            .iter()
            .find(|e| e["itemId"] == "i2")
            .unwrap()
            .clone();
        assert!(e.get("error").is_none(), "{e}");
        assert_eq!(l["entries"].as_array().unwrap().len(), 3);
    }

    #[test]
    fn keeps_the_newest_1000() {
        let root = tmp();
        for n in 0..(CAP as i64 + 5) {
            append(&root, entry(&format!("i{n}"), "b", n)).unwrap();
        }
        let l = list(&root, &json!({"limit": 5000})).unwrap();
        let es = l["entries"].as_array().unwrap();
        assert_eq!(es.len(), CAP);
        assert_eq!(es[0]["itemId"], format!("i{}", CAP + 4));
        assert!(es
            .iter()
            .all(|e| e["itemId"] != "i0" && e["itemId"] != "i4"));
        assert!(es.iter().any(|e| e["itemId"] == "i5"));
    }

    #[test]
    fn list_pages_newest_first_with_a_created_at_cursor() {
        let root = tmp();
        for n in 1..=5 {
            append(&root, entry(&format!("i{n}"), "b", n)).unwrap();
        }
        let p1 = list(&root, &json!({"limit": 2})).unwrap();
        let ids: Vec<&str> = p1["entries"]
            .as_array()
            .unwrap()
            .iter()
            .map(|e| e["itemId"].as_str().unwrap())
            .collect();
        assert_eq!(ids, ["i5", "i4"]);
        let cur = p1["nextBefore"].as_str().unwrap().to_owned();
        let p2 = list(&root, &json!({"limit": 2, "before": cur})).unwrap();
        let ids: Vec<&str> = p2["entries"]
            .as_array()
            .unwrap()
            .iter()
            .map(|e| e["itemId"].as_str().unwrap())
            .collect();
        assert_eq!(ids, ["i3", "i2"]);
        let p3 = list(&root, &json!({"limit": 2, "before": p2["nextBefore"]})).unwrap();
        assert_eq!(p3["entries"].as_array().unwrap().len(), 1);
        assert!(p3.get("nextBefore").is_none());
        assert!(list(&tmp(), &json!({})).unwrap()["entries"]
            .as_array()
            .unwrap()
            .is_empty());
        assert!(list(&root, &json!({"limit": 0})).is_err());
    }

    #[test]
    fn list_filters_by_account_before_paging() {
        let root = tmp();
        for n in 1..=6 {
            let mut e = entry(&format!("i{n}"), "b", n);
            e.account = if n % 3 == 0 {
                "Work@X.com".into()
            } else {
                "me@x.com".into()
            };
            append(&root, e).unwrap();
        }
        // Only i3 and i6 belong to work@x.com (case-insensitive); limit 1 pages the FILTERED list.
        let p1 = list(&root, &json!({"account": "work@x.com", "limit": 1})).unwrap();
        assert_eq!(p1["entries"].as_array().unwrap()[0]["itemId"], "i6");
        let p2 = list(
            &root,
            &json!({"account": " WORK@x.com ", "limit": 1, "before": p1["nextBefore"]}),
        )
        .unwrap();
        assert_eq!(p2["entries"].as_array().unwrap()[0]["itemId"], "i3");
        assert!(p2.get("nextBefore").is_none());
        assert_eq!(
            list(&root, &json!({"account": "nobody@x.com"})).unwrap()["entries"]
                .as_array()
                .unwrap()
                .len(),
            0
        );
        // Absent account = every post (backward compatible); a blank or non-string account is an error, never "all".
        assert_eq!(
            list(&root, &json!({})).unwrap()["entries"]
                .as_array()
                .unwrap()
                .len(),
            6
        );
        assert!(list(&root, &json!({"account": ""}))
            .unwrap_err()
            .contains("account"));
        assert!(list(&root, &json!({"account": 3}))
            .unwrap_err()
            .contains("account"));
    }

    #[test]
    fn parses_replies_robustly() {
        let (s, h) = parse_reply("```json\n{\"summary\": \" Pay by Friday. \", \"highlights\": [\"$40\", \"\", 3, \"a\", \"b\", \"c\", \"d\"]}\n```").unwrap();
        assert_eq!(s, "Pay by Friday.");
        assert_eq!(h, ["$40", "a", "b", "c"]);
        assert!(parse_reply("no json")
            .unwrap_err()
            .contains("no JSON object"));
        assert!(parse_reply("{\"summary\": \"\"}")
            .unwrap_err()
            .contains("no summary"));
        assert!(parse_reply("{oops}")
            .unwrap_err()
            .contains("not valid JSON"));
    }

    #[test]
    fn summarises_with_the_instruction_in_the_prompt() {
        let (e, err) = build_entry(
            &item(),
            "me@x.com",
            ("b1", "Bills"),
            Some("amounts"),
            || Ok("Pay $40 by Friday.".into()),
            |sys, user| {
                assert_eq!(sys, SYSTEM_PROMPT);
                assert!(
                    user.contains("Instruction from the reader: amounts")
                        && user.contains("Acme <a@acme.example>")
                        && user.contains("Pay $40"),
                    "{user}"
                );
                Ok("{\"summary\": \"$40 due Friday.\", \"highlights\": [\"$40\"]}".into())
            },
        );
        assert!(err.is_none() && e.error.is_none());
        assert_eq!(
            (
                e.summary.as_str(),
                e.highlights.len(),
                e.thread_id.as_str(),
                e.message_id.as_str()
            ),
            ("$40 due Friday.", 1, "t1", "aa")
        );
        assert_eq!(e.received_at, "2023-11-14T22:13:20.000Z");
    }

    #[test]
    fn llm_failure_posts_an_error_entry_with_the_body_snippet() {
        let long = "x".repeat(1000);
        let (e, err) = build_entry(
            &item(),
            "me@x.com",
            ("b1", "Bills"),
            None,
            || Ok(long.clone()),
            |_, _| Err(crate::openrouter::MISSING_KEY.into()),
        );
        assert!(
            err.as_deref().unwrap().contains("OpenRouter API key"),
            "{err:?}"
        );
        assert_eq!(e.error, err);
        assert_eq!(e.summary.chars().count(), SNIPPET_CHARS + 3);
        let (e, err) = build_entry(
            &item(),
            "me@x.com",
            ("b1", "Bills"),
            None,
            || Ok("body".into()),
            |_, _| Ok("not json".into()),
        );
        assert!(err.unwrap().contains("summary failed") && e.summary == "body");
        let (e, err) = build_entry(
            &item(),
            "me@x.com",
            ("b1", "Bills"),
            None,
            || Err("gmail down".into()),
            |_, _| unreachable!(),
        );
        assert!(
            err.unwrap()
                .contains("could not read the email body: gmail down")
                && e.summary == "snippet text"
        );
    }
}
