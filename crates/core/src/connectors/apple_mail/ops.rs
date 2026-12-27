//! The `GMAIL_*` slugs of `scout_mail.rs` implemented on top of the Mail scripts (`ScriptRunner`). No osascript here: everything
//! goes through the trait, so all mapping logic is testable without Mail.
use super::{
    ids,
    index::{BoxRef, DraftEntry, Entry, Index},
    query::{self, Scope},
    roles::{self, Roles},
    runner::ScriptRunner,
    Account,
};
use crate::connectors::gmail_imap::mime;
use mailparse::parse_mail;
use serde_json::{json, Value};
use std::{
    collections::HashMap,
    path::Path,
    sync::Mutex,
    time::{Duration, Instant},
};

type R<T> = Result<T, String>;

pub const SLUGS: [&str; 14] = [
    "GMAIL_FETCH_EMAILS",
    "GMAIL_FETCH_MESSAGE_BY_THREAD_ID",
    "GMAIL_FETCH_MESSAGE_BY_MESSAGE_ID",
    "GMAIL_ADD_LABEL_TO_EMAIL",
    "GMAIL_MOVE_TO_TRASH",
    "GMAIL_UNTRASH_MESSAGE",
    "GMAIL_LIST_LABELS",
    "GMAIL_CREATE_LABEL",
    "GMAIL_CREATE_EMAIL_DRAFT",
    "GMAIL_DELETE_DRAFT",
    "GMAIL_GET_ATTACHMENT",
    "GMAIL_SEND_EMAIL",
    "GMAIL_REPLY_TO_THREAD",
    "GMAIL_FORWARD_MESSAGE",
];

const ROLES_TTL: Duration = Duration::from_secs(60);
const MAX_ATTACHMENT_BYTES: usize = 100 * 1024 * 1024;
pub const MAX_UPLOAD_BYTES: u64 = 25 * 1024 * 1024;
pub const HTML_WARNING: &str =
    "Sent as plain text: Apple Mail cannot send formatted mail from Scout.";
const TOKEN_PREFIX: &str = "am1:";

static ROLES: Mutex<Option<HashMap<String, (Instant, Roles)>>> = Mutex::new(None);

// ------------------------------------------------------------------ pure helpers

fn strs(v: &Value) -> Vec<String> {
    match v {
        Value::String(s) if !s.trim().is_empty() => vec![s.trim().to_owned()],
        Value::Array(a) => a
            .iter()
            .filter_map(Value::as_str)
            .map(|s| s.trim().to_owned())
            .filter(|s| !s.is_empty())
            .collect(),
        _ => vec![],
    }
}

fn req_str<'a>(args: &'a Value, field: &str) -> R<&'a str> {
    args[field]
        .as_str()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| format!("apple_mail: missing argument {field}"))
}

fn recipients_of(args: &Value) -> (Vec<String>, Vec<String>, Vec<String>) {
    let mut to = strs(&args["recipient_email"]);
    to.extend(strs(&args["extra_recipients"]));
    to.extend(strs(&args["recipients"]));
    (to, strs(&args["cc"]), strs(&args["bcc"]))
}

/// `{name, mimetype, s3key}` entries (as produced by `upload_file`: s3key is an absolute local path) -> paths.
fn attachment_paths(v: &Value) -> R<Vec<String>> {
    let items: Vec<&Value> = match v {
        Value::Array(a) => a.iter().collect(),
        Value::Object(_) => vec![v],
        _ => vec![],
    };
    items
        .into_iter()
        .map(|a| {
            let path = a["s3key"]
                .as_str()
                .filter(|p| Path::new(p).is_absolute())
                .ok_or_else(|| {
                    format!(
                        "apple_mail: attachment {} has no local file path (s3key)",
                        a["name"]
                    )
                })?;
            std::fs::metadata(path).map_err(|e| {
                format!("apple_mail: cannot read attachment {path}: {e} (nothing was sent)")
            })?;
            Ok(path.to_owned())
        })
        .collect()
}

pub fn upload(path: &Path) -> R<(String, String)> {
    let meta = std::fs::metadata(path)
        .map_err(|e| format!("apple_mail: cannot read attachment {}: {e}", path.display()))?;
    if !meta.is_file() {
        return Err(format!(
            "apple_mail: attachment {} is not a file",
            path.display()
        ));
    }
    if meta.len() > MAX_UPLOAD_BYTES {
        return Err(format!(
            "apple_mail: attachment {} is {} bytes, over the 25 MB limit",
            path.display(),
            meta.len()
        ));
    }
    let abs = crate::platform::canonicalize(path)
        .map_err(|e| format!("apple_mail: cannot resolve {}: {e}", path.display()))?;
    Ok((
        abs.to_string_lossy().into_owned(),
        super::super::composio::guess_mime(path).to_owned(),
    ))
}

fn private_temp_file(name: &str, data: &[u8]) -> R<String> {
    use std::io::Write;
    let safe: String = name
        .chars()
        .map(|c| {
            if c.is_control() || "/\\:*?\"<>|".contains(c) {
                '_'
            } else {
                c
            }
        })
        .collect();
    let safe = safe.trim().trim_start_matches('.');
    let safe: String = safe.chars().take(120).collect();
    let safe = if safe.is_empty() {
        "attachment".to_owned()
    } else {
        safe
    };
    let dir = std::env::temp_dir()
        .join("scout-apple-mail-attachments")
        .join(uuid::Uuid::new_v4().simple().to_string());
    let mut db = std::fs::DirBuilder::new();
    db.recursive(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::DirBuilderExt;
        db.mode(0o700);
    }
    db.create(&dir)
        .map_err(|e| format!("apple_mail: cannot create {}: {e}", dir.display()))?;
    let path = dir.join(safe);
    let mut o = std::fs::OpenOptions::new();
    o.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        o.mode(0o600);
    }
    o.open(&path)
        .and_then(|mut f| f.write_all(data))
        .map_err(|e| format!("apple_mail: cannot write {}: {e}", path.display()))?;
    Ok(path.to_string_lossy().into_owned())
}

