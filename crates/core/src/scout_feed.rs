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
    /// One line that says the key fact (what the card leads with). Empty on older posts: the UI falls back to the subject.
    #[serde(skip_serializing_if = "String::is_empty")]
    pub headline: String,
    /// The one most useful link in the email (PR, run, tracking page, invoice). Shown as a small link button.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub link: Option<FeedLink>,
    /// Structured order / shipping facts, when the email is an order, shipment or delivery notice.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub order: Option<FeedOrder>,
    /// Set once the reader opened the post or marked it read. Absent = unread.
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub read: bool,
    pub received_at: String,
    pub created_at: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
    /// The chat model that wrote the summary (set by the Feed step).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub model: Option<String>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct FeedLink {
    pub label: String,
    pub url: String,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct FeedOrderItem {
    pub name: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub qty: Option<u32>,
    /// Unit price when the email states it (never guessed).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub price: Option<f64>,
}

/// Order / shipping facts. Every field is only set when the email actually states it: a missing or zero total is `None`, never `0`.
#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct FeedOrder {
    /// `ordered`, `shipped`, `out_for_delivery`, `delivered`, `cancelled`, `returned` or `other`.
    pub status: String,
    pub items: Vec<FeedOrderItem>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub total: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub currency: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub order_number: Option<String>,
    /// Expected arrival (ordered/shipped) or delivery date (delivered), `YYYY-MM-DD`.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub arrival: Option<String>,
}

pub const SYSTEM_PROMPT: &str = "You summarise one email for a fast-scrolling personal feed. Say what matters to the reader: concrete, no fluff, no greetings, no sign-offs. \
If the user gives an instruction, prioritise it. Reply with JSON only:\n\
{\"headline\": \"ONE line, max 70 characters, that states the key fact (e.g. 'Build failed on main', 'Delivered: Anker USB-C hub', 'Statement ready: $4,218.60')\", \
\"summary\": \"at most 2 short plain-text sentences that add what the headline does not; never repeat the headline\", \
\"highlights\": [\"0-2 chips, max 28 characters each, only the most valuable facts: a total, a deadline, a count. Never restate the sender, company, project or repository (no 'Company: ...' or 'Project: ...'), and never put a URL or a long sentence in a chip\"], \
\"link\": {\"label\": \"2-3 words, e.g. 'View run', 'Track package'\", \"url\": \"https://...\"} or null (the single most useful http(s) URL that appears in the email: pull request, CI run, tracking, invoice; null if none), \
\"order\": null, or when the email is an order confirmation, shipping or delivery notice: \
{\"status\": \"ordered|shipped|out_for_delivery|delivered|cancelled|returned\", \"items\": [{\"name\": \"the actual product name as written in the email, not its category\", \"qty\": 1, \"price\": 12.99}], \"total\": 12.99, \"currency\": \"USD\", \"orderNumber\": \"...\", \"arrival\": \"YYYY-MM-DD expected arrival or delivered date\"}}. \
In order, copy only what the email states: leave out price, total, qty, orderNumber or arrival when it is not in the email. Never write 0 for an unknown price or total. A subject like 'Delivered 1 item: Personal Care' names a category, not a product: when the body names no product, leave items empty. Relative dates such as 'Arriving Sunday' become a YYYY-MM-DD using the email's Date.\
Reply with the JSON object only.";

/// The parsed model reply.
#[derive(Debug, Clone, Default, PartialEq)]
pub struct Reply {
    pub headline: String,
    pub summary: String,
    pub highlights: Vec<String>,
    pub link: Option<FeedLink>,
    pub order: Option<FeedOrder>,
}

const MAX_HIGHLIGHTS: usize = 2;
const MAX_HIGHLIGHT_CHARS: usize = 40;
const MAX_HEADLINE_CHARS: usize = 90;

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

fn num(v: &Value) -> Option<f64> {
    let n = match v {
        Value::Number(n) => n.as_f64(),
        Value::String(t) => t
            .trim()
            .trim_start_matches(|c: char| !c.is_ascii_digit() && c != '-')
            .replace(',', "")
            .parse()
            .ok(),
        _ => None,
    };
    n.filter(|n| n.is_finite() && *n > 0.0)
}
fn opt_str(v: &Value, n: usize) -> Option<String> {
    v.as_str()
        .map(str::trim)
        .filter(|s| !s.is_empty() && !s.eq_ignore_ascii_case("null"))
        .map(|s| truncate(s, n))
}

/// A chip must be short and useful: no URLs, no "Company: ..." / "Project: ..." restatements.
fn keep_highlight(h: &str) -> bool {
    let l = h.to_lowercase();
    !(l.contains("http://")
        || l.contains("https://")
        || [
            "company:",
            "project:",
            "repo:",
            "repository:",
            "org:",
            "run link:",
            "sender:",
            "from:",
        ]
        .iter()
        .any(|p| l.starts_with(p)))
}

