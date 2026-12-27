//! The `GMAIL_*` slugs of `scout_mail.rs` implemented on top of `Wire`: ids, labels, paging, MIME -> payload, reply and
//! forward headers, drafts, sending. No network code here; everything goes through the trait so it is testable on a fake.
use super::{
    compose::{self, Attach, Draft},
    mime,
    wire::*,
};
use mailparse::parse_mail;
use serde_json::{json, Value};
use std::{path::Path, time::Duration};

/// How much of each message a list row downloads for its snippet.
const PREVIEW_BYTES: u32 = 24 * 1024;
const MAX_ATTACHMENT_BYTES: usize = 100 * 1024 * 1024;
pub const MAX_UPLOAD_BYTES: u64 = 25 * 1024 * 1024;

/// The slugs this provider implements (everything else is a loud error before any network traffic).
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

/// One named STORE of an `add_label` call.
type LabelStep = (String, Box<dyn FnOnce(&mut dyn Wire) -> R<()>>);

/// The special-use mailbox map of one session (cached with the pooled session).
pub(super) struct Boxes {
    all: String,
    drafts: String,
    trash: String,
    /// `\Junk`; only needed when a message is spammed, so its absence is not an error until then.
    spam: Option<String>,
}

pub struct Session<'a> {
    pub wire: &'a mut dyn Wire,
    pub email: String,
    pub retries: u32,
    pub retry_delay: Duration,
    pub(super) boxes: Option<Boxes>,
}

// ------------------------------------------------------------------ labels

const SYSTEM_LABELS: [(&str, &str); 7] = [
    ("\\Inbox", "INBOX"),
    ("\\Sent", "SENT"),
    ("\\Draft", "DRAFT"),
    ("\\Starred", "STARRED"),
    ("\\Important", "IMPORTANT"),
    ("\\Trash", "TRASH"),
    ("\\Spam", "SPAM"),
];

/// Gmail API label ids of a message: system labels mapped, UNREAD when `\Seen` is absent, user labels by name.
pub fn api_labels(meta: &Meta) -> Vec<String> {
    let mut out: Vec<String> = vec![];
    let mut push = |s: String| {
        if !out.contains(&s) {
            out.push(s)
        }
    };
    for l in &meta.labels {
        match SYSTEM_LABELS
            .iter()
            .find(|(i, _)| i.eq_ignore_ascii_case(l))
        {
            Some((_, a)) => push((*a).into()),
            None if l.starts_with('\\') => push(l[1..].to_ascii_uppercase()),
            None => push(l.clone()),
        }
    }
    if meta.flags.iter().any(|f| f.eq_ignore_ascii_case("\\Draft")) {
        push("DRAFT".into());
    }
    if meta
        .flags
        .iter()
        .any(|f| f.eq_ignore_ascii_case("\\Flagged"))
    {
        push("STARRED".into());
    }
    if !meta.flags.iter().any(|f| f.eq_ignore_ascii_case("\\Seen")) {
        push("UNREAD".into());
    }
    out
}

enum LabelOp {
    Label(String),
    Unread,
}
fn label_op(api: &str) -> R<LabelOp> {
    if api == "UNREAD" {
        return Ok(LabelOp::Unread);
    }
    if let Some((i, _)) = SYSTEM_LABELS.iter().find(|(_, a)| *a == api) {
        return Ok(LabelOp::Label((*i).into()));
    }
    if api.starts_with("CATEGORY_") || api == "CHAT" {
        return Err(format!("imap: label {api} cannot be changed over IMAP"));
    }
    if api.trim().is_empty() {
        return Err("imap: empty label id".into());
    }
    Ok(LabelOp::Label(api.to_owned()))
}

// ------------------------------------------------------------------ args helpers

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
        .ok_or_else(|| format!("imap: missing argument {field}"))
}

fn re_subject(s: &str) -> String {
    let t = s.trim();
    if t.to_ascii_lowercase().starts_with("re:") {
        t.to_owned()
    } else if t.is_empty() {
        "Re:".into()
    } else {
        format!("Re: {t}")
    }
}
fn fwd_subject(s: &str) -> String {
    let t = s.trim();
    let l = t.to_ascii_lowercase();
    if l.starts_with("fwd:") || l.starts_with("fw:") {
        t.to_owned()
    } else {
        format!("Fwd: {t}")
    }
}
fn bracket(id: &str) -> String {
    let t = id.trim().trim_start_matches('<').trim_end_matches('>');
    format!("<{t}>")
}
fn addr_only(list: &str) -> Vec<String> {
    crate::scout_mail::parse_addresses(list)
        .iter()
        .filter_map(|a| a["email"].as_str().map(str::to_owned))
        .collect()
}