/// Readable plain text from an HTML body: block ends become line breaks, links keep their address, entities are decoded.
pub fn html_to_plain(html: &str) -> String {
    let mut out = String::with_capacity(html.len());
    let lower = html.to_ascii_lowercase();
    let b = html.as_bytes();
    let mut i = 0;
    let mut href: Option<String> = None;
    while i < b.len() {
        if b[i] != b'<' {
            let next = html[i..].find('<').map(|e| i + e).unwrap_or(b.len());
            out.push_str(&html[i..next]);
            i = next;
            continue;
        }
        if lower[i..].starts_with("<!--") {
            i = lower[i..].find("-->").map(|e| i + e + 3).unwrap_or(b.len());
            continue;
        }
        let end = html[i..].find('>').map(|e| i + e + 1).unwrap_or(b.len());
        let tag = &lower[i + 1..end.saturating_sub(1).max(i + 1)];
        let name: String = tag
            .trim_start_matches('/')
            .chars()
            .take_while(|c| c.is_ascii_alphanumeric())
            .collect();
        let closing = tag.starts_with('/');
        match name.as_str() {
            "style" | "script" | "head" if !closing => {
                let close = format!("</{name}>");
                i = lower[i..]
                    .find(&close)
                    .map(|e| i + e + close.len())
                    .unwrap_or(b.len());
                continue;
            }
            "br" => out.push('\n'),
            "p" | "div" | "tr" | "ul" | "ol" | "table" | "blockquote" | "h1" | "h2" | "h3"
            | "h4" | "h5" | "h6"
                if closing =>
            {
                out.push_str("\n\n")
            }
            "p" | "div" | "tr" if !closing => out.push('\n'),
            "li" if !closing => out.push_str("\n- "),
            "td" | "th" if closing => out.push('\t'),
            "a" if !closing => {
                href = html[i..end]
                    .to_ascii_lowercase()
                    .find("href=")
                    .and_then(|p| {
                        let rest = &html[i + p + 5..end];
                        let q = rest.chars().next()?;
                        if q == '"' || q == '\'' {
                            rest[1..].split(q).next().map(str::to_owned)
                        } else {
                            rest.split(|c: char| c.is_whitespace() || c == '>')
                                .next()
                                .map(str::to_owned)
                        }
                    });
            }
            "a" if closing => {
                if let Some(h) = href.take() {
                    let shown = out.rsplit('\n').next().unwrap_or("").to_owned();
                    if !h.is_empty()
                        && !h.starts_with('#')
                        && !h.to_ascii_lowercase().starts_with("mailto:")
                        && !shown.contains(&h)
                    {
                        out.push_str(&format!(" ({h})"));
                    }
                }
            }
            _ => {}
        }
        i = end;
    }
    let text = out
        .replace("&nbsp;", " ")
        .replace("&lt;", "<")
        .replace("&gt;", ">")
        .replace("&quot;", "\"")
        .replace("&#39;", "'")
        .replace("&apos;", "'")
        .replace("&amp;", "&");
    // trim each line, collapse runs of blank lines
    let mut lines: Vec<String> = vec![];
    for l in text.lines() {
        let l = l.split_whitespace().collect::<Vec<_>>().join(" ");
        if l.is_empty() && lines.last().is_none_or(|p| p.is_empty()) {
            continue;
        }
        lines.push(l);
    }
    lines.join("\n").trim().to_owned()
}

fn page_token(ms: i64, rfc: &str) -> String {
    format!("{TOKEN_PREFIX}{ms}:{rfc}")
}

fn parse_page_token(t: &str) -> R<(i64, String)> {
    let bad = || format!("apple_mail: page_token {t:?} is not a token from this provider");
    let rest = t.strip_prefix(TOKEN_PREFIX).ok_or_else(bad)?;
    let (ms, rfc) = rest.split_once(':').ok_or_else(bad)?;
    Ok((ms.parse().map_err(|_| bad())?, rfc.to_owned()))
}

fn mailbox_json(b: &BoxRef) -> Value {
    b.to_json()
}

// ------------------------------------------------------------------ session

pub struct Session<'a> {
    runner: &'a dyn ScriptRunner,
    root: &'a Path,
    acct: Account,
    index: Index,
}

struct Located {
    box_: BoxRef,
    ms: i64,
    unread: bool,
    source: Option<String>,
}

impl<'a> Session<'a> {
    pub fn new(runner: &'a dyn ScriptRunner, root: &'a Path, acct: &Account) -> Self {
        Session {
            runner,
            root,
            acct: acct.clone(),
            index: Index::at(root),
        }
    }

    fn call(&self, op: &str, mut input: Value) -> R<Value> {
        input["account"] = json!(self.acct.id);
        self.runner.run(op, &input)
    }

    fn roles(&self) -> R<Roles> {
        let key = format!("{}|{}", self.root.display(), self.acct.id);
        {
            let g = ROLES.lock().unwrap_or_else(|e| e.into_inner());
            if let Some((t, r)) = g.as_ref().and_then(|m| m.get(&key)) {
                if t.elapsed() < ROLES_TTL {
                    return Ok(r.clone());
                }
            }
        }
        let data = self.call("mailboxes", json!({}))?;
        let boxes: Vec<BoxRef> = data["mailboxes"]
            .as_array()
            .ok_or("apple_mail: mailboxes: the script returned no mailbox list")?
            .iter()
            .filter_map(BoxRef::from_json)
            .collect();
        let roles = roles::resolve(data["host"].as_str().unwrap_or(""), &boxes);
        ROLES
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .get_or_insert_with(HashMap::new)
            .insert(key, (Instant::now(), roles.clone()));
        Ok(roles)
    }