fn parse_order(v: &Value) -> Option<FeedOrder> {
    if !v.is_object() {
        return None;
    }
    let status = match v["status"]
        .as_str()
        .unwrap_or("")
        .trim()
        .to_lowercase()
        .replace([' ', '-'], "_")
        .as_str()
    {
        "ordered" | "placed" | "confirmed" => "ordered",
        "shipped" | "in_transit" => "shipped",
        "out_for_delivery" => "out_for_delivery",
        "delivered" => "delivered",
        "cancelled" | "canceled" => "cancelled",
        "returned" | "refunded" => "returned",
        _ => "other",
    };
    let items: Vec<FeedOrderItem> = v["items"]
        .as_array()
        .map(|a| {
            a.iter()
                .filter_map(|i| {
                    let name = opt_str(&i["name"], 140)?;
                    Some(FeedOrderItem {
                        name,
                        qty: i["qty"].as_u64().filter(|q| *q > 0).map(|q| q as u32),
                        price: num(&i["price"]),
                    })
                })
                .take(6)
                .collect()
        })
        .unwrap_or_default();
    let order = FeedOrder {
        status: status.into(),
        items,
        // A total of 0 (or a missing one) is "not stated", never a price.
        total: num(&v["total"]),
        currency: opt_str(&v["currency"], 8).map(|c| c.to_uppercase()),
        order_number: opt_str(&v["orderNumber"], 40),
        arrival: opt_str(&v["arrival"], 10),
    };
    let empty = order.items.is_empty()
        && order.total.is_none()
        && order.order_number.is_none()
        && order.arrival.is_none()
        && order.status == "other";
    (!empty).then_some(order)
}

/// Parses the model reply, tolerating code fences and prose around the object. Only `summary` is required; the rest
/// (headline, chips, link, order) are optional so an older-style reply still posts.
pub fn parse_reply(text: &str) -> R<Reply> {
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
                .filter(|h| !h.is_empty() && keep_highlight(h))
                .take(MAX_HIGHLIGHTS)
                .map(|h| truncate(h, MAX_HIGHLIGHT_CHARS))
                .collect()
        })
        .unwrap_or_default();
    let link = opt_str(&v["link"]["url"], 600)
        .filter(|u| u.starts_with("https://") || u.starts_with("http://"))
        .map(|url| FeedLink {
            label: opt_str(&v["link"]["label"], 24).unwrap_or_else(|| "Open link".into()),
            url,
        });
    Ok(Reply {
        headline: opt_str(&v["headline"], MAX_HEADLINE_CHARS).unwrap_or_default(),
        summary: truncate(summary, 400),
        highlights,
        link,
        order: parse_order(&v["order"]),
    })
}