/// `{name, mimetype, s3key}` entries (as produced by `upload_file`) -> bytes.
fn load_attachments(v: &Value) -> R<Vec<Attach>> {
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
                        "imap: attachment {} has no local file path (s3key)",
                        a["name"]
                    )
                })?;
            let data = std::fs::read(path).map_err(|e| {
                format!("imap: cannot read attachment {path}: {e} (nothing was sent)")
            })?;
            let name = a["name"]
                .as_str()
                .filter(|n| !n.is_empty())
                .map(str::to_owned)
                .or_else(|| {
                    Path::new(path)
                        .file_name()
                        .and_then(|n| n.to_str())
                        .map(str::to_owned)
                })
                .unwrap_or_else(|| "attachment".into());
            let mime = a["mimetype"]
                .as_str()
                .filter(|m| !m.is_empty())
                .unwrap_or("application/octet-stream")
                .to_owned();
            Ok(Attach { name, mime, data })
        })
        .collect()
}

pub fn upload(path: &Path) -> R<(String, String)> {
    let meta = std::fs::metadata(path)
        .map_err(|e| format!("imap: cannot read attachment {}: {e}", path.display()))?;
    if !meta.is_file() {
        return Err(format!("imap: attachment {} is not a file", path.display()));
    }
    if meta.len() > MAX_UPLOAD_BYTES {
        return Err(format!(
            "imap: attachment {} is {} bytes, over the 25 MB limit",
            path.display(),
            meta.len()
        ));
    }
    let abs = crate::platform::canonicalize(path)
        .map_err(|e| format!("imap: cannot resolve {}: {e}", path.display()))?;
    Ok((
        abs.to_string_lossy().into_owned(),
        super::super::composio::guess_mime(path).to_owned(),
    ))
}

/// Attachment files older than this are swept when a connector is constructed.
pub(super) const ATTACHMENT_MAX_AGE: Duration = Duration::from_secs(60 * 60);

/// All attachment temp files of this process live under one directory, so nothing but files is ever left behind.
fn attachment_dir() -> std::path::PathBuf {
    std::env::temp_dir().join(format!("scout-imap-{}", std::process::id()))
}

/// Best-effort: deletes entries of this process's attachment directory (and of the older shared
/// `scout-imap-attachments` directory) that were last modified more than `max_age` ago.
pub(super) fn sweep_attachment_dirs(max_age: Duration) {
    for dir in [
        attachment_dir(),
        std::env::temp_dir().join("scout-imap-attachments"),
    ] {
        let Ok(entries) = std::fs::read_dir(&dir) else {
            continue;
        };
        for e in entries.flatten() {
            let old = e
                .metadata()
                .and_then(|m| m.modified())
                .ok()
                .and_then(|t| t.elapsed().ok())
                .is_some_and(|age| age > max_age);
            if old {
                let p = e.path();
                let _ = if p.is_dir() {
                    std::fs::remove_dir_all(&p)
                } else {
                    std::fs::remove_file(&p)
                };
            }
        }
    }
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
    let safe: String = safe.chars().take(100).collect();
    let safe = if safe.is_empty() {
        "attachment".to_owned()
    } else {
        safe
    };
    let dir = attachment_dir();
    let mut db = std::fs::DirBuilder::new();
    db.recursive(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::DirBuilderExt;
        db.mode(0o700);
    }
    db.create(&dir)
        .map_err(|e| format!("imap: cannot create {}: {e}", dir.display()))?;
    let path = dir.join(format!(
        "{}-{safe}",
        &uuid::Uuid::new_v4().simple().to_string()[..16]
    ));
    let mut o = std::fs::OpenOptions::new();
    o.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        o.mode(0o600);
    }
    o.open(&path)
        .and_then(|mut f| f.write_all(data))
        .map_err(|e| format!("imap: cannot write {}: {e}", path.display()))?;
    Ok(path.to_string_lossy().into_owned())
}

// ------------------------------------------------------------------ session

impl<'a> Session<'a> {
    pub fn new(wire: &'a mut dyn Wire, email: &str, retry_delay: Duration) -> Self {
        Session {
            wire,
            email: email.to_owned(),
            retries: 6,
            retry_delay,
            boxes: None,
        }
    }