    fn forget_roles(&self) {
        let key = format!("{}|{}", self.root.display(), self.acct.id);
        if let Some(m) = ROLES.lock().unwrap_or_else(|e| e.into_inner()).as_mut() {
            m.remove(&key);
        }
    }

    pub fn dispatch(&self, slug: &str, args: &Value) -> R<Value> {
        let r = match slug {
            "GMAIL_FETCH_EMAILS" => self.fetch_emails(args),
            "GMAIL_FETCH_MESSAGE_BY_THREAD_ID" => self.fetch_thread(args),
            "GMAIL_FETCH_MESSAGE_BY_MESSAGE_ID" => self.fetch_message(args),
            "GMAIL_ADD_LABEL_TO_EMAIL" => self.add_label(args),
            "GMAIL_MOVE_TO_TRASH" => self.trash(args),
            "GMAIL_UNTRASH_MESSAGE" => self.untrash(args),
            "GMAIL_LIST_LABELS" => self.list_labels(),
            "GMAIL_CREATE_LABEL" => self.create_label(args),
            "GMAIL_CREATE_EMAIL_DRAFT" => self.create_draft(args),
            "GMAIL_DELETE_DRAFT" => self.delete_draft(args),
            "GMAIL_GET_ATTACHMENT" => self.get_attachment(args),
            "GMAIL_SEND_EMAIL" => self.send_email(args),
            "GMAIL_REPLY_TO_THREAD" => self.reply(args),
            "GMAIL_FORWARD_MESSAGE" => self.forward(args),
            other => {
                return Err(format!(
                "apple_mail: {other} is not supported by the apple_mail provider (gmail toolkit)"
            ))
            }
        };
        r.map_err(|e| {
            let e = if e.starts_with("apple_mail:") {
                e
            } else {
                format!("apple_mail: {slug}: {e}")
            };
            eprintln!(
                "{}",
                json!({"event": "connectors.failed", "op": slug, "provider": "apple_mail", "account": self.acct.email, "error": e})
            );
            e
        })
    }

    // -------------------------------------------------------------- index + locating

    fn entry(&self, message_id: &str) -> R<Entry> {
        if !crate::scout_mail::is_hex_id(message_id) {
            return Err(format!(
                "apple_mail: {message_id:?} is not an Apple Mail message id (hex)"
            ));
        }
        self.index.get(&self.acct.id, message_id)?.ok_or_else(|| {
            format!(
                "apple_mail: message {message_id} is not in Scout's Apple Mail index for {} (it was never listed or fetched here); list the mailbox first",
                self.acct.email
            )
        })
    }

    fn search_list(&self, roles: &Roles, hint: &BoxRef, inbox_first: bool) -> Vec<Value> {
        let mut s: Vec<Value> = vec![];
        let mut push = |b: &BoxRef| {
            let v = mailbox_json(b);
            if !s.contains(&v) {
                s.push(v);
            }
        };
        if inbox_first {
            if let Some(i) = &roles.inbox {
                push(i);
            }
        }
        push(hint);
        if let Some(i) = &roles.inbox {
            push(i);
        }
        if let Some(a) = &roles.archive {
            push(a);
        }
        for t in &roles.trash {
            push(t);
        }
        s.push(json!("*"));
        s
    }

    fn locate(&self, e: &Entry, roles: &Roles, inbox_first: bool, with_source: bool) -> R<Located> {
        let d = self.call(
            "message",
            json!({"rfc": e.rfc, "search": self.search_list(roles, &e.mailbox, inbox_first), "source": with_source}),
        )?;
        if d["found"] != json!(true) {
            return Err(format!(
                "apple_mail: message {} was not found in Mail (not in {}, the inbox, the archive, Trash or any other mailbox of {}); it may have been deleted",
                e.id, e.mailbox.name, self.acct.email
            ));
        }
        let b = BoxRef::from_json(&d["box"])
            .ok_or("apple_mail: message: the script returned no mailbox")?;
        if b != e.mailbox {
            self.index.set_box(&self.acct.id, &e.id, &b)?;
        }
        Ok(Located {
            box_: b,
            ms: d["ms"].as_i64().unwrap_or(e.date_ms),
            unread: d["unread"].as_bool().unwrap_or(false),
            source: d["source"].as_str().map(str::to_owned),
        })
    }

    fn labels_for(&self, roles: &Roles, b: &BoxRef, unread: bool) -> Vec<String> {
        let mut l = vec![];
        if roles.is_inbox(b) {
            l.push("INBOX".to_owned());
        }
        if roles.is_sent(b) {
            l.push("SENT".into());
        }
        if roles.is_trash(b) {
            l.push("TRASH".into());
        }
        if roles.is_drafts(b) {
            l.push("DRAFT".into());
        }
        if unread {
            l.push("UNREAD".into());
        }
        l
    }

    /// The Gmail-API-like message the scout_mail parsers read, from the raw source.
    fn message_json(&self, e: &Entry, labels: &[String], ms: i64, raw: &[u8]) -> R<Value> {
        let p = parse_mail(raw)
            .map_err(|er| format!("apple_mail: cannot parse message {}: {er}", e.id))?;
        Ok(json!({
            "id": e.id,
            "messageId": e.id,
            "threadId": e.thread_id,
            "labelIds": labels,
            "messageTimestamp": mime::rfc3339(ms),
            "internalDate": ms.to_string(),
            "snippet": mime::snippet_of(&p),
            "sender": mime::header(&p, "From"),
            "to": mime::header(&p, "To"),
            "subject": mime::header(&p, "Subject"),
            "sizeEstimate": raw.len(),
            "payload": mime::payload_json(&p),
        }))
    }

