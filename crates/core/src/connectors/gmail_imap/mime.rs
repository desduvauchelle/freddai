//! RFC 822 / MIME -> the Gmail-API-like JSON that `scout_mail::parse_message` reads, snippets, and attachment lookup.
use super::wire::*;
use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine};
use mailparse::{parse_mail, DispositionType, MailHeaderMap, ParsedMail};
use serde_json::{json, Value};

pub fn b64url(data: &[u8]) -> String {
    URL_SAFE_NO_PAD.encode(data)
}

pub fn rfc3339(ms: i64) -> String {
    chrono::DateTime::from_timestamp_millis(ms)
        .map(|d| d.to_rfc3339_opts(chrono::SecondsFormat::Secs, true))
        .unwrap_or_default()
}

fn decode_words(raw: &str) -> String {
    let line = format!("X: {raw}");
    mailparse::parse_header(line.as_bytes())
        .map(|(h, _)| h.get_value())
        .unwrap_or_else(|_| raw.to_owned())
}

fn filename_of(p: &ParsedMail) -> Option<String> {
    let disp = p.get_content_disposition();
    disp.params
        .get("filename")
        .or_else(|| p.ctype.params.get("name"))
        .map(|n| decode_words(n))
        .filter(|n| !n.trim().is_empty())
}

fn is_multipart(p: &ParsedMail, mime: &str) -> bool {
    mime.starts_with("multipart/") && !p.subparts.is_empty()
}

fn is_text_body(p: &ParsedMail, mime: &str, filename: &Option<String>) -> bool {
    (mime == "text/plain" || mime == "text/html")
        && filename.is_none()
        && p.get_content_disposition().disposition != DispositionType::Attachment
}

fn default_name(mime: &str) -> &'static str {
    match mime {
        "message/rfc822" => "message.eml",
        "text/calendar" => "invite.ics",
        _ => "attachment",
    }
}

/// Decoded text of a text part. A part whose charset or encoding cannot be decoded is read lossily and the event is logged.
fn body_text(p: &ParsedMail, path: &str) -> String {
    match p.get_body() {
        Ok(t) => t,
        Err(e) => {
            eprintln!(
                "{}",
                json!({"event": "imap.part_decode_failed", "part": path, "charset": p.ctype.charset, "error": e.to_string()})
            );
            String::from_utf8_lossy(&p.get_body_raw().unwrap_or_default()).into_owned()
        }
    }
}

fn child_path(parent: &str, i: usize) -> String {
    if parent.is_empty() {
        (i + 1).to_string()
    } else {
        format!("{parent}.{}", i + 1)
    }
}

fn part_json(p: &ParsedMail, path: &str) -> Value {
    let mime = p.ctype.mimetype.to_ascii_lowercase();
    let headers: Vec<Value> = p
        .headers
        .iter()
        .filter(|h| {
            ["content-type", "content-disposition", "content-id"]
                .contains(&h.get_key_ref().to_ascii_lowercase().as_str())
        })
        .map(|h| json!({"name": h.get_key(), "value": h.get_value()}))
        .collect();
    let mut out = json!({"partId": path, "mimeType": mime, "filename": "", "headers": headers, "body": {"size": 0}});
    if mime != "message/rfc822" && is_multipart(p, &mime) {
        out["parts"] = json!(p
            .subparts
            .iter()
            .enumerate()
            .map(|(i, c)| part_json(c, &child_path(path, i)))
            .collect::<Vec<_>>());
        return out;
    }
    let leaf = if path.is_empty() { "1" } else { path };
    let filename = filename_of(p);
    if is_text_body(p, &mime, &filename) {
        let text = body_text(p, leaf);
        out["body"] = json!({"size": text.len(), "data": b64url(text.as_bytes())});
        return out;
    }
    let size = p.get_body_raw().map(|b| b.len()).unwrap_or(0);
    out["filename"] = json!(filename.unwrap_or_else(|| default_name(&mime).to_owned()));
    out["body"] = json!({"size": size, "attachmentId": leaf});
    out
}

/// The `payload` of a Gmail API message: all message headers, then the recursive parts.
pub fn payload_json(p: &ParsedMail) -> Value {
    let mut v = part_json(p, "");
    v["headers"] = json!(p
        .headers
        .iter()
        .map(|h| json!({"name": h.get_key(), "value": h.get_value()}))
        .collect::<Vec<_>>());
    v
}

fn collapse(s: &str) -> String {
    s.split_whitespace().collect::<Vec<_>>().join(" ")
}

/// Crude tag stripper for snippets of HTML-only mail: drops `<style>`/`<script>`/comments and tags, decodes common entities.
pub fn html_to_text(html: &str) -> String {
    let lower = html.to_ascii_lowercase();
    let mut out = String::with_capacity(html.len() / 2);
    let (mut i, bytes) = (0, html.as_bytes());
    while i < bytes.len() {
        if bytes[i] == b'<' {
            if lower[i..].starts_with("<!--") {
                i = lower[i..]
                    .find("-->")
                    .map(|e| i + e + 3)
                    .unwrap_or(bytes.len());
                continue;
            }
            for tag in ["style", "script", "head"] {
                if lower[i..].starts_with(&format!("<{tag}")) {
                    let close = format!("</{tag}>");
                    i = lower[i..]
                        .find(&close)
                        .map(|e| i + e + close.len())
                        .unwrap_or(bytes.len());
                    break;
                }
            }
            if i < bytes.len() && bytes[i] == b'<' {
                i = html[i..]
                    .find('>')
                    .map(|e| i + e + 1)
                    .unwrap_or(bytes.len());
                out.push(' ');
            }
            continue;
        }
        let next = html[i..].find('<').map(|e| i + e).unwrap_or(bytes.len());
        out.push_str(&html[i..next]);
        i = next;
    }
    collapse(
        &out.replace("&nbsp;", " ")
            .replace("&amp;", "&")
            .replace("&lt;", "<")
            .replace("&gt;", ">")
            .replace("&quot;", "\"")
            .replace("&#39;", "'"),
    )
}

