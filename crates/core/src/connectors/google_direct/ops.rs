//! The `GMAIL_*` slugs of `scout_mail.rs` on the Gmail REST API (`https://gmail.googleapis.com/gmail/v1/users/me/...`), through
//! `GoogleClient` (token refresh, one 401 retry, loud HTTP errors). Errors here are plain text; `dispatch`'s caller adds the
//! `google: <slug>:` prefix. Message ids and attachment ids are percent-encoded into paths.
use crate::connectors::gmail_imap::{
    compose::{self, Attach, Draft},
    mime,
};
use crate::google::{
    gmail::util::{b64url_decode, enc, fetch_all, guess_mime},
    Body, GoogleClient, GoogleError, HttpMethod,
};
use crate::scout_mail::{header, parse_addresses};
use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine};
use serde_json::{json, Value};
use std::path::Path;

pub type R<T> = Result<T, String>;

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

const MAX_ATTACHMENT_BYTES: usize = 100 * 1024 * 1024;
pub const MAX_UPLOAD_BYTES: u64 = 25 * 1024 * 1024;

pub struct Api<'a> {
    pub client: &'a GoogleClient,
    pub email: &'a str,
}

// ------------------------------------------------------------------ helpers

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
        .ok_or_else(|| format!("missing argument {field}"))
}
fn unprefix(e: String) -> String {
    e.strip_prefix("imap: ").map(str::to_owned).unwrap_or(e)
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
    format!(
        "<{}>",
        id.trim().trim_start_matches('<').trim_end_matches('>')
    )
}
fn addr_only(list: &str) -> Vec<String> {
    parse_addresses(list)
        .iter()
        .filter_map(|a| a["email"].as_str().map(str::to_owned))
        .collect()
}
/// Gmail's `snippet` carries HTML entities (`&#39;`, `&amp;`); the pipeline wants plain text.
fn unescape(s: &str) -> String {
    if !s.contains('&') {
        return s.to_owned();
    }
    let mut out = String::with_capacity(s.len());
    let mut rest = s;
    while let Some(i) = rest.find('&') {
        out.push_str(&rest[..i]);
        rest = &rest[i..];
        let decoded = rest.find(';').filter(|e| *e <= 8).and_then(|e| {
            let name = &rest[1..e];
            let ch = match name {
                "amp" => Some('&'),
                "lt" => Some('<'),
                "gt" => Some('>'),
                "quot" => Some('"'),
                "apos" => Some('\''),
                n if n.starts_with("#x") || n.starts_with("#X") => u32::from_str_radix(&n[2..], 16)
                    .ok()
                    .and_then(char::from_u32),
                n if n.starts_with('#') => n[1..].parse::<u32>().ok().and_then(char::from_u32),
                _ => None,
            };
            ch.map(|c| (c, e + 1))
        });
        match decoded {
            Some((c, len)) => {
                out.push(c);
                rest = &rest[len..];
            }
            None => {
                out.push('&');
                rest = &rest[1..];
            }
        }
    }
    out.push_str(rest);
    out
}

/// `{name, mimetype, s3key}` entries (as produced by `upload_file`; `s3key` is an absolute local path) -> bytes.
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
                    format!("attachment {} has no local file path (s3key)", a["name"])
                })?;
            let data = std::fs::read(path)
                .map_err(|e| format!("cannot read attachment {path}: {e} (nothing was sent)"))?;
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