    fn load_full(&self, e: &Entry, roles: &Roles) -> R<Value> {
        let loc = self.locate(e, roles, false, true)?;
        let src = loc
            .source
            .ok_or_else(|| format!("apple_mail: Mail returned no source for message {}", e.id))?;
        let labels = self.labels_for(roles, &loc.box_, loc.unread);
        self.message_json(e, &labels, loc.ms, src.as_bytes())
    }

    // -------------------------------------------------------------- reads

    fn fetch_emails(&self, args: &Value) -> R<Value> {
        let query = args["query"].as_str().map(str::trim).unwrap_or("");
        let max = args["max_results"].as_u64().unwrap_or(100).clamp(1, 500) as usize;
        let filter = query::parse(query, chrono::Utc::now().timestamp_millis())?;
        let before = match args["page_token"].as_str().filter(|t| !t.is_empty()) {
            Some(t) => Some(parse_page_token(t)?),
            None => None,
        };
        let roles = self.roles()?;
        let mailbox = match filter.scope {
            Scope::Inbox => roles.inbox()?,
            Scope::Archive => roles.archive()?,
        };
        let exclude: Vec<Value> = if filter.scope == Scope::Archive && roles.gmail {
            [&roles.inbox, &roles.sent, &roles.drafts]
                .into_iter()
                .flatten()
                .map(mailbox_json)
                .collect()
        } else {
            vec![]
        };
        let listed = self.call(
            "list",
            json!({
                "mailbox": mailbox_json(&mailbox),
                "exclude": exclude,
                "afterMs": filter.after_ms,
                "beforeMs": filter.before_ms,
                "clauses": filter.clauses.iter().map(|c| c.to_json()).collect::<Vec<_>>(),
                "limit": max,
                "before": before.as_ref().map(|(ms, rfc)| json!({"ms": ms, "rfc": rfc})),
            }),
        )?;
        let rows = listed["rows"]
            .as_array()
            .ok_or("apple_mail: list: the script returned no rows")?;
        if let Some(n) = listed["skippedWithoutMessageId"]
            .as_u64()
            .filter(|n| *n > 0)
        {
            eprintln!(
                "{}",
                json!({"event": "apple_mail.messages_without_message_id", "account": self.acct.email, "skipped": n})
            );
        }
        let more = rows.len() > max;
        let page = &rows[..rows.len().min(max)];
        let mut messages = vec![];
        let mut entries = vec![];
        let mut last: Option<(i64, String)> = None;
        if !page.is_empty() {
            let items: Vec<Value> = page
                .iter()
                .map(|r| json!({"rfc": r["rfc"], "box": r["box"], "id": r["id"]}))
                .collect();
            let srcs = self.call("sources", json!({"items": items}))?;
            let srcs = srcs["items"]
                .as_array()
                .ok_or("apple_mail: sources: the script returned no items")?;
            for (r, s) in page.iter().zip(srcs.iter()) {
                let rfc = ids::clean(r["rfc"].as_str().unwrap_or(""));
                let ms = r["ms"].as_i64().unwrap_or(0);
                last = Some((ms, r["rfc"].as_str().unwrap_or("").to_owned()));
                let Some(src) = s["source"].as_str().filter(|_| s["found"] == json!(true)) else {
                    eprintln!(
                        "{}",
                        json!({"event": "apple_mail.source_missing", "account": self.acct.email, "reason": "message left the mailbox between listing and reading"})
                    );
                    continue;
                };
                let p = parse_mail(src.as_bytes())
                    .map_err(|e| format!("apple_mail: cannot parse a listed message: {e}"))?;
                let id = ids::hash32(&rfc);
                let thread = ids::thread_id(
                    &rfc,
                    &mime::header(&p, "References"),
                    &mime::header(&p, "In-Reply-To"),
                );
                let mut labels = vec![];
                if roles.is_inbox(&mailbox) {
                    labels.push("INBOX");
                }
                if r["unread"] == json!(true) {
                    labels.push("UNREAD");
                }
                messages.push(json!({
                    "messageId": id, "id": id, "threadId": thread,
                    "sender": r["sender"], "to": mime::header(&p, "To"), "subject": r["subject"],
                    "snippet": mime::snippet_of(&p),
                    "messageTimestamp": mime::rfc3339(ms), "internalDate": ms.to_string(),
                    "labelIds": labels,
                }));
                entries.push(Entry {
                    id,
                    rfc,
                    thread_id: thread,
                    mailbox: mailbox.clone(),
                    date_ms: ms,
                });
            }
        }
        self.index.upsert(&self.acct.id, &entries)?;
        let mut out = json!({"messages": messages});
        if more {
            if let Some((ms, rfc)) = last {
                out["nextPageToken"] = json!(page_token(ms, &rfc));
            }
        }
        Ok(out)
    }

    fn fetch_message(&self, args: &Value) -> R<Value> {
        let e = self.entry(req_str(args, "message_id")?)?;
        let roles = self.roles()?;
        self.load_full(&e, &roles)
    }