    fn boxes(&mut self) -> R<&Boxes> {
        if self.boxes.is_none() {
            let list = self.wire.list_mailboxes()?;
            let find = |attr: &str, label: &str| {
                list.iter().find(|m| m.has_attr(attr)).map(|m| m.name.clone()).ok_or_else(|| {
                    format!("imap: no mailbox with the {attr} special-use attribute ({label}); in Gmail settings, Labels tab, make sure it is shown in IMAP")
                })
            };
            self.boxes = Some(Boxes {
                all: find("\\All", "All Mail")?,
                drafts: find("\\Drafts", "Drafts")?,
                trash: find("\\Trash", "Trash")?,
                spam: list
                    .iter()
                    .find(|m| m.has_attr("\\Junk"))
                    .map(|m| m.name.clone()),
            });
        }
        Ok(self.boxes.as_ref().expect("set above"))
    }
    fn all(&mut self) -> R<String> {
        Ok(self.boxes()?.all.clone())
    }
    fn drafts(&mut self) -> R<String> {
        Ok(self.boxes()?.drafts.clone())
    }
    fn trash_box(&mut self) -> R<String> {
        Ok(self.boxes()?.trash.clone())
    }
    fn spam_box(&mut self) -> R<String> {
        self.boxes()?.spam.clone().ok_or_else(|| {
            "imap: no mailbox with the \\Junk special-use attribute (Spam); in Gmail settings, Labels tab, make sure it is shown in IMAP".to_owned()
        })
    }