fn first_text<'a>(p: &'a ParsedMail<'a>, want: &str, path: &str) -> Option<String> {
    let mime = p.ctype.mimetype.to_ascii_lowercase();
    if mime != "message/rfc822" && is_multipart(p, &mime) {
        return p
            .subparts
            .iter()
            .enumerate()
            .find_map(|(i, c)| first_text(c, want, &child_path(path, i)));
    }
    (mime == want && is_text_body(p, &mime, &filename_of(p)))
        .then(|| body_text(p, if path.is_empty() { "1" } else { path }))
        .filter(|t| !t.trim().is_empty())
}

/// Plain-text preview (<= 300 chars) of a whole or truncated message.
pub fn snippet_of(p: &ParsedMail) -> String {
    let text = first_text(p, "text/plain", "")
        .map(|t| collapse(&t))
        .or_else(|| first_text(p, "text/html", "").map(|h| html_to_text(&h)))
        .unwrap_or_default();
    text.chars().take(300).collect()
}

/// Header value (RFC 2047 decoded) or "".
pub fn header(p: &ParsedMail, name: &str) -> String {
    p.headers.get_first_value(name).unwrap_or_default()
}

/// One message as the Gmail API shape. `label_ids` are already API ids.
pub fn message_json(meta: &Meta, label_ids: &[String], raw: &[u8]) -> R<Value> {
    let p = parse_mail(raw)
        .map_err(|e| format!("imap: cannot parse message {}: {e}", hex_id(meta.msgid)))?;
    let id = hex_id(meta.msgid);
    Ok(json!({
        "id": id,
        "messageId": id,
        "threadId": hex_id(meta.thrid),
        "labelIds": label_ids,
        "messageTimestamp": rfc3339(meta.internal_ms),
        "internalDate": meta.internal_ms.to_string(),
        "snippet": snippet_of(&p),
        "sender": header(&p, "From"),
        "to": header(&p, "To"),
        "subject": header(&p, "Subject"),
        "sizeEstimate": raw.len(),
        "payload": payload_json(&p),
    }))
}

pub struct Found {
    pub name: String,
    pub mime: String,
    pub data: Vec<u8>,
}

fn walk<'a, 'b>(p: &'b ParsedMail<'a>, path: &str) -> Option<&'b ParsedMail<'a>> {
    if path == "1" && p.subparts.is_empty() {
        return Some(p);
    }
    let mut cur = p;
    for seg in path.split('.') {
        let i: usize = seg.parse().ok()?;
        cur = cur.subparts.get(i.checked_sub(1)?)?;
    }
    Some(cur)
}

/// Resolves an attachment id (the part path emitted by `part_json`) in a raw message.
pub fn attachment_of(raw: &[u8], attachment_id: &str) -> R<Found> {
    let p = parse_mail(raw).map_err(|e| format!("imap: cannot parse message: {e}"))?;
    let part = walk(&p, attachment_id).ok_or_else(|| {
        format!("imap: attachment {attachment_id:?} does not exist in this message")
    })?;
    let mime = part.ctype.mimetype.to_ascii_lowercase();
    let name = filename_of(part).unwrap_or_else(|| default_name(&mime).to_owned());
    let data = part
        .get_body_raw()
        .map_err(|e| format!("imap: cannot decode attachment {attachment_id}: {e}"))?;
    Ok(Found { name, mime, data })
}

/// Every attachment part of a raw message (for forwarding), in order.
pub fn all_attachments(raw: &[u8]) -> R<Vec<Found>> {
    fn rec(p: &ParsedMail, path: &str, out: &mut Vec<Found>) -> R<()> {
        let mime = p.ctype.mimetype.to_ascii_lowercase();
        if mime != "message/rfc822" && is_multipart(p, &mime) {
            for (i, c) in p.subparts.iter().enumerate() {
                rec(c, &child_path(path, i), out)?;
            }
            return Ok(());
        }
        let filename = filename_of(p);
        if !is_text_body(p, &mime, &filename) {
            let leaf = if path.is_empty() { "1" } else { path };
            let data = p
                .get_body_raw()
                .map_err(|e| format!("imap: cannot decode attachment {leaf}: {e}"))?;
            out.push(Found {
                name: filename.unwrap_or_else(|| default_name(&mime).to_owned()),
                mime,
                data,
            });
        }
        Ok(())
    }
    let p = parse_mail(raw).map_err(|e| format!("imap: cannot parse message: {e}"))?;
    let mut out = vec![];
    rec(&p, "", &mut out)?;
    Ok(out)
}

/// `(plain text, html)` bodies of a raw message (non-attachment parts, first of each).
pub fn bodies(raw: &[u8]) -> R<(Option<String>, Option<String>)> {
    let p = parse_mail(raw).map_err(|e| format!("imap: cannot parse message: {e}"))?;
    Ok((
        first_text(&p, "text/plain", ""),
        first_text(&p, "text/html", ""),
    ))
}