    fn fetch_thread(&self, args: &Value) -> R<Value> {
        let tid = req_str(args, "thread_id")?;
        if !crate::scout_mail::is_hex_id(tid) {
            return Err(format!(
                "apple_mail: {tid:?} is not an Apple Mail thread id (hex)"
            ));
        }
        let entries = self.index.by_thread(&self.acct.id, tid)?;
        if entries.is_empty() {
            return Err(format!(
                "apple_mail: thread {tid} is not in Scout's Apple Mail index for {} (none of its messages was listed or fetched here)",
                self.acct.email
            ));
        }
        let roles = self.roles()?;
        let mut messages = vec![];
        let mut known: Vec<String> = entries.iter().map(|e| e.id.clone()).collect();
        let mut root: Option<String> = None;
        let mut earliest = i64::MAX;
        for e in &entries {
            let m = self.load_full(e, &roles)?;
            earliest = earliest.min(e.date_ms);
            if root.is_none() {
                let raw_headers = &m["payload"]["headers"];
                let h = |n: &str| {
                    raw_headers
                        .as_array()
                        .into_iter()
                        .flatten()
                        .find(|x| {
                            x["name"]
                                .as_str()
                                .is_some_and(|k| k.eq_ignore_ascii_case(n))
                        })
                        .and_then(|x| x["value"].as_str())
                        .unwrap_or("")
                        .to_owned()
                };
                root = Some(ids::thread_root(
                    &e.rfc,
                    &h("References"),
                    &h("In-Reply-To"),
                ));
            }
            messages.push(m);
        }
        // Replies we sent live in the Sent mailbox: find the ones whose References / In-Reply-To name this thread's root.
        if let (Some(sent), Some(root)) = (&roles.sent, &root) {
            let scan = self.call(
                "sent_scan",
                json!({"box": mailbox_json(sent), "root": root, "afterMs": earliest.saturating_sub(86_400_000)}),
            )?;
            let found: Vec<&Value> = scan["items"].as_array().into_iter().flatten().collect();
            let fresh: Vec<&Value> = found
                .into_iter()
                .filter(|f| !known.contains(&ids::hash32(f["rfc"].as_str().unwrap_or(""))))
                .collect();
            if !fresh.is_empty() {
                let items: Vec<Value> = fresh
                    .iter()
                    .map(|f| json!({"rfc": f["rfc"], "box": mailbox_json(sent), "id": f["id"]}))
                    .collect();
                let srcs = self.call("sources", json!({"items": items}))?;
                let mut new_entries = vec![];
                for s in srcs["items"].as_array().into_iter().flatten() {
                    let Some(src) = s["source"].as_str().filter(|_| s["found"] == json!(true))
                    else {
                        continue;
                    };
                    let rfc = ids::clean(s["rfc"].as_str().unwrap_or(""));
                    let p = parse_mail(src.as_bytes())
                        .map_err(|er| format!("apple_mail: cannot parse a sent message: {er}"))?;
                    let thread = ids::thread_id(
                        &rfc,
                        &mime::header(&p, "References"),
                        &mime::header(&p, "In-Reply-To"),
                    );
                    if thread != tid {
                        continue;
                    }
                    let ms = s["ms"].as_i64().unwrap_or(0);
                    let e = Entry {
                        id: ids::hash32(&rfc),
                        rfc,
                        thread_id: thread,
                        mailbox: sent.clone(),
                        date_ms: ms,
                    };
                    if known.contains(&e.id) {
                        continue;
                    }
                    messages.push(self.message_json(
                        &e,
                        &self.labels_for(&roles, sent, s["unread"] == json!(true)),
                        ms,
                        src.as_bytes(),
                    )?);
                    known.push(e.id.clone());
                    new_entries.push(e);
                }
                self.index.upsert(&self.acct.id, &new_entries)?;
            }
        }
        Ok(json!({"messages": messages}))
    }

    fn get_attachment(&self, args: &Value) -> R<Value> {
        let e = self.entry(req_str(args, "message_id")?)?;
        let att = req_str(args, "attachment_id")?;
        let roles = self.roles()?;
        let loc = self.locate(&e, &roles, false, true)?;
        let src = loc
            .source
            .ok_or_else(|| format!("apple_mail: Mail returned no source for message {}", e.id))?;
        let f = mime::attachment_of(src.as_bytes(), att)?;
        if f.data.len() > MAX_ATTACHMENT_BYTES {
            return Err(format!(
                "apple_mail: attachment is {} bytes, over the {} MB limit",
                f.data.len(),
                MAX_ATTACHMENT_BYTES / 1024 / 1024
            ));
        }
        let path = private_temp_file(&f.name, &f.data)?;
        Ok(json!({"file": {"name": f.name, "mimetype": f.mime, "localPath": path}}))
    }

    // -------------------------------------------------------------- labels, archive, trash

    fn list_labels(&self) -> R<Value> {
        let roles = self.roles()?;
        let mut labels = vec![
            json!({"id": "INBOX", "name": "INBOX", "type": "system"}),
            json!({"id": "UNREAD", "name": "UNREAD", "type": "system"}),
        ];
        let data = self.call("mailboxes", json!({}))?;
        for b in data["mailboxes"]
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(BoxRef::from_json)
        {
            let special = b.container.as_deref().is_some_and(|c| c.starts_with('['));
            let role = roles.is_inbox(&b)
                || roles.is_archive(&b)
                || roles.is_sent(&b)
                || roles.is_drafts(&b)
                || roles.is_trash(&b);
            let junk =
                ["junk", "spam", "outbox", "notes"].contains(&b.name.to_lowercase().as_str());
            if !special && !role && !junk && b.container.is_none() {
                labels.push(json!({"id": b.name, "name": b.name, "type": "user"}));
            }
        }
        Ok(json!({"labels": labels}))
    }

    fn create_label(&self, args: &Value) -> R<Value> {
        let name = req_str(args, "label_name")?;
        self.call("create_mailbox", json!({"name": name}))?;
        self.forget_roles();
        Ok(json!({"id": name, "name": name}))
    }