/// Marks posts read. `ids` (optional) restricts to those post ids; otherwise every post matching the optional
/// `account` (case-insensitive) and `bucketId` filters. Returns how many changed. Idempotent.
pub fn mark_read(root: &Path, p: &Value) -> R<Value> {
    let ids: Option<Vec<String>> = match &p["ids"] {
        Value::Null => None,
        v => Some(
            v.as_array()
                .ok_or("ids: must be an array of post ids")?
                .iter()
                .map(|i| i.as_str().map(str::to_owned).ok_or("ids: must be strings"))
                .collect::<Result<_, _>>()?,
        ),
    };
    let filter = |k: &str| -> R<Option<String>> {
        match &p[k] {
            Value::Null => Ok(None),
            v => v
                .as_str()
                .map(str::trim)
                .filter(|a| !a.is_empty())
                .map(|a| Some(a.to_lowercase()))
                .ok_or_else(|| format!("{k}: must be a non-empty string")),
        }
    };
    let (account, bucket) = (filter("account")?, filter("bucketId")?);
    let _g = lock();
    let mut rows = read_file(root)?;
    let mut n = 0;
    for e in rows.iter_mut().filter(|e| !e.read) {
        let hit = ids.as_ref().is_none_or(|ids| ids.contains(&e.id))
            && account
                .as_ref()
                .is_none_or(|a| e.account.trim().to_lowercase() == *a)
            && bucket
                .as_ref()
                .is_none_or(|b| e.bucket_id.to_lowercase() == *b);
        if hit {
            e.read = true;
            n += 1;
        }
    }
    if n > 0 {
        let bytes = serde_json::to_vec_pretty(&json!({"version": 1, "entries": rows}))
            .map_err(|e| e.to_string())?;
        crate::scout_auto::write_private_atomic(&root.join(FILE), &bytes)?;
    }
    Ok(json!({"marked": n}))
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
        Ok(r) => {
            entry.headline = r.headline;
            entry.summary = r.summary;
            entry.highlights = r.highlights;
            entry.link = r.link;
            entry.order = r.order;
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
    let in_account: Vec<FeedEntry> = rows
        .into_iter()
        .filter(|e| {
            account
                .as_ref()
                .is_none_or(|a| e.account.trim().to_lowercase() == *a)
        })
        .collect();
    // Every unread post of the asked account, whatever the page: the Feed tab's badge.
    let unread = in_account.iter().filter(|e| !e.read).count();
    let mut rest: Vec<FeedEntry> = in_account
        .into_iter()
        .filter(|e| before.as_ref().is_none_or(|b| e.created_at < *b))
        .collect();
    let more = rest.len() > limit;
    rest.truncate(limit);
    let mut out = json!({"entries": rest, "unread": unread});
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
        let r = parse_reply("```json\n{\"summary\": \" Pay by Friday. \", \"highlights\": [\"$40\", \"\", 3, \"Company: acme (GitHub org)\", \"see https://x.example/run/1\", \"a\", \"b\", \"c\"]}\n```").unwrap();
        assert_eq!(r.summary, "Pay by Friday.");
        // Capped at 2; restating "Company:" chips and URL chips are dropped.
        assert_eq!(r.highlights, ["$40", "a"]);
        assert!(r.headline.is_empty() && r.link.is_none() && r.order.is_none());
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
    fn parses_headline_link_and_order() {
        let r = parse_reply(r#"{"headline":"Delivered: Anker hub","summary":"Left at the door.","highlights":[],
            "link":{"label":"Track","url":"https://amazon.example/t/1"},
            "order":{"status":"Delivered","items":[{"name":"Anker USB-C hub","qty":1,"price":"$29.99"},{"name":"","price":3}],
            "total":29.99,"currency":"usd","orderNumber":"111-222","arrival":"2026-12-11"}}"#).unwrap();
        assert_eq!(r.headline, "Delivered: Anker hub");
        assert_eq!(r.link.as_ref().unwrap().url, "https://amazon.example/t/1");
        let o = r.order.unwrap();
        assert_eq!(o.status, "delivered");
        assert_eq!(o.items.len(), 1);
        assert_eq!(o.items[0].price, Some(29.99));
        assert_eq!((o.total, o.currency.as_deref()), (Some(29.99), Some("USD")));
        assert_eq!(o.arrival.as_deref(), Some("2026-12-11"));
    }

    #[test]
    fn a_zero_total_is_not_stated_and_a_non_http_link_is_dropped() {
        let r = parse_reply(r#"{"summary":"s","link":{"url":"javascript:alert(1)"},
            "order":{"status":"ordered","items":[{"name":"Camera strap","price":0}],"total":0,"currency":"USD"}}"#).unwrap();
        assert!(r.link.is_none());
        let o = r.order.unwrap();
        assert_eq!(o.total, None);
        assert_eq!(o.items[0].price, None);
        // An order object with nothing in it is no order.
        assert!(parse_reply(r#"{"summary":"s","order":{"total":0}}"#)
            .unwrap()
            .order
            .is_none());
        assert!(parse_reply(r#"{"summary":"s","order":null}"#)
            .unwrap()
            .order
            .is_none());
    }

    #[test]
    fn mark_read_by_ids_or_filters_and_persists() {
        let root = tmp();
        for n in 1..=4 {
            let mut e = entry(&format!("i{n}"), if n % 2 == 0 { "b2" } else { "b1" }, n);
            e.account = if n <= 2 {
                "me@x.com".into()
            } else {
                "Work@x.com".into()
            };
            append(&root, e).unwrap();
        }
        let unread = |root: &Path| {
            list(root, &json!({})).unwrap()["entries"]
                .as_array()
                .unwrap()
                .iter()
                .filter(|e| e.get("read").is_none())
                .count()
        };
        assert_eq!(unread(&root), 4);
        assert_eq!(list(&root, &json!({"limit": 1})).unwrap()["unread"], 4);
        let id1 = "i1-b1";
        assert_eq!(
            mark_read(&root, &json!({"ids": [id1]})).unwrap()["marked"],
            1
        );
        assert_eq!(
            mark_read(&root, &json!({"ids": ["i1-b1"]})).unwrap()["marked"],
            0
        );
        assert_eq!(
            mark_read(&root, &json!({"account": "work@X.com", "bucketId": "b2"})).unwrap()
                ["marked"],
            1
        );
        assert_eq!(unread(&root), 2);
        assert_eq!(mark_read(&root, &json!({})).unwrap()["marked"], 2);
        assert_eq!(unread(&root), 0);
        assert_eq!(list(&root, &json!({})).unwrap()["unread"], 0);
        assert!(mark_read(&root, &json!({"ids": "x"})).is_err());
        assert!(mark_read(&root, &json!({"account": ""})).is_err());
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