    pub fn dispatch(&mut self, slug: &str, args: &Value) -> R<Value> {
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
                    "imap: {other} is not supported by the imap provider (gmail toolkit)"
                ))
            }
        };
        r.map_err(|e| {
            let e = if e.starts_with("imap:") { e } else { format!("imap: {slug}: {e}") };
            eprintln!(
                "{}",
                json!({"event": "connectors.failed", "op": slug, "provider": "imap", "account": self.email, "error": e})
            );
            e
        })
    }

    fn find(&mut self, mailbox: &str, id_hex: &str) -> R<Option<u32>> {
        let n = parse_hex_id(id_hex)?;
        Ok(self
            .wire
            .search(mailbox, &Search::MsgId(n))?
            .first()
            .copied())
    }
    fn meta_of(&mut self, mailbox: &str, uid: u32) -> R<Meta> {
        self.wire
            .fetch_meta(mailbox, &[uid], None)?
            .into_iter()
            .next()
            .ok_or_else(|| format!("imap: message UID {uid} vanished from {mailbox}"))
    }

    // -------------------------------------------------------------- reads

    fn fetch_emails(&mut self, args: &Value) -> R<Value> {
        let all = self.all()?;
        let query = args["query"].as_str().map(str::trim).unwrap_or("");
        let max = args["max_results"].as_u64().unwrap_or(100).clamp(1, 500) as usize;
        // A page token is `u<UID>`: the next page is every matching UID strictly below it. New mail (higher UIDs) therefore
        // never shifts a page and rows never repeat.
        let upper: Option<u32> = match args["page_token"].as_str().filter(|t| !t.is_empty()) {
            Some(t) => Some(
                t.strip_prefix('u')
                    .filter(|n| !n.is_empty() && n.bytes().all(|b| b.is_ascii_digit()))
                    .and_then(|n| n.parse().ok())
                    .ok_or_else(|| {
                        format!("imap: page_token {t:?} is not a token from this provider")
                    })?,
            ),
            None => None,
        };
        let mut uids = self.wire.search(
            &all,
            &if query.is_empty() {
                Search::All
            } else {
                Search::Raw(query.to_owned())
            },
        )?;
        uids.sort_unstable_by(|a, b| b.cmp(a));
        uids.dedup();
        if let Some(u) = upper {
            uids.retain(|x| *x < u);
        }
        let page: Vec<u32> = uids.iter().copied().take(max).collect();
        let mut metas = self.wire.fetch_meta(&all, &page, Some(PREVIEW_BYTES))?;
        metas.sort_by_key(|m| std::cmp::Reverse(m.uid));
        for uid in &page {
            if !metas.iter().any(|m| m.uid == *uid) {
                eprintln!(
                    "{}",
                    json!({"event": "imap.message_vanished", "op": "fetch_emails", "account": self.email, "uid": uid, "mailbox": all})
                );
            }
        }
        let mut messages = vec![];
        for m in &metas {
            let id = hex_id(m.msgid);
            // The message exists; with no preview bytes it simply has an empty snippet.
            let raw = m.body.as_deref().unwrap_or(&[]);
            let p = parse_mail(raw)
                .map_err(|e| format!("imap: cannot parse preview of message {id}: {e}"))?;
            messages.push(json!({
                "messageId": id, "id": id, "threadId": hex_id(m.thrid),
                "sender": mime::header(&p, "From"), "to": mime::header(&p, "To"), "subject": mime::header(&p, "Subject"),
                "snippet": mime::snippet_of(&p),
                "messageTimestamp": mime::rfc3339(m.internal_ms), "internalDate": m.internal_ms.to_string(),
                "labelIds": api_labels(m),
            }));
        }
        let mut out = json!({"messages": messages});
        if uids.len() > page.len() {
            if let Some(last) = page.last() {
                out["nextPageToken"] = json!(format!("u{last}"));
            }
        }
        Ok(out)
    }

    fn full_message(&mut self, mailbox: &str, meta: &Meta) -> R<Value> {
        let raw = self.wire.fetch_raw(mailbox, meta.uid)?;
        mime::message_json(meta, &api_labels(meta), &raw)
    }

    fn fetch_thread(&mut self, args: &Value) -> R<Value> {
        let tid_hex = req_str(args, "thread_id")?;
        let tid = parse_hex_id(tid_hex)?;
        let all = self.all()?;
        let uids = self.wire.search(&all, &Search::ThrId(tid))?;
        if uids.is_empty() {
            return Err(format!("imap: thread {tid_hex} not found in All Mail"));
        }
        let mut metas = self.wire.fetch_meta(&all, &uids, None)?;
        metas.sort_by_key(|m| (m.internal_ms, m.uid));
        let mut messages = vec![];
        for m in &metas {
            messages.push(self.full_message(&all, m)?);
        }
        Ok(json!({"messages": messages}))
    }

    fn fetch_message(&mut self, args: &Value) -> R<Value> {
        let id = req_str(args, "message_id")?;
        let all = self.all()?;
        let uid = self
            .find(&all, id)?
            .ok_or_else(|| format!("imap: message {id} not found in All Mail"))?;
        let meta = self.meta_of(&all, uid)?;
        self.full_message(&all, &meta)
    }

    fn get_attachment(&mut self, args: &Value) -> R<Value> {
        let id = req_str(args, "message_id")?;
        let att = req_str(args, "attachment_id")?;
        let all = self.all()?;
        let uid = self
            .find(&all, id)?
            .ok_or_else(|| format!("imap: message {id} not found in All Mail"))?;
        let raw = self.wire.fetch_raw(&all, uid)?;
        let f = mime::attachment_of(&raw, att)?;
        if f.data.len() > MAX_ATTACHMENT_BYTES {
            return Err(format!(
                "imap: attachment is {} bytes, over the {} MB limit",
                f.data.len(),
                MAX_ATTACHMENT_BYTES / 1024 / 1024
            ));
        }
        let path = private_temp_file(&f.name, &f.data)?;
        Ok(json!({"file": {"name": f.name, "mimetype": f.mime, "localPath": path}}))
    }

    // -------------------------------------------------------------- labels

    fn list_labels(&mut self) -> R<Value> {
        let mut labels: Vec<Value> = SYSTEM_LABELS
            .iter()
            .map(|(_, a)| json!({"id": a, "name": a, "type": "system"}))
            .collect();
        labels.push(json!({"id": "UNREAD", "name": "UNREAD", "type": "system"}));
        for m in self.wire.list_mailboxes()? {
            let system = m.attrs.iter().any(|a| a.eq_ignore_ascii_case("\\Noselect"))
                || m.name.eq_ignore_ascii_case("INBOX")
                || m.name.starts_with("[Gmail]")
                || m.name.starts_with("[Google Mail]")
                || [
                    "\\All",
                    "\\Drafts",
                    "\\Trash",
                    "\\Sent",
                    "\\Junk",
                    "\\Flagged",
                    "\\Important",
                ]
                .iter()
                .any(|a| m.has_attr(a));
            if !system {
                labels.push(json!({"id": m.name, "name": m.name, "type": "user"}));
            }
        }
        Ok(json!({"labels": labels}))
    }

    fn create_label(&mut self, args: &Value) -> R<Value> {
        let name = req_str(args, "label_name")?;
        self.wire.create_mailbox(name)?;
        Ok(json!({"id": name, "name": name}))
    }

    fn add_label(&mut self, args: &Value) -> R<Value> {
        let id = req_str(args, "message_id")?;
        let (add, remove) = (
            strs(&args["add_label_ids"]),
            strs(&args["remove_label_ids"]),
        );
        let all = self.all()?;
        let uid = self
            .find(&all, id)?
            .ok_or_else(|| format!("imap: message {id} not found in All Mail"))?;
        let (mut add_l, mut rm_l, mut mark_unread, mut mark_read) = (vec![], vec![], false, false);
        for a in &add {
            match label_op(a)? {
                LabelOp::Label(l) => add_l.push(l),
                LabelOp::Unread => mark_unread = true,
            }
        }
        for r in &remove {
            match label_op(r)? {
                LabelOp::Label(l) => rm_l.push(l),
                LabelOp::Unread => mark_read = true,
            }
        }
        // Removals and flag changes first, additions last: adding \Trash / \Spam takes the message out of All Mail, after which
        // the UID there is gone and any further STORE would fail.
        let mut steps: Vec<LabelStep> = vec![];
        if !rm_l.is_empty() {
            let l = rm_l.clone();
            let (all, d) = (all.clone(), format!("removed labels {rm_l:?}"));
            steps.push((
                d,
                Box::new(move |w| w.store_labels(&all, &[uid], false, &l)),
            ));
        }
        if mark_unread {
            let all = all.clone();
            steps.push((
                "marked unread".into(),
                Box::new(move |w| w.store_flags(&all, &[uid], false, &["\\Seen".into()])),
            ));
        }
        if mark_read {
            let all = all.clone();
            steps.push((
                "marked read".into(),
                Box::new(move |w| w.store_flags(&all, &[uid], true, &["\\Seen".into()])),
            ));
        }
        if !add_l.is_empty() {
            let l = add_l.clone();
            let (all, d) = (all.clone(), format!("added labels {add_l:?}"));
            steps.push((d, Box::new(move |w| w.store_labels(&all, &[uid], true, &l))));
        }
        let names: Vec<String> = steps.iter().map(|(n, _)| n.clone()).collect();
        let mut applied: Vec<String> = vec![];
        for (i, (name, step)) in steps.into_iter().enumerate() {
            if let Err(e) = step(&mut *self.wire) {
                let not_attempted = &names[i + 1..];
                return Err(format!(
                    "imap: message {id}: the label change was only partly applied. Applied: {}. Failed: {name} ({}). Not attempted: {}",
                    if applied.is_empty() { "nothing".into() } else { applied.join(", ") },
                    e.trim_start_matches("imap: "),
                    if not_attempted.is_empty() {
                        "nothing".into()
                    } else {
                        not_attempted.join(", ")
                    },
                ));
            }
            applied.push(name);
        }
        let Some(meta) = self.wire.fetch_meta(&all, &[uid], None)?.into_iter().next() else {
            // Trashed or spammed messages leave All Mail; prove they arrived in the mailbox they were sent to.
            let mut dests = vec![];
            if add.iter().any(|a| a == "TRASH") {
                dests.push(("TRASH", self.trash_box()?));
            }
            if add.iter().any(|a| a == "SPAM") {
                dests.push(("SPAM", self.spam_box()?));
            }
            if dests.is_empty() {
                return Err(format!(
                    "imap: message {id} left All Mail after the label change"
                ));
            }
            for (label, mailbox) in &dests {
                if self.find(mailbox, id)?.is_none() {
                    return Err(format!(
                        "imap: message {id} left All Mail after adding {label} but is not in {mailbox}; it was NOT moved there (applied: {})",
                        applied.join(", ")
                    ));
                }
            }
            return Ok(json!({"id": id, "labelIds": add}));
        };
        let now = api_labels(&meta);
        if let Some(missing) = add.iter().find(|a| !now.contains(a)) {
            return Err(format!(
                "imap: the server accepted the STORE but message {id} does not carry label {missing} afterwards (labels now: {now:?})"
            ));
        }
        if let Some(left) = remove.iter().find(|r| now.contains(r)) {
            return Err(format!(
                "imap: the server accepted the STORE but message {id} still carries label {left} afterwards (labels now: {now:?})"
            ));
        }
        Ok(json!({"id": id, "threadId": hex_id(meta.thrid), "labelIds": now}))
    }

    fn trash(&mut self, args: &Value) -> R<Value> {
        let id = req_str(args, "message_id")?;
        let (all, trash) = (self.all()?, self.trash_box()?);
        match self.find(&all, id)? {
            Some(uid) => {
                self.wire.copy(&all, uid, &trash)?;
                if self.find(&trash, id)?.is_none() {
                    eprintln!(
                        "{}",
                        json!({"event": "imap.strategy_failed", "op": "trash", "strategy": "COPY to Trash", "message": id})
                    );
                    self.wire
                        .store_labels(&all, &[uid], true, &["\\Trash".into()])?;
                    if self.find(&trash, id)?.is_none() {
                        return Err(format!(
                            "imap: message {id} is not in {trash} after both COPY and +X-GM-LABELS \\Trash; it was NOT trashed"
                        ));
                    }
                }
            }
            None if self.find(&trash, id)?.is_some() => {}
            None => return Err(format!("imap: message {id} not found in All Mail or Trash")),
        }
        Ok(json!({"id": id, "labelIds": ["TRASH"]}))
    }

    fn untrash(&mut self, args: &Value) -> R<Value> {
        let id = req_str(args, "message_id")?;
        let (all, trash) = (self.all()?, self.trash_box()?);
        match self.find(&trash, id)? {
            Some(uid) => {
                self.wire
                    .store_labels(&trash, &[uid], false, &["\\Trash".into()])?;
                if self.find(&all, id)?.is_none() {
                    eprintln!(
                        "{}",
                        json!({"event": "imap.strategy_failed", "op": "untrash", "strategy": "-X-GM-LABELS \\Trash", "message": id})
                    );
                    self.wire.copy(&trash, uid, &all)?;
                    if self.find(&all, id)?.is_none() {
                        return Err(format!(
                            "imap: message {id} is not in {all} after both -X-GM-LABELS \\Trash and COPY; it was NOT restored"
                        ));
                    }
                }
            }
            None if self.find(&all, id)?.is_some() => {}
            None => return Err(format!("imap: message {id} not found in Trash or All Mail")),
        }
        Ok(json!({"id": id, "labelIds": []}))
    }

    // -------------------------------------------------------------- compose

    /// Polls `mailbox` for the message with this Message-ID (Gmail indexes appended and submitted mail with a short delay).
    fn locate(&mut self, mailbox: &str, message_id: &str) -> R<Option<Meta>> {
        for attempt in 0..self.retries.max(1) {
            if attempt > 0 {
                std::thread::sleep(self.retry_delay);
            }
            // The mailbox state of this session predates the SMTP send / APPEND: force a fresh SELECT/EXAMINE every attempt.
            self.wire.invalidate_selection();
            if let Some(uid) = self
                .wire
                .search(mailbox, &Search::Raw(format!("rfc822msgid:{message_id}")))?
                .last()
                .copied()
            {
                return Ok(Some(self.meta_of(mailbox, uid)?));
            }
        }
        Ok(None)
    }

    /// Newest non-draft message of a thread with its raw bytes: what a reply answers.
    fn thread_tail(&mut self, thrid_hex: &str) -> R<(Meta, Vec<u8>)> {
        let all = self.all()?;
        let uids = self
            .wire
            .search(&all, &Search::ThrId(parse_hex_id(thrid_hex)?))?;
        let metas = self.wire.fetch_meta(&all, &uids, None)?;
        let tail = metas
            .into_iter()
            .filter(|m| {
                !m.flags.iter().any(|f| f.eq_ignore_ascii_case("\\Draft"))
                    && !m.labels.iter().any(|l| l.eq_ignore_ascii_case("\\Draft"))
            })
            .max_by_key(|m| (m.internal_ms, m.uid))
            .ok_or_else(|| format!("imap: thread {thrid_hex} has no message to reply to"))?;
        let raw = self.wire.fetch_raw(&all, tail.uid)?;
        Ok((tail, raw))
    }

    fn recipients_of(args: &Value) -> (Vec<String>, Vec<String>, Vec<String>) {
        let mut to = strs(&args["recipient_email"]);
        to.extend(strs(&args["extra_recipients"]));
        to.extend(strs(&args["recipients"]));
        (to, strs(&args["cc"]), strs(&args["bcc"]))
    }

    /// Reply headers from the tail of a thread: `(In-Reply-To, References, subject, default recipients)`.
    fn reply_headers(&mut self, thrid_hex: &str) -> R<(String, String, String, Vec<String>)> {
        let (_, raw) = self.thread_tail(thrid_hex)?;
        let p = parse_mail(&raw)
            .map_err(|e| format!("imap: cannot parse the message being answered: {e}"))?;
        let mid = bracket(&mime::header(&p, "Message-ID"));
        if mid == "<>" {
            return Err(format!(
                "imap: the newest message of thread {thrid_hex} has no Message-ID header, cannot thread a reply"
            ));
        }
        let refs = mime::header(&p, "References");
        let references = if refs.trim().is_empty() {
            mid.clone()
        } else {
            format!("{} {mid}", refs.trim())
        };
        let reply_to = addr_only(&mime::header(&p, "Reply-To"));
        let from = addr_only(&mime::header(&p, "From"));
        let me = self.email.to_ascii_lowercase();
        let default_to = if !reply_to.is_empty() {
            reply_to
        } else if from.iter().any(|a| a.to_ascii_lowercase() == me) {
            addr_only(&mime::header(&p, "To"))
        } else {
            from
        };
        Ok((
            mid,
            references,
            re_subject(&mime::header(&p, "Subject")),
            default_to,
        ))
    }

    fn submit(&mut self, built: &compose::Built) -> R<Value> {
        self.wire
            .send(&self.email.clone(), &built.recipients, &built.raw)?;
        let all = self.all()?;
        match self.locate(&all, &built.message_id)? {
            Some(m) => Ok(json!({"id": hex_id(m.msgid), "threadId": hex_id(m.thrid), "labelIds": api_labels(&m)})),
            None => Err(format!(
                "imap: the message WAS sent (SMTP accepted it for {}) but it could not be located in All Mail afterwards (Message-ID <{}>); do not send it again",
                built.recipients.join(", "),
                built.message_id
            )),
        }
    }

    fn send_email(&mut self, args: &Value) -> R<Value> {
        let (to, cc, bcc) = Self::recipients_of(args);
        if to.is_empty() && cc.is_empty() && bcc.is_empty() {
            return Err("imap: no recipient given".into());
        }
        let d = Draft {
            from: self.email.clone(),
            to,
            cc,
            bcc,
            subject: args["subject"].as_str().unwrap_or("").to_owned(),
            body: args["body"].as_str().unwrap_or("").to_owned(),
            is_html: args["is_html"].as_bool().unwrap_or(false),
            in_reply_to: None,
            references: None,
            attachments: load_attachments(&args["attachment"])?,
        };
        let built = compose::build(&d, false)?;
        self.submit(&built)
    }

    fn reply(&mut self, args: &Value) -> R<Value> {
        let tid = req_str(args, "thread_id")?;
        let (in_reply_to, references, subject, default_to) = self.reply_headers(tid)?;
        let (mut to, cc, bcc) = Self::recipients_of(args);
        if to.is_empty() {
            to = default_to;
        }
        if to.is_empty() && cc.is_empty() && bcc.is_empty() {
            return Err(format!(
                "imap: no recipient given and thread {tid} has no sender to answer"
            ));
        }
        let d = Draft {
            from: self.email.clone(),
            to,
            cc,
            bcc,
            subject,
            body: args["message_body"]
                .as_str()
                .or_else(|| args["body"].as_str())
                .unwrap_or("")
                .to_owned(),
            is_html: args["is_html"].as_bool().unwrap_or(false),
            in_reply_to: Some(in_reply_to),
            references: Some(references),
            attachments: load_attachments(&args["attachment"])?,
        };
        let built = compose::build(&d, false)?;
        self.submit(&built)
    }

    fn forward(&mut self, args: &Value) -> R<Value> {
        let id = req_str(args, "message_id")?;
        let (to, cc, bcc) = Self::recipients_of(args);
        if to.is_empty() {
            return Err("imap: a forward needs at least one recipient".into());
        }
        let all = self.all()?;
        let uid = self
            .find(&all, id)?
            .ok_or_else(|| format!("imap: message {id} not found in All Mail"))?;
        let raw = self.wire.fetch_raw(&all, uid)?;
        let p = parse_mail(&raw).map_err(|e| format!("imap: cannot parse message {id}: {e}"))?;
        let (text, html) = mime::bodies(&raw)?;
        let extra = args["additional_text"]
            .as_str()
            .unwrap_or("")
            .trim()
            .to_owned();
        let head = [
            ("From", mime::header(&p, "From")),
            ("Date", mime::header(&p, "Date")),
            ("Subject", mime::header(&p, "Subject")),
            ("To", mime::header(&p, "To")),
        ];
        let (body, is_html) = match (text, html) {
            (Some(t), _) => {
                let hdr: String = head.iter().map(|(k, v)| format!("{k}: {v}\r\n")).collect();
                (
                    format!(
                        "{}---------- Forwarded message ---------\r\n{hdr}\r\n{t}",
                        if extra.is_empty() {
                            String::new()
                        } else {
                            format!("{extra}\r\n\r\n")
                        }
                    ),
                    false,
                )
            }
            (None, Some(h)) => {
                let esc = |s: &str| {
                    s.replace('&', "&amp;")
                        .replace('<', "&lt;")
                        .replace('>', "&gt;")
                };
                let hdr: String = head
                    .iter()
                    .map(|(k, v)| format!("{k}: {}<br>", esc(v)))
                    .collect();
                (
                    format!(
                        "{}---------- Forwarded message ---------<br>{hdr}<br>{h}",
                        if extra.is_empty() {
                            String::new()
                        } else {
                            format!("<div>{}</div><br>", esc(&extra).replace('\n', "<br>"))
                        }
                    ),
                    true,
                )
            }
            (None, None) => (
                format!("{extra}\r\n\r\n---------- Forwarded message ---------\r\n(no text body)"),
                false,
            ),
        };
        let attachments = mime::all_attachments(&raw)?
            .into_iter()
            .map(|f| Attach {
                name: f.name,
                mime: f.mime,
                data: f.data,
            })
            .collect();
        let d = Draft {
            from: self.email.clone(),
            to,
            cc,
            bcc,
            subject: fwd_subject(&mime::header(&p, "Subject")),
            body,
            is_html,
            in_reply_to: None,
            references: None,
            attachments,
        };
        let built = compose::build(&d, false)?;
        self.submit(&built)
    }

    fn create_draft(&mut self, args: &Value) -> R<Value> {
        let (to, cc, bcc) = Self::recipients_of(args);
        let mut d = Draft {
            from: self.email.clone(),
            to,
            cc,
            bcc,
            subject: args["subject"].as_str().unwrap_or("").to_owned(),
            body: args["body"].as_str().unwrap_or("").to_owned(),
            is_html: args["is_html"].as_bool().unwrap_or(false),
            in_reply_to: None,
            references: None,
            attachments: load_attachments(&args["attachment"])?,
        };
        if let Some(tid) = args["thread_id"]
            .as_str()
            .map(str::trim)
            .filter(|t| !t.is_empty())
        {
            let (in_reply_to, references, subject, default_to) = self.reply_headers(tid)?;
            d.in_reply_to = Some(in_reply_to);
            d.references = Some(references);
            if d.subject.trim().is_empty() {
                d.subject = subject;
            }
            if d.to.is_empty() {
                d.to = default_to;
            }
        }
        let built = compose::build(&d, true)?;
        let drafts = self.drafts()?;
        self.wire.append(&drafts, &["\\Draft".into()], &built.raw)?;
        let m = self.locate(&drafts, &built.message_id)?.ok_or_else(|| {
            format!(
                "imap: the draft was appended to {drafts} but could not be located afterwards (Message-ID <{}>)",
                built.message_id
            )
        })?;
        let id = hex_id(m.msgid);
        Ok(json!({"id": id, "threadId": hex_id(m.thrid), "message": {"id": id}}))
    }

    fn delete_draft(&mut self, args: &Value) -> R<Value> {
        let id = req_str(args, "draft_id")?;
        let drafts = self.drafts()?;
        let uid = self
            .find(&drafts, id)?
            .ok_or_else(|| format!("imap: draft {id} not found in {drafts}"))?;
        self.wire.delete(&drafts, uid)?;
        self.wire.invalidate_selection();
        if self.find(&drafts, id)?.is_some() {
            return Err(format!(
                "imap: draft {id} is still in {drafts} after delete + expunge"
            ));
        }
        // Gmail keeps a copy of a deleted draft in All Mail unless it was removed for good: it must end up in Trash or nowhere.
        let all = self.all()?;
        if let Some(uid) = self.find(&all, id)? {
            let trash = self.trash_box()?;
            eprintln!(
                "{}",
                json!({"event": "imap.draft_left_in_all_mail", "op": "delete_draft", "account": self.email, "message": id})
            );
            self.wire.copy(&all, uid, &trash)?;
            self.wire.invalidate_selection();
            if self.find(&trash, id)?.is_none() || self.find(&all, id)?.is_some() {
                return Err(format!(
                    "imap: draft {id} was deleted from {drafts} but a copy is still in {all} and moving it to {trash} did not work; it still exists outside Trash"
                ));
            }
        }
        Ok(json!({"id": id}))
    }
}