    fn do_move(
        &self,
        e: &Entry,
        roles: &Roles,
        to: &BoxRef,
        mode: &str,
        inbox_first: bool,
    ) -> R<bool> {
        let d = self.call(
            "move",
            json!({"rfc": e.rfc, "search": self.search_list(roles, &e.mailbox, inbox_first), "to": mailbox_json(to), "mode": mode}),
        )?;
        if d["found"] != json!(true) {
            return Err(format!(
                "apple_mail: message {} was not found in Mail (not in {}, the inbox, the archive, Trash or any other mailbox of {}); it may have been deleted",
                e.id, e.mailbox.name, self.acct.email
            ));
        }
        if d["changed"] != json!(true) {
            self.index.set_box(&self.acct.id, &e.id, to)?;
            return Ok(false);
        }
        if d["inDestination"] != json!(true) {
            return Err(format!(
                "apple_mail: moving message {} to {} was not confirmed: it is not findable in {} afterwards",
                e.id, to.name, to.name
            ));
        }
        match (mode, d["stillInSource"].as_bool()) {
            ("move", Some(false)) | ("copy", Some(true)) => {}
            ("move", _) => {
                return Err(format!(
                    "apple_mail: moving message {} to {} was not confirmed: it is still in its old mailbox afterwards",
                    e.id, to.name
                ))
            }
            _ => {
                return Err(format!(
                    "apple_mail: copying message {} to {} removed it from its old mailbox; check Mail",
                    e.id, to.name
                ))
            }
        }
        self.index.set_box(&self.acct.id, &e.id, to)?;
        Ok(true)
    }

    fn archive(&self, e: &Entry, roles: &Roles) -> R<BoxRef> {
        let archive = roles.archive()?;
        let loc = self.locate(e, roles, true, false)?;
        if roles.is_archive(&loc.box_) {
            return Ok(archive);
        }
        if !roles.is_inbox(&loc.box_) {
            return Err(format!(
                "apple_mail: message {} is in {}, not in the inbox; not archiving it",
                e.id, loc.box_.name
            ));
        }
        self.do_move(e, roles, &archive, "move", true)?;
        Ok(archive)
    }

    fn restore(&self, e: &Entry, roles: &Roles) -> R<BoxRef> {
        let inbox = roles.inbox()?;
        let loc = self.locate(e, roles, true, false)?;
        if roles.is_inbox(&loc.box_) {
            return Ok(inbox);
        }
        // Gmail: copying from All Mail adds the Inbox label and leaves All Mail alone; moving out of All Mail must never delete.
        let mode = if roles.gmail && roles.is_archive(&loc.box_) {
            "copy"
        } else {
            "move"
        };
        self.do_move(e, roles, &inbox, mode, true)?;
        Ok(inbox)
    }

    fn mark(&self, e: &Entry, roles: &Roles, read: bool) -> R<()> {
        let d = self.call(
            "mark",
            json!({"rfc": e.rfc, "search": self.search_list(roles, &e.mailbox, false), "read": read}),
        )?;
        if d["found"] != json!(true) {
            return Err(format!(
                "apple_mail: message {} was not found in Mail",
                e.id
            ));
        }
        if d["read"].as_bool() != Some(read) {
            return Err(format!(
                "apple_mail: Mail did not change the read status of message {}",
                e.id
            ));
        }
        Ok(())
    }

    fn copy_label(&self, e: &Entry, roles: &Roles, name: &str) -> R<BoxRef> {
        let data = self.call("mailboxes", json!({}))?;
        let existing = data["mailboxes"]
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(BoxRef::from_json)
            .find(|b| b.container.is_none() && b.name.eq_ignore_ascii_case(name));
        let target = match existing {
            Some(b) => b,
            None => {
                let c = self.call("create_mailbox", json!({"name": name}))?;
                self.forget_roles();
                BoxRef::from_json(&c["box"])
                    .ok_or("apple_mail: create_mailbox returned no mailbox")?
            }
        };
        let d = self.call(
            "move",
            json!({"rfc": e.rfc, "search": self.search_list(roles, &e.mailbox, false), "to": mailbox_json(&target), "mode": "copy"}),
        )?;
        if d["found"] != json!(true) {
            return Err(format!(
                "apple_mail: message {} was not found in Mail",
                e.id
            ));
        }
        if d["changed"] == json!(true)
            && (d["inDestination"] != json!(true) || d["stillInSource"] != json!(true))
        {
            return Err(format!(
                "apple_mail: copying message {} into {} was not confirmed (in destination: {}, still in source: {})",
                e.id, target.name, d["inDestination"], d["stillInSource"]
            ));
        }
        // A copy leaves the message where it was; the index keeps pointing there.
        Ok(target)
    }

    fn add_label(&self, args: &Value) -> R<Value> {
        let id = req_str(args, "message_id")?;
        let (add, remove) = (
            strs(&args["add_label_ids"]),
            strs(&args["remove_label_ids"]),
        );
        let (mut archive, mut restore, mut trash) = (false, false, false);
        let (mut read, mut unread) = (false, false);
        let mut copies: Vec<String> = vec![];
        for r in &remove {
            match r.as_str() {
                "INBOX" => archive = true,
                "UNREAD" => read = true,
                other => {
                    return Err(format!(
                        "apple_mail: Apple Mail cannot remove labels (label {other}); removing a copy can trash the whole message on Gmail accounts"
                    ))
                }
            }
        }
        for a in &add {
            match a.as_str() {
                "INBOX" => restore = true,
                "UNREAD" => unread = true,
                "TRASH" => trash = true,
                "STARRED" | "IMPORTANT" | "SENT" | "DRAFT" | "SPAM" | "CHAT" => {
                    return Err(format!(
                        "apple_mail: label {a} cannot be set through Apple Mail"
                    ))
                }
                c if c.starts_with("CATEGORY_") => {
                    return Err(format!(
                        "apple_mail: label {a} cannot be set through Apple Mail"
                    ))
                }
                name => copies.push(name.to_owned()),
            }
        }
        if archive && restore {
            return Err("apple_mail: cannot add and remove INBOX in one call".into());
        }
        let e = self.entry(id)?;
        let roles = self.roles()?;
        let mut cur = e.mailbox.clone();
        if archive {
            cur = self.archive(&e, &roles)?;
        }
        if restore {
            cur = self.restore(&e, &roles)?;
        }
        let mut extra = vec![];
        for c in &copies {
            let b = self.copy_label(&e, &roles, c)?;
            extra.push(b.name);
        }
        if read {
            self.mark(&e, &roles, true)?;
        }
        if unread {
            self.mark(&e, &roles, false)?;
        }
        if trash {
            self.trash_entry(&e, &roles)?;
            cur = self
                .index
                .get(&self.acct.id, id)?
                .map(|x| x.mailbox)
                .unwrap_or(cur);
        }
        let mut labels = self.labels_for(&roles, &cur, unread && !read);
        labels.extend(extra);
        Ok(json!({"id": id, "threadId": e.thread_id, "labelIds": labels}))
    }