/// Local-path convention shared with the imap provider: the "upload" is the canonical absolute path.
pub fn upload(path: &Path) -> R<(String, String)> {
    let meta = std::fs::metadata(path)
        .map_err(|e| format!("google: cannot read attachment {}: {e}", path.display()))?;
    if !meta.is_file() {
        return Err(format!(
            "google: attachment {} is not a file",
            path.display()
        ));
    }
    if meta.len() > MAX_UPLOAD_BYTES {
        return Err(format!(
            "google: attachment {} is {} bytes, over the 25 MB limit",
            path.display(),
            meta.len()
        ));
    }
    let abs = crate::platform::canonicalize(path)
        .map_err(|e| format!("google: cannot resolve {}: {e}", path.display()))?;
    Ok((
        abs.to_string_lossy().into_owned(),
        crate::connectors::composio::guess_mime(path).to_owned(),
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
    let safe: String = safe
        .trim()
        .trim_start_matches('.')
        .chars()
        .take(120)
        .collect();
    let safe = if safe.is_empty() {
        "attachment".to_owned()
    } else {
        safe
    };
    let dir = std::env::temp_dir()
        .join("scout-google-attachments")
        .join(uuid::Uuid::new_v4().simple().to_string());
    let mut db = std::fs::DirBuilder::new();
    db.recursive(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::DirBuilderExt;
        db.mode(0o700);
    }
    db.create(&dir)
        .map_err(|e| format!("cannot create {}: {e}", dir.display()))?;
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
        .map_err(|e| format!("cannot write {}: {e}", path.display()))?;
    Ok(path.to_string_lossy().into_owned())
}

struct ReplyCtx {
    in_reply_to: String,
    references: String,
    subject: String,
    default_to: Vec<String>,
}

// ------------------------------------------------------------------ requests

impl Api<'_> {
    fn url(&self, path: &str) -> String {
        format!("{}/users/me/{path}", self.client.endpoints().gmail_api)
    }

    /// 401 (after the client's own refresh and retry) and a revoked grant both say plainly that the account must be reconnected.
    fn http_err(&self, e: GoogleError) -> String {
        let reauth = e.status == Some(401) && !e.message.contains("reconnect");
        if reauth {
            format!(
                "{} Google account {} needs to be reconnected (Google rejected its access). Reconnect it in Settings → Connected accounts.",
                e.message, self.email
            )
        } else {
            e.message
        }
    }

    fn call(
        &self,
        method: HttpMethod,
        path: &str,
        query: &[(&str, &str)],
        body: Body,
        media: bool,
    ) -> R<Value> {
        let client = if media {
            self.client.media()
        } else {
            self.client.clone()
        };
        let resp = client
            .request_full(method, &self.url(path), query, body)
            .map_err(|e| self.http_err(e))?;
        if resp.body.iter().all(u8::is_ascii_whitespace) {
            return Ok(Value::Null);
        }
        serde_json::from_slice(&resp.body).map_err(|e| {
            format!(
                "Google returned a non-JSON reply (account {}, {} {path}): {e}",
                self.email,
                method.as_str()
            )
        })
    }
    fn get(&self, path: &str, query: &[(&str, &str)]) -> R<Value> {
        self.call(HttpMethod::Get, path, query, Body::None, false)
    }
    fn post(&self, path: &str, body: Value, media: bool) -> R<Value> {
        self.call(HttpMethod::Post, path, &[], Body::Json(body), media)
    }

    pub fn dispatch(&self, slug: &str, args: &Value) -> R<Value> {
        match slug {
            "GMAIL_FETCH_EMAILS" => self.fetch_emails(args),
            "GMAIL_FETCH_MESSAGE_BY_THREAD_ID" => self.fetch_thread(args),
            "GMAIL_FETCH_MESSAGE_BY_MESSAGE_ID" => self.fetch_message(args),
            "GMAIL_ADD_LABEL_TO_EMAIL" => self.add_label(args),
            "GMAIL_MOVE_TO_TRASH" => self.trash(args, true),
            "GMAIL_UNTRASH_MESSAGE" => self.trash(args, false),
            "GMAIL_LIST_LABELS" => self.list_labels(),
            "GMAIL_CREATE_LABEL" => self.create_label(args),
            "GMAIL_CREATE_EMAIL_DRAFT" => self.create_draft(args),
            "GMAIL_DELETE_DRAFT" => self.delete_draft(args),
            "GMAIL_GET_ATTACHMENT" => self.get_attachment(args),
            "GMAIL_SEND_EMAIL" => self.send_email(args),
            "GMAIL_REPLY_TO_THREAD" => self.reply(args),
            "GMAIL_FORWARD_MESSAGE" => self.forward(args),
            other => Err(format!(
                "{other} is not supported by the google provider (gmail toolkit)"
            )),
        }
    }

    // -------------------------------------------------------------- reads

    /// 1 `messages.list` + 1 `messages.get` (format=metadata) per listed message, 8 at a time: N messages cost N + 1 HTTP calls.
    fn fetch_emails(&self, args: &Value) -> R<Value> {
        let max = args["max_results"]
            .as_u64()
            .unwrap_or(100)
            .clamp(1, 500)
            .to_string();
        let mut query: Vec<(&str, &str)> = vec![("maxResults", &max)];
        if let Some(q) = args["query"]
            .as_str()
            .map(str::trim)
            .filter(|q| !q.is_empty())
        {
            query.push(("q", q));
        }
        if let Some(t) = args["page_token"].as_str().filter(|t| !t.is_empty()) {
            query.push(("pageToken", t));
        }
        let list = self.get("messages", &query)?;
        let ids: Vec<String> = list["messages"]
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(|m| m["id"].as_str().map(str::to_owned))
            .collect();
        let messages = fetch_all(&ids, |id| self.message_row(id))?;
        let mut out = json!({"messages": messages});
        if let Some(t) = list["nextPageToken"].as_str().filter(|t| !t.is_empty()) {
            out["nextPageToken"] = json!(t);
        }
        Ok(out)
    }

    fn message_row(&self, id: &str) -> R<Value> {
        let q = [
            ("format", "metadata"),
            ("metadataHeaders", "From"),
            ("metadataHeaders", "To"),
            ("metadataHeaders", "Subject"),
            ("metadataHeaders", "Date"),
        ];
        let m = self.get(&format!("messages/{}", enc(id)), &q)?;
        let headers: Vec<Value> = m["payload"]["headers"]
            .as_array()
            .cloned()
            .unwrap_or_default();
        let h = |n: &str| header(&headers, n).unwrap_or("").to_owned();
        let mid = m["id"]
            .as_str()
            .ok_or_else(|| format!("messages.get returned no id for {id}"))?;
        let ms: i64 = m["internalDate"]
            .as_str()
            .and_then(|s| s.parse().ok())
            .unwrap_or(0);
        Ok(json!({
            "messageId": mid, "id": mid, "threadId": m["threadId"].as_str().unwrap_or(mid),
            "sender": h("From"), "to": h("To"), "subject": h("Subject"),
            "snippet": unescape(m["snippet"].as_str().unwrap_or("")),
            "messageTimestamp": mime::rfc3339(ms), "internalDate": m["internalDate"].as_str().unwrap_or("0"),
            "labelIds": m["labelIds"].clone(),
        }))
    }

    fn fetch_thread(&self, args: &Value) -> R<Value> {
        let tid = req_str(args, "thread_id")?;
        let mut t = self.get(&format!("threads/{}", enc(tid)), &[("format", "full")])?;
        let Some(messages) = t["messages"].as_array_mut() else {
            return Err(format!("threads.get returned no messages list for {tid}"));
        };
        // `scout_mail::create_draft` reads a top-level `subject` of the first message (the shape the hosted provider returns).
        for m in messages {
            let subject = header(
                m["payload"]["headers"]
                    .as_array()
                    .map(Vec::as_slice)
                    .unwrap_or(&[]),
                "Subject",
            )
            .map(str::to_owned);
            if let (Some(s), Some(obj)) = (subject, m.as_object_mut()) {
                obj.insert("subject".into(), json!(s));
            }
        }
        Ok(t)
    }

    fn fetch_message(&self, args: &Value) -> R<Value> {
        let id = req_str(args, "message_id")?;
        let format = match args["format"].as_str() {
            Some(f @ ("full" | "metadata" | "minimal")) => f,
            None => "full",
            Some(other) => {
                return Err(format!(
                    "format {other:?} is not supported (full, metadata, minimal)"
                ))
            }
        };
        self.get(&format!("messages/{}", enc(id)), &[("format", format)])
    }

    fn get_attachment(&self, args: &Value) -> R<Value> {
        let (mid, aid) = (
            req_str(args, "message_id")?,
            req_str(args, "attachment_id")?,
        );
        let name = args["file_name"]
            .as_str()
            .filter(|n| !n.trim().is_empty())
            .unwrap_or("attachment");
        let v = self.call(
            HttpMethod::Get,
            &format!("messages/{}/attachments/{}", enc(mid), enc(aid)),
            &[],
            Body::None,
            true,
        )?;
        let data = v["data"]
            .as_str()
            .ok_or_else(|| format!("attachments.get returned no data for {aid}"))?;
        let bytes = b64url_decode(data)?;
        if bytes.len() > MAX_ATTACHMENT_BYTES {
            return Err(format!(
                "attachment is {} bytes, over the {} MB limit",
                bytes.len(),
                MAX_ATTACHMENT_BYTES / 1024 / 1024
            ));
        }
        let path = private_temp_file(name, &bytes)?;
        Ok(json!({"file": {"name": name, "mimetype": guess_mime(name), "localPath": path}}))
    }

    // -------------------------------------------------------------- labels

    fn list_labels(&self) -> R<Value> {
        let v = self.get("labels", &[])?;
        if !v["labels"].is_array() {
            return Err("labels.list returned no labels list".into());
        }
        Ok(v)
    }

    fn create_label(&self, args: &Value) -> R<Value> {
        let name = req_str(args, "label_name")?;
        let v = self.post(
            "labels",
            json!({"name": name, "labelListVisibility": "labelShow", "messageListVisibility": "show"}),
            false,
        )?;
        if v["id"].as_str().is_none() {
            return Err(format!("labels.create returned no label id for {name:?}"));
        }
        Ok(v)
    }

    fn add_label(&self, args: &Value) -> R<Value> {
        let id = req_str(args, "message_id")?;
        let (add, remove) = (
            strs(&args["add_label_ids"]),
            strs(&args["remove_label_ids"]),
        );
        let v = self.post(
            &format!("messages/{}/modify", enc(id)),
            json!({"addLabelIds": add, "removeLabelIds": remove}),
            false,
        )?;
        if let Some(now) = v["labelIds"].as_array() {
            let has = |l: &String| now.iter().any(|x| x.as_str() == Some(l.as_str()));
            if let Some(m) = add.iter().find(|a| !has(a)) {
                return Err(format!(
                    "Google accepted the change but message {id} does not carry label {m} afterwards (labels now: {now:?})"
                ));
            }
            if let Some(m) = remove.iter().find(|r| has(r)) {
                return Err(format!(
                    "Google accepted the change but message {id} still carries label {m} afterwards (labels now: {now:?})"
                ));
            }
        }
        Ok(v)
    }

    fn trash(&self, args: &Value, to_trash: bool) -> R<Value> {
        let id = req_str(args, "message_id")?;
        let v = self.call(
            HttpMethod::Post,
            &format!(
                "messages/{}/{}",
                enc(id),
                if to_trash { "trash" } else { "untrash" }
            ),
            &[],
            Body::None,
            false,
        )?;
        let in_trash = v["labelIds"]
            .as_array()
            .map(|l| l.iter().any(|x| x.as_str() == Some("TRASH")));
        if in_trash.is_some_and(|t| t != to_trash) {
            return Err(format!(
                "Google accepted the request but message {id} {} afterwards",
                if to_trash {
                    "is not in Trash"
                } else {
                    "is still in Trash"
                }
            ));
        }
        Ok(v)
    }

    // -------------------------------------------------------------- compose

    fn recipients_of(args: &Value) -> (Vec<String>, Vec<String>, Vec<String>) {
        let mut to = strs(&args["recipient_email"]);
        to.extend(strs(&args["extra_recipients"]));
        to.extend(strs(&args["recipients"]));
        (to, strs(&args["cc"]), strs(&args["bcc"]))
    }

    /// Reply headers from the newest non-draft message of a thread (`threads.get`, format=metadata).
    fn reply_ctx(&self, tid: &str) -> R<ReplyCtx> {
        let q = [
            ("format", "metadata"),
            ("metadataHeaders", "Message-ID"),
            ("metadataHeaders", "References"),
            ("metadataHeaders", "Reply-To"),
            ("metadataHeaders", "From"),
            ("metadataHeaders", "To"),
            ("metadataHeaders", "Subject"),
        ];
        let t = self.get(&format!("threads/{}", enc(tid)), &q)?;
        let tail = t["messages"]
            .as_array()
            .into_iter()
            .flatten()
            .filter(|m| {
                !m["labelIds"]
                    .as_array()
                    .is_some_and(|l| l.iter().any(|x| x.as_str() == Some("DRAFT")))
            })
            .max_by_key(|m| {
                m["internalDate"]
                    .as_str()
                    .and_then(|s| s.parse::<u64>().ok())
                    .unwrap_or(0)
            })
            .ok_or_else(|| format!("thread {tid} has no message to reply to"))?;
        let headers: Vec<Value> = tail["payload"]["headers"]
            .as_array()
            .cloned()
            .unwrap_or_default();
        let h = |n: &str| header(&headers, n).unwrap_or("").to_owned();
        let mid = bracket(&h("Message-ID"));
        if mid == "<>" {
            return Err(format!("the newest message of thread {tid} has no Message-ID header, cannot thread a reply"));
        }
        let refs = h("References");
        let references = if refs.trim().is_empty() {
            mid.clone()
        } else {
            format!("{} {mid}", refs.trim())
        };
        let (reply_to, from) = (addr_only(&h("Reply-To")), addr_only(&h("From")));
        let me = self.email.to_ascii_lowercase();
        let default_to = if !reply_to.is_empty() {
            reply_to
        } else if from.iter().any(|a| a.to_ascii_lowercase() == me) {
            addr_only(&h("To"))
        } else {
            from
        };
        Ok(ReplyCtx {
            in_reply_to: mid,
            references,
            subject: re_subject(&h("Subject")),
            default_to,
        })
    }

    fn encode(d: &Draft, keep_bcc: bool) -> R<String> {
        // Gmail reads recipients (Bcc included) from the message headers, so Bcc must stay in the raw message; Gmail does not
        // deliver the header to the other recipients.
        let built = compose::build(d, keep_bcc).map_err(unprefix)?;
        Ok(URL_SAFE_NO_PAD.encode(built.raw))
    }

    fn draft(
        &self,
        to: Vec<String>,
        cc: Vec<String>,
        bcc: Vec<String>,
        subject: String,
        args: &Value,
        attachments: Vec<Attach>,
    ) -> Draft {
        Draft {
            from: self.email.to_owned(),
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
            in_reply_to: None,
            references: None,
            attachments,
        }
    }

    fn sent(&self, v: Value) -> R<Value> {
        if v["id"].as_str().is_none() {
            return Err(format!("messages.send returned no message id: {v}"));
        }
        Ok(v)
    }

    fn send_email(&self, args: &Value) -> R<Value> {
        let (to, cc, bcc) = Self::recipients_of(args);
        if to.is_empty() && cc.is_empty() && bcc.is_empty() {
            return Err("no recipient given".into());
        }
        let subject = args["subject"].as_str().unwrap_or("").to_owned();
        let d = self.draft(
            to,
            cc,
            bcc,
            subject,
            args,
            load_attachments(&args["attachment"])?,
        );
        let raw = Self::encode(&d, true)?;
        let v = self.post("messages/send", json!({"raw": raw}), true)?;
        self.sent(v)
    }

    fn reply(&self, args: &Value) -> R<Value> {
        let tid = req_str(args, "thread_id")?;
        let rc = self.reply_ctx(tid)?;
        let (mut to, cc, bcc) = Self::recipients_of(args);
        if to.is_empty() {
            to = rc.default_to.clone();
        }
        if to.is_empty() && cc.is_empty() && bcc.is_empty() {
            return Err(format!(
                "no recipient given and thread {tid} has no sender to answer"
            ));
        }
        let mut d = self.draft(
            to,
            cc,
            bcc,
            rc.subject,
            args,
            load_attachments(&args["attachment"])?,
        );
        d.in_reply_to = Some(rc.in_reply_to);
        d.references = Some(rc.references);
        let raw = Self::encode(&d, true)?;
        let v = self.post("messages/send", json!({"raw": raw, "threadId": tid}), true)?;
        self.sent(v)
    }

    fn forward(&self, args: &Value) -> R<Value> {
        let id = req_str(args, "message_id")?;
        let (to, cc, bcc) = Self::recipients_of(args);
        if to.is_empty() {
            return Err("a forward needs at least one recipient".into());
        }
        let m = self.call(
            HttpMethod::Get,
            &format!("messages/{}", enc(id)),
            &[("format", "raw")],
            Body::None,
            true,
        )?;
        let raw = b64url_decode(
            m["raw"]
                .as_str()
                .ok_or_else(|| format!("messages.get returned no raw message for {id}"))?,
        )?;
        let p =
            mailparse::parse_mail(&raw).map_err(|e| format!("cannot parse message {id}: {e}"))?;
        let (text, html) = mime::bodies(&raw).map_err(unprefix)?;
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
                let lead = if extra.is_empty() {
                    String::new()
                } else {
                    format!("<div>{}</div><br>", esc(&extra).replace('\n', "<br>"))
                };
                (
                    format!("{lead}---------- Forwarded message ---------<br>{hdr}<br>{h}"),
                    true,
                )
            }
            (None, None) => (
                format!("{extra}\r\n\r\n---------- Forwarded message ---------\r\n(no text body)"),
                false,
            ),
        };
        let attachments = mime::all_attachments(&raw)
            .map_err(unprefix)?
            .into_iter()
            .map(|f| Attach {
                name: f.name,
                mime: f.mime,
                data: f.data,
            })
            .collect();
        let d = Draft {
            from: self.email.to_owned(),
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
        let v = self.post(
            "messages/send",
            json!({"raw": Self::encode(&d, true)?}),
            true,
        )?;
        self.sent(v)
    }

    fn create_draft(&self, args: &Value) -> R<Value> {
        let (to, cc, bcc) = Self::recipients_of(args);
        let subject = args["subject"].as_str().unwrap_or("").to_owned();
        let mut d = self.draft(
            to,
            cc,
            bcc,
            subject,
            args,
            load_attachments(&args["attachment"])?,
        );
        let tid = args["thread_id"]
            .as_str()
            .map(str::trim)
            .filter(|t| !t.is_empty());
        if let Some(tid) = tid {
            let rc = self.reply_ctx(tid)?;
            d.in_reply_to = Some(rc.in_reply_to);
            d.references = Some(rc.references);
            if d.subject.trim().is_empty() || d.subject.trim() == "Re:" {
                d.subject = rc.subject;
            }
            if d.to.is_empty() {
                d.to = rc.default_to;
            }
        }
        let raw = Self::encode(&d, true)?;
        let mut message = json!({"raw": raw});
        if let Some(t) = tid {
            message["threadId"] = json!(t);
        }
        let v = self.post("drafts", json!({"message": message}), true)?;
        if v["id"].as_str().is_none() {
            return Err(format!("drafts.create returned no draft id: {v}"));
        }
        Ok(v)
    }

    fn delete_draft(&self, args: &Value) -> R<Value> {
        let id = req_str(args, "draft_id")?;
        self.call(
            HttpMethod::Delete,
            &format!("drafts/{}", enc(id)),
            &[],
            Body::None,
            false,
        )?;
        Ok(json!({"id": id}))
    }
}