    fn trash_entry(&self, e: &Entry, roles: &Roles) -> R<()> {
        let d = self.call(
            "trash",
            json!({"rfc": e.rfc, "search": self.search_list(roles, &e.mailbox, false), "trash": roles.trash.iter().map(mailbox_json).collect::<Vec<_>>()}),
        )?;
        if d["found"] != json!(true) {
            return Err(format!(
                "apple_mail: message {} was not found in Mail (not in {}, the inbox, the archive, Trash or any other mailbox of {}); it may have been deleted",
                e.id, e.mailbox.name, self.acct.email
            ));
        }
        if d["inTrash"] != json!(true) {
            return Err(format!(
                "apple_mail: deleting message {} was not confirmed: it is not findable in Trash afterwards; it was NOT verified as trashed",
                e.id
            ));
        }
        if let Some(t) = roles.trash.first() {
            self.index.set_box(&self.acct.id, &e.id, t)?;
        }
        Ok(())
    }

    fn trash(&self, args: &Value) -> R<Value> {
        let e = self.entry(req_str(args, "message_id")?)?;
        let roles = self.roles()?;
        self.trash_entry(&e, &roles)?;
        Ok(json!({"id": e.id, "threadId": e.thread_id, "labelIds": ["TRASH"]}))
    }

    fn untrash(&self, args: &Value) -> R<Value> {
        let e = self.entry(req_str(args, "message_id")?)?;
        let roles = self.roles()?;
        let inbox = roles.inbox()?;
        let mut search: Vec<Value> = roles.trash.iter().map(mailbox_json).collect();
        search.push(mailbox_json(&e.mailbox));
        search.push(mailbox_json(&inbox));
        if let Some(a) = &roles.archive {
            search.push(mailbox_json(a));
        }
        let d = self.call(
            "message",
            json!({"rfc": e.rfc, "search": search, "source": false}),
        )?;
        if d["found"] != json!(true) {
            return Err(format!(
                "apple_mail: message {} was not found in Trash, the inbox or the archive of {}; it was NOT restored",
                e.id, self.acct.email
            ));
        }
        let at = BoxRef::from_json(&d["box"])
            .ok_or("apple_mail: message: the script returned no mailbox")?;
        if roles.is_inbox(&at) || roles.is_archive(&at) {
            self.index.set_box(&self.acct.id, &e.id, &at)?;
            return Ok(
                json!({"id": e.id, "threadId": e.thread_id, "labelIds": self.labels_for(&roles, &at, false)}),
            );
        }
        if !roles.is_trash(&at) {
            return Err(format!(
                "apple_mail: message {} is in {}, not in Trash; not moving it",
                e.id, at.name
            ));
        }
        let from_trash = Entry {
            mailbox: at,
            ..e.clone()
        };
        self.do_move(&from_trash, &roles, &inbox, "move", false)?;
        Ok(json!({"id": e.id, "threadId": e.thread_id, "labelIds": ["INBOX"]}))
    }

    // -------------------------------------------------------------- compose

    fn html_downgrade(
        &self,
        op: &str,
        body: &str,
        is_html: bool,
    ) -> (String, Option<&'static str>) {
        if !is_html {
            return (body.to_owned(), None);
        }
        let plain = html_to_plain(body);
        eprintln!(
            "{}",
            json!({"event": "apple_mail.html_downgraded", "op": op, "account": self.acct.email, "html_bytes": body.len(), "plain_bytes": plain.len()})
        );
        (plain, Some(HTML_WARNING))
    }

    fn compose(&self, mut input: Value) -> R<Value> {
        input["sender"] = json!(self.acct.email);
        let d = self.call("compose", input)?;
        if d["found"] != json!(true) {
            return Err("apple_mail: the message to answer was not found in Mail; nothing was sent or saved".into());
        }
        Ok(d)
    }

    fn reply_target(&self, thread_id: &str) -> R<Entry> {
        if !crate::scout_mail::is_hex_id(thread_id) {
            return Err(format!(
                "apple_mail: {thread_id:?} is not an Apple Mail thread id (hex)"
            ));
        }
        self.index
            .by_thread(&self.acct.id, thread_id)?
            .into_iter()
            .next_back()
            .ok_or_else(|| format!("apple_mail: thread {thread_id} has no message in Scout's Apple Mail index to reply to; list the mailbox first"))
    }

    fn with_warning(mut v: Value, w: Option<&str>) -> Value {
        if let Some(w) = w {
            v["warning"] = json!(w);
        }
        v
    }

    fn send_email(&self, args: &Value) -> R<Value> {
        let (to, cc, bcc) = recipients_of(args);
        if to.is_empty() && cc.is_empty() && bcc.is_empty() {
            return Err("apple_mail: no recipient given".into());
        }
        let (body, warn) = self.html_downgrade(
            "GMAIL_SEND_EMAIL",
            args["body"].as_str().unwrap_or(""),
            args["is_html"].as_bool().unwrap_or(false),
        );
        self.compose(json!({"kind": "new", "send": true, "to": to, "cc": cc, "bcc": bcc, "subject": args["subject"].as_str().unwrap_or(""), "body": body, "attachments": attachment_paths(&args["attachment"])?}))?;
        // Mail hands the message to its own outbox: the sent message's id is not known yet, so none is returned.
        Ok(Self::with_warning(json!({"queued": true}), warn))
    }

    fn reply(&self, args: &Value) -> R<Value> {
        let tid = req_str(args, "thread_id")?;
        let target = self.reply_target(tid)?;
        let roles = self.roles()?;
        let (to, cc, bcc) = recipients_of(args);
        let (body, warn) = self.html_downgrade(
            "GMAIL_REPLY_TO_THREAD",
            args["message_body"]
                .as_str()
                .or_else(|| args["body"].as_str())
                .unwrap_or(""),
            args["is_html"].as_bool().unwrap_or(false),
        );
        self.compose(json!({
            "kind": "reply", "send": true, "rfc": target.rfc, "search": self.search_list(&roles, &target.mailbox, false),
            "replyAll": args["reply_all"].as_bool().unwrap_or(false), "replaceTo": !to.is_empty(),
            "to": to, "cc": cc, "bcc": bcc, "subject": "", "body": body, "attachments": attachment_paths(&args["attachment"])?,
        }))?;
        Ok(Self::with_warning(
            json!({"queued": true, "threadId": tid}),
            warn,
        ))
    }

    fn forward(&self, args: &Value) -> R<Value> {
        let e = self.entry(req_str(args, "message_id")?)?;
        let (to, cc, bcc) = recipients_of(args);
        if to.is_empty() {
            return Err("apple_mail: a forward needs at least one recipient".into());
        }
        let roles = self.roles()?;
        self.compose(json!({
            "kind": "forward", "send": true, "rfc": e.rfc, "search": self.search_list(&roles, &e.mailbox, false),
            "replaceTo": false, "to": to, "cc": cc, "bcc": bcc, "subject": "", "body": args["additional_text"].as_str().unwrap_or(""), "attachments": [],
        }))?;
        Ok(json!({"queued": true, "threadId": e.thread_id}))
    }

    fn create_draft(&self, args: &Value) -> R<Value> {
        let (to, cc, bcc) = recipients_of(args);
        let (body, warn) = self.html_downgrade(
            "GMAIL_CREATE_EMAIL_DRAFT",
            args["body"].as_str().unwrap_or(""),
            args["is_html"].as_bool().unwrap_or(false),
        );
        let roles = self.roles()?;
        let drafts = roles.drafts()?;
        let thread = args["thread_id"]
            .as_str()
            .map(str::trim)
            .filter(|t| !t.is_empty());
        let mut input = json!({"send": false, "to": to, "cc": cc, "bcc": bcc, "subject": args["subject"].as_str().unwrap_or(""), "body": body, "attachments": attachment_paths(&args["attachment"])?, "drafts": mailbox_json(&drafts), "replaceTo": !to.is_empty()});
        match thread {
            Some(t) => {
                let target = self.reply_target(t)?;
                input["kind"] = json!("reply");
                input["rfc"] = json!(target.rfc);
                input["search"] = json!(self.search_list(&roles, &target.mailbox, false));
            }
            None => input["kind"] = json!("new"),
        }
        let d = self.compose(input)?;
        let rfc = d["draftRfc"]
            .as_str()
            .map(ids::clean)
            .filter(|s| !s.is_empty());
        let Some(rfc) = rfc else {
            return Err(match d["newDrafts"].as_u64() {
                Some(1) => "apple_mail: the draft was saved in Mail's Drafts but Mail gave it no Message-ID, so Scout cannot refer to it again (it cannot be deleted from Scout); delete it in Mail if you do not want it".to_owned(),
                Some(0) | None => "apple_mail: Mail did not report a new message in Drafts after saving; the draft may not have been saved".to_owned(),
                Some(n) => format!("apple_mail: {n} new messages appeared in Drafts while saving, so Scout cannot tell which is its draft; it cannot be deleted from Scout"),
            });
        };
        let id = ids::hash32(&rfc);
        self.index.put_draft(
            &self.acct.id,
            &DraftEntry {
                id: id.clone(),
                rfc,
                thread_id: thread.map(str::to_owned),
            },
        )?;
        Ok(Self::with_warning(
            json!({"id": id, "threadId": thread, "message": {"id": id}}),
            warn,
        ))
    }

    fn delete_draft(&self, args: &Value) -> R<Value> {
        let id = req_str(args, "draft_id")?;
        let draft = self.index.get_draft(&self.acct.id, id)?.ok_or_else(|| {
            format!("apple_mail: draft {id} is not a draft Scout created through Apple Mail on {}; refusing to delete a message by a guess (delete other drafts in Mail)", self.acct.email)
        })?;
        let roles = self.roles()?;
        let drafts = roles.drafts()?;
        let d = self.call(
            "delete_draft",
            json!({"rfc": draft.rfc, "drafts": mailbox_json(&drafts)}),
        )?;
        if d["found"] != json!(true) {
            return Err(format!(
                "apple_mail: draft {id} is no longer in {}; it was edited, sent or deleted in Mail",
                drafts.name
            ));
        }
        if d["deleted"] != json!(true) {
            return Err(format!(
                "apple_mail: deleting draft {id} was not confirmed: it is still in {}",
                drafts.name
            ));
        }
        self.index.delete_draft(&self.acct.id, id)?;
        Ok(json!({"id": id}))
    }
}
