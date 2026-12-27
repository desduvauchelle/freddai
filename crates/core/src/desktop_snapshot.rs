//! Lightweight desktop transport; original transcripts remain unchanged in storage.
use crate::runtime::Session;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};

pub const INLINE_TOOL_BYTES: usize = 4096;
pub const TOOL_PAGE_BYTES: usize = 64 * 1024;
/// Newest messages of an open thread sent in a desktop snapshot. Older ones are paged with `thread_history`.
pub const OPEN_WINDOW: usize = 40;

pub fn text_hash(text: &str) -> String {
    format!("{:x}", Sha256::digest(text.as_bytes()))
}

// Old stored previews predate page metadata. Read only the provider envelope,
// never match a tool name or pagination fields inside returned message text.
fn legacy_page(value: &Value) -> Option<Value> {
    let (prefix, _) = value["preview_head"]
        .as_str()?
        .split_once("\n  \"result\": {")?;
    let mut call: Value = serde_json::from_str(&format!("{}\"result\":null}}", prefix)).ok()?;
    static END: std::sync::LazyLock<regex::Regex> = std::sync::LazyLock::new(|| {
        regex::Regex::new(r#"\n        "total": (\d+),\n        "next_offset": (\d+|null)\s*\}\s*\},\s*"_meta": null\s*\},\s*"error": null,"#).unwrap()
    });
    let fields = END.captures(value["preview_tail"].as_str()?)?;
    call["result"] = json!({"structuredContent":{"messages":{
        "total":fields[1].parse::<u64>().ok()?, "next_offset":fields[2].parse::<u64>().ok()
    }}});
    Some(call)
}

// Old wording is kept: stored historical messages still contain it.
fn is_page_limit_message(s: &str) -> bool {
    s.contains("limit is out of range")
        || ["limit", "max_results"].iter().any(|f| {
            s.contains(&format!("{f} must be between"))
                || s.contains(&format!("{f} must be an integer between"))
        })
}

fn tool_outcome(value: &Value, metadata: &mut serde_json::Map<String, Value>) {
    for key in [
        "is_error",
        "isError",
        "ok",
        "fallback",
        "partial",
        "requires_action",
        "needs_approval",
        "requires_approval",
        "action_required",
        "held",
        "fallback_used",
        "partial_result",
        "readOnlyHint",
        "argumentError",
    ] {
        if let Some(flag) = value[key].as_bool() {
            metadata.insert(key.into(), json!(flag));
        }
    }
    if value["type"] != "mcpToolCall" {
        return;
    }
    let legacy = if value["tool"].is_null() {
        legacy_page(value)
    } else {
        None
    };
    let v = legacy.as_ref().unwrap_or(value);
    for key in ["server", "tool"] {
        if let Some(name) = v[key].as_str().filter(|s| s.len() <= 256) {
            metadata.insert(key.into(), json!(name));
        }
    }
    let data = &v["result"]["structuredContent"];
    if v["result"]["isError"] == true || data["ok"] == false {
        metadata.insert("isError".into(), json!(true));
    }
    for key in [
        "fallback",
        "fallback_used",
        "partial",
        "partial_result",
        "requires_action",
        "action_required",
        "needs_approval",
        "requires_approval",
        "held",
    ] {
        if [v, &v["result"], data].iter().any(|source| {
            source[key] == true || source[key].as_str().is_some_and(|s| !s.is_empty())
        }) {
            metadata.insert(key.into(), json!(true));
        }
    }
    // Refused arguments (`mcp::schedule_argument_error`): the text is dropped, the class stays, so a corrected call clears it.
    if data["error"].as_str().is_some_and(|e| e.starts_with("Invalid arguments:")) {
        metadata.insert("argumentError".into(), json!(true));
    }
    if v["tool"] != "freddai_read_thread" {
        return;
    }
    // History pages compact even small failures. Keep a classification,
    // never the provider's diagnostic text or the returned conversation.
    if v["status"] == "failed"
        && (v["pageLimitError"] == true
            || v["error"]["message"]
                .as_str()
                .is_some_and(is_page_limit_message))
    {
        metadata.insert("pageLimitError".into(), json!(true));
    }
    let args = &v["arguments"];
    if let Some(thread) = args["thread"].as_str().filter(|s| s.len() <= 256) {
        metadata.insert(
            "arguments".into(),
            json!({"thread":thread,
            "offset":args["offset"].as_u64(), "limit":args["limit"].as_u64()}),
        );
    }
    let page = &data["messages"];
    if let Some(total) = page["total"].as_u64() {
        metadata.insert("page".into(), json!({"total":total,
            "next_offset":page["next_offset"].as_u64(), "count":page["items"].as_array().map(Vec::len)}));
    } else if let Some(page) = v.get("page") {
        metadata.insert(
            "page".into(),
            json!({"total":page["total"].as_u64(),
            "next_offset":page["next_offset"].as_u64(), "count":page["count"].as_u64()}),
        );
    }
}

/// The verdict fields of a `freddai_review_result` call that survive compaction, so the client can read the review
/// outcome of a record that is over `INLINE_TOOL_BYTES` (a Codex `mcpToolCall` with its result is ~4.6 KB).
const REVIEW_TOOL: &str = "freddai_review_result";
const REVIEW_KEYS: [&str; 4] = ["id", "outcome", "outcome_line", "user_question"];
const REVIEW_FIELD_CHARS: usize = 500;
fn clip_chars(s: &str) -> String {
    s.chars().take(REVIEW_FIELD_CHARS).collect()
}
/// `{id, outcome, outcome_line, user_question}` of a review call, any tool prefix (`mcp__freddai__freddai_review_result`).
/// Reads Claude `tool_use` (`input`), Codex `mcpToolCall` (`arguments`) and the Codex stored form whose pretty-printed
/// `preview_head` holds the arguments (top-level keys of the arguments sit at four spaces of indent). None for other tools.
fn review_arguments(value: &Value) -> Option<Value> {
    let from_head = value["preview_head"].as_str().and_then(|head| {
        static TOOL: std::sync::LazyLock<regex::Regex> = std::sync::LazyLock::new(|| {
            regex::Regex::new(r#"\n  "tool": "([^"\\]*)""#).unwrap()
        });
        TOOL.captures(head).map(|m| m[1].to_owned())
    });
    let tool = value["tool"]
        .as_str()
        .or_else(|| value["name"].as_str())
        .map(str::to_owned)
        .or(from_head)?;
    if !tool.ends_with(REVIEW_TOOL) {
        return None;
    }
    let mut out = serde_json::Map::new();
    let object = [&value["arguments"], &value["input"]]
        .into_iter()
        .find(|v| v.is_object());
    if let Some(args) = object {
        for key in REVIEW_KEYS {
            if let Some(s) = args[key].as_str() {
                out.insert(key.into(), json!(clip_chars(s)));
            }
        }
    } else if let Some(head) = value["preview_head"].as_str() {
        for key in REVIEW_KEYS {
            let pattern = format!(r#"\n    "{key}": ("(?:[^"\\]|\\.)*")"#);
            let Some(m) = regex::Regex::new(&pattern)
                .ok()
                .and_then(|re| re.captures(head))
            else {
                continue;
            };
            if let Ok(Value::String(s)) = serde_json::from_str::<Value>(&m[1]) {
                out.insert(key.into(), json!(clip_chars(&s)));
            }
        }
    }
    (!out.is_empty()).then(|| Value::Object(out))
}

pub(crate) fn preview(text: &str) -> String {
    // Preserve task-list and sub-agent placement metadata without shipping command output,
    // screenshots, or nested MCP results. These details remain available through tool_text.
    let Ok(value) = serde_json::from_str::<Value>(text) else {
        return String::new();
    };
    let mut metadata = serde_json::Map::new();
    for key in ["type", "id", "name", "status", "tool_use_id"] {
        if let Some(v) = value
            .get(key)
            .filter(|v| v.as_str().is_some_and(|s| s.len() <= 256))
        {
            metadata.insert(key.into(), v.clone());
        }
    }
    tool_outcome(&value, &mut metadata);
    if let Some(args) = review_arguments(&value) {
        metadata.insert("arguments".into(), args);
        if value["tool"].is_null() && value["name"].is_null() {
            // The stored Codex form keeps the call only in `preview_head`: name the tool so the client can recognise it.
            metadata.insert("tool".into(), json!(REVIEW_TOOL));
        }
    }
    if value["type"] == "tool_use"
        && value["name"] == "TodoWrite"
        && value["input"]["todos"].is_array()
    {
        metadata.insert("input".into(), json!({"todos":value["input"]["todos"]}));
    }
    Value::Object(metadata).to_string()
}

/// (bytes, hash, full text still available) of a tool message sent as a preview, and its compact text.
/// A stored large output (`full` marker) reuses its recorded length and hash.
fn tool_details(message: &crate::runtime::Message) -> Option<((usize, String, bool), String)> {
    if message.role != "tool" {
        return None;
    }
    if let Some(full) = &message.full {
        return Some((
            (full.bytes as usize, full.hash.clone(), full.available),
            preview(&message.text),
        ));
    }
    (message.text.len() > INLINE_TOOL_BYTES).then(|| {
        (
            (message.text.len(), text_hash(&message.text), true),
            preview(&message.text),
        )
    })
}

const REQUEST_MAX: usize = 180;
/// What the person asked in a user message, as one line; `None` when it asks nothing new (a host notice, a bare
/// "continue"). Same rules as `requestLine` in packages/app/src/conversation/cardRequest.ts.
fn request_line(text: &str) -> Option<String> {
    let first = text.lines().next().unwrap_or("");
    if first.contains("not a user message)")
        || (first.starts_with("Delegated thread ") && first.contains(" finished with status "))
    {
        return None;
    }
    let text = match text.split_once("Then continue with the request below.") {
        Some((head, rest)) if head.starts_with("Freddai restarted while") => rest,
        _ => text,
    };
    let line = crate::runtime::quote_excerpt(text, REQUEST_MAX);
    let bare = line.to_lowercase();
    let bare = bare.trim_end_matches(['.', '!']);
    let bare = bare.strip_prefix("please ").unwrap_or(bare);
    let bare = bare.strip_suffix(" where you left off").unwrap_or(bare);
    (!line.is_empty() && !["continue", "go on", "keep going"].contains(&bare)).then_some(line)
}

/// Request answered by each status card in `messages[start..end]`. A long turn's user message is usually older than
/// the window a client holds, so the card message carries it (`request`).
pub fn card_requests(
    messages: &[crate::runtime::Message],
    start: usize,
    end: usize,
) -> std::collections::HashMap<String, String> {
    (start..end)
        .filter(|&i| messages[i].role == "assistant" && messages[i].text.contains("STATUS"))
        .filter_map(|i| {
            let request = messages[..i]
                .iter()
                .rev()
                .filter(|m| m.role == "user")
                .find_map(|m| request_line(&m.text))?;
            Some((messages[i].id.clone(), request))
        })
        .collect()
}

pub fn attach_requests(
    messages: &mut Value,
    requests: &std::collections::HashMap<String, String>,
) {
    for message in messages.as_array_mut().into_iter().flatten() {
        if let Some(request) = message["id"].as_str().and_then(|id| requests.get(id)) {
            message["request"] = json!(request);
        }
    }
}

/// Compact before serializing: never create a JSON copy of the large original text. Threads that
/// are not open carry no messages (their `summary` describes them).
pub fn session_value(mut session: Session, loaded: bool) -> Value {
    let mut details = std::collections::HashMap::new();
    if !loaded {
        session.messages.clear();
    }
    for message in &mut session.messages {
        if let Some((d, text)) = tool_details(message) {
            details.insert(message.id.clone(), d);
            message.text = text.into();
            message.full = None;
        }
    }
    let mut value = json!(session);
    value["transcriptLoaded"] = json!(loaded);
    for message in value["messages"].as_array_mut().unwrap() {
        if let Some((bytes, hash, available)) =
            message["id"].as_str().and_then(|id| details.get(id))
        {
            message["toolTextBytes"] = json!(bytes);
            message["toolTextHash"] = json!(hash);
            message["fullAvailable"] = json!(available);
        }
    }
    value
}

/// Stable message-ID cursors keep older pages intact while new messages arrive.
pub fn history_page(session: &Session, before: Option<&str>) -> Result<Value, String> {
    let end = match before {
        Some(id) => session
            .messages
            .iter()
            .position(|m| m.id == id)
            .ok_or("History cursor is no longer available. Reopen the thread.")?,
        None => session.messages.len(),
    };
    let start = end.saturating_sub(60);
    let mut messages = Vec::new();
    for message in &session.messages[start..end] {
        let mut copy = message.clone();
        let details = if copy.role == "tool" {
            let (d, text) = tool_details(&copy).unwrap_or_else(|| {
                (
                    (copy.text.len(), text_hash(&copy.text), true),
                    preview(&copy.text),
                )
            });
            copy.text = text.into();
            copy.full = None;
            Some(d)
        } else {
            None
        };
        let mut value = json!(copy);
        if let Some((bytes, hash, available)) = details {
            value["toolTextBytes"] = json!(bytes);
            value["toolTextHash"] = json!(hash);
            value["fullAvailable"] = json!(available);
        }
        messages.push(value);
    }
    let mut messages = Value::Array(messages);
    attach_requests(&mut messages, &card_requests(&session.messages, start, end));
    Ok(
        json!({"messages":messages,"before":if start > 0 {Some(&session.messages[start].id)} else {None}}),
    )
}

fn compact_message(message: &mut Value) {
    if message.get("toolTextBytes").is_some() || message["role"] != "tool" {
        return;
    }
    if let Some(full) = message
        .as_object_mut()
        .and_then(|m| m.remove("full"))
        .filter(Value::is_object)
    {
        // A stored large output: its text is already a preview.
        let text = message["text"].as_str().unwrap_or("").to_owned();
        message["text"] = json!(preview(&text));
        message["toolTextBytes"] = full["bytes"].clone();
        message["toolTextHash"] = full["hash"].clone();
        message["fullAvailable"] = json!(full["available"].as_bool().unwrap_or(true));
    } else if message["text"]
        .as_str()
        .is_some_and(|text| text.len() > INLINE_TOOL_BYTES)
    {
        let Value::String(text) = message["text"].take() else {
            return;
        };
        message["text"] = json!(preview(&text));
        message["toolTextBytes"] = json!(text.len());
        message["toolTextHash"] = json!(text_hash(&text));
        message["fullAvailable"] = json!(true);
    }
}

fn project_session(session: &mut Value, open: &[String]) {
    let loaded = session["id"]
        .as_str()
        .is_some_and(|id| open.iter().any(|x| x == id));
    session["transcriptLoaded"] = json!(loaded);
    if let Some(messages) = session["messages"].as_array_mut() {
        if !loaded {
            messages.retain(|m| m["role"] != "tool" && m["role"] != "reasoning");
        }
        for message in messages {
            compact_message(message);
        }
    }
}

/// Compatibility projection for hosts that predate scoped desktop snapshots.
/// Old hosts receive messageDeltas=false, so each changed session is complete here.
pub fn project_legacy(value: &mut Value, open: &[String]) {
    if let Some(sessions) = value["sessions"].as_array_mut() {
        for session in sessions {
            project_session(session, open);
        }
    }
    value["desktopProjection"] = json!(true);
}

/// Decode the old host's response incrementally, releasing each large tool body before reading
/// the next. Peak transport memory depends on one message, not the whole workspace or wire line.
/// Error text for a connection that closed before sending a single byte (host exited or dropped it).
pub const EMPTY_REPLY: &str = "empty reply: host closed the connection without sending any bytes";
pub fn read_reply(reader: impl std::io::Read, open: &[String]) -> Result<Value, String> {
    use serde::de::DeserializeSeed;
    use std::io::BufRead;
    let mut buffered = std::io::BufReader::new(reader);
    if buffered.fill_buf().map_err(|e| e.to_string())?.is_empty() {
        return Err(EMPTY_REPLY.into());
    }
    let mut decoder = serde_json::Deserializer::from_reader(buffered);
    Projection {
        level: Level::Envelope,
        open,
    }
    .deserialize(&mut decoder)
    .map_err(|e| e.to_string())
}

#[derive(Clone, Copy)]
enum Level {
    Envelope,
    Database,
    Session,
    Message,
}
struct Projection<'a> {
    level: Level,
    open: &'a [String],
}
impl<'de> serde::de::DeserializeSeed<'de> for Projection<'_> {
    type Value = Value;
    fn deserialize<D: serde::Deserializer<'de>>(self, decoder: D) -> Result<Value, D::Error> {
        decoder.deserialize_map(self)
    }
}
impl<'de> serde::de::Visitor<'de> for Projection<'_> {
    type Value = Value;
    fn expecting(&self, f: &mut std::fmt::Formatter) -> std::fmt::Result {
        f.write_str("a snapshot object")
    }
    fn visit_map<A: serde::de::MapAccess<'de>>(self, mut fields: A) -> Result<Value, A::Error> {
        let mut value = serde_json::Map::new();
        while let Some(key) = fields.next_key::<String>()? {
            let next = match (self.level, key.as_str()) {
                (Level::Envelope, "result") => fields.next_value_seed(Projection {
                    level: Level::Database,
                    open: self.open,
                })?,
                (Level::Database, "sessions") => fields.next_value_seed(ProjectionList {
                    level: Level::Session,
                    open: self.open,
                })?,
                (Level::Session, "messages") => fields.next_value_seed(ProjectionList {
                    level: Level::Message,
                    open: self.open,
                })?,
                _ => fields.next_value::<Value>()?,
            };
            value.insert(key, next);
        }
        let mut value = Value::Object(value);
        match self.level {
            Level::Message => compact_message(&mut value),
            Level::Session => project_session(&mut value, self.open),
            Level::Database => value["desktopProjection"] = json!(true),
            Level::Envelope => {}
        }
        Ok(value)
    }
}
struct ProjectionList<'a> {
    level: Level,
    open: &'a [String],
}
impl<'de> serde::de::DeserializeSeed<'de> for ProjectionList<'_> {
    type Value = Value;
    fn deserialize<D: serde::Deserializer<'de>>(self, decoder: D) -> Result<Value, D::Error> {
        decoder.deserialize_seq(self)
    }
}
impl<'de> serde::de::Visitor<'de> for ProjectionList<'_> {
    type Value = Value;
    fn expecting(&self, f: &mut std::fmt::Formatter) -> std::fmt::Result {
        f.write_str("a snapshot array")
    }
    fn visit_seq<A: serde::de::SeqAccess<'de>>(self, mut entries: A) -> Result<Value, A::Error> {
        let mut values = Vec::new();
        while let Some(value) = entries.next_element_seed(Projection {
            level: self.level,
            open: self.open,
        })? {
            values.push(value);
        }
        Ok(Value::Array(values))
    }
}

pub fn text_chunk(text: &str, offset: usize, expected_hash: Option<&str>) -> Result<Value, String> {
    let hash = text_hash(text);
    if expected_hash.is_some_and(|expected| expected != hash) {
        return Err("Tool output changed. Reopen its details to read the latest version.".into());
    }
    if offset > text.len() || !text.is_char_boundary(offset) {
        return Err("Invalid tool output offset".into());
    }
    let mut end = offset.saturating_add(TOOL_PAGE_BYTES).min(text.len());
    while !text.is_char_boundary(end) {
        end -= 1;
    }
    Ok(
        json!({"text":&text[offset..end],"offset":offset,"nextOffset":if end < text.len() {Some(end)} else {None},"totalBytes":text.len(),"hash":hash}),
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn snapshot_and_history_page_carry_message_quotes() {
        let session: Session = serde_json::from_value(json!({"id":"t","project":"p","account":"a","title":"T","status":"done","updated":1,"pending":null,"error":null,
            "messages":[{"id":"m1","role":"assistant","text":"Answer"},{"id":"m2","role":"user","text":"Why?","quotes":[{"id":"m1","author":"assistant","excerpt":"Answer"}]}]})).unwrap();
        let expected = json!([{"id":"m1","author":"assistant","excerpt":"Answer"}]);
        assert_eq!(
            session_value(session.clone(), true)["messages"][1]["quotes"],
            expected
        );
        assert!(session_value(session.clone(), true)["messages"][0]
            .get("quotes")
            .is_none());
        assert_eq!(
            history_page(&session, None).unwrap()["messages"][1]["quotes"],
            expected
        );
    }
    #[test]
    fn a_card_carries_the_request_that_is_older_than_the_page() {
        let mut messages = vec![
            json!({"id":"u1","role":"user","text":"Freddai restarted while these background sub-agents were running:\n- Build\nInspect each. Then continue with the request below.\n\nFix the\nfooter"}),
            json!({"id":"u2","role":"user","text":"Continue where you left off."}),
            json!({"id":"u3","role":"user","text":"Heartbeat (scheduled check-in, not a user message). Review."}),
        ];
        messages.extend((0..80).map(|k| json!({"id":format!("t{k}"),"role":"tool","text":"x"})));
        messages.push(json!({"id":"a1","role":"assistant","text":"Done.\n\n**STATUS: DONE**\n\n**RESULT:** Fixed."}));
        messages.push(json!({"id":"a2","role":"assistant","text":"No card"}));
        let session: Session = serde_json::from_value(json!({"id":"t","project":"p","account":"a","title":"T","status":"done","updated":1,"pending":null,"error":null,"messages":messages})).unwrap();
        let page = history_page(&session, None).unwrap();
        let rows = page["messages"].as_array().unwrap();
        assert!(rows.iter().all(|m| m["role"] != "user"));
        assert_eq!(rows[rows.len() - 2]["request"], "Fix the footer");
        assert!(rows[rows.len() - 1].get("request").is_none());
    }
    #[test]
    fn streamed_projection_matches_eager_projection_and_preserves_errors() {
        let session = json!({"messages":[{"text":"🦀".repeat(20000),"role":"tool","id":"large"},{"text":"Keep this","role":"user","id":"user"}],"id":"open"});
        let mut db = json!({"sessions":[session.clone(), {"id":"closed","messages":session["messages"]}],"revision":7,"hostId":"host","full":true});
        let wire = json!({"result":db}).to_string();
        project_legacy(&mut db, &["open".into()]);
        let streamed = read_reply(wire.as_bytes(), &["open".into()]).unwrap();
        assert_eq!(streamed["result"], db);
        assert!(streamed.to_string().len() < 2048);
        assert_eq!(
            read_reply(br#"{"error":"Unknown host command"}"#.as_slice(), &[]).unwrap()["error"],
            "Unknown host command"
        );
        assert!(read_reply(&wire.as_bytes()[..wire.len() / 2], &[]).is_err());
        assert_eq!(read_reply(&b""[..], &[]).unwrap_err(), EMPTY_REPLY);
        assert_ne!(
            read_reply(&wire.as_bytes()[..wire.len() / 2], &[]).unwrap_err(),
            EMPTY_REPLY
        );
    }

    #[test]
    fn output_pages_are_bounded_lossless_and_reject_stale_versions() {
        let text = "🦀 café\n".repeat(30_000);
        let hash = text_hash(&text);
        let mut offset = 0;
        let mut restored = String::new();
        loop {
            let page = text_chunk(&text, offset, Some(&hash)).unwrap();
            let body = page["text"].as_str().unwrap();
            assert!(body.len() <= TOOL_PAGE_BYTES);
            restored.push_str(body);
            match page["nextOffset"].as_u64() {
                Some(next) => offset = next as usize,
                None => break,
            }
        }
        assert_eq!(restored, text);
        assert!(text_chunk(&text, 1, None).is_err());
        assert!(text_chunk(&text, text.len() + 1, None).is_err());
        assert!(text_chunk(&text, 0, Some("stale")).is_err());
    }
    #[test]
    fn page_limit_message_matches_old_and_new_wording() {
        for msg in [
            "Mcp error: -32602: limit is out of range",
            "limit must be between 1 and 50, got 0",
            "limit must be an integer between 1 and 50, got -1",
            "max_results must be between 1 and 50, got 0",
        ] {
            let failed = json!({"type":"mcpToolCall","server":"freddai","tool":"freddai_read_thread",
                "arguments":{"thread":"t","limit":0},"status":"failed","error":{"message":msg}});
            let p: Value = serde_json::from_str(&preview(&failed.to_string())).unwrap();
            assert_eq!(p["pageLimitError"], true, "{msg}");
        }
        let other = json!({"type":"mcpToolCall","server":"freddai","tool":"freddai_read_thread",
            "arguments":{"thread":"t"},"status":"failed","error":{"message":"thread not found"}});
        let p: Value = serde_json::from_str(&preview(&other.to_string())).unwrap();
        assert!(p.get("pageLimitError").is_none());
    }
    #[test]
    fn refused_arguments_and_held_calls_keep_their_class_in_a_preview() {
        let call = |data: Value| json!({"type":"mcpToolCall","server":"freddai","tool":"freddai_save_schedule","arguments":{"prompt":"x".repeat(5000)},
            "status":"completed","result":{"content":[{"type":"text","text":data.to_string()}],"structuredContent":data}}).to_string();
        let read = |text: &str| serde_json::from_str::<Value>(&preview(text)).unwrap();
        let refused = read(&call(json!({"ok":false,"error":"Invalid arguments: Choose an end date or a run limit, not both."})));
        assert_eq!((&refused["isError"], &refused["argumentError"]), (&json!(true), &json!(true)));
        assert_eq!(read(&refused.to_string())["argumentError"], true, "a second pass keeps it");
        let other = read(&call(json!({"ok":false,"error":"Account a is disabled"})));
        assert!(other["isError"] == true && other.get("argumentError").is_none());
        assert_eq!(read(&call(json!({"ok":true,"held":true,"proposal_id":"p"})))["held"], true);
    }
    #[test]
    fn thread_page_contract_preview() {
        let failed = json!({"type":"mcpToolCall","server":"freddai","tool":"freddai_read_thread",
            "arguments":{"thread":"t","limit":70,"offset":371},"status":"failed",
            "error":{"message":"Mcp error: -32602: limit is out of range"}});
        let p: Value = serde_json::from_str(&preview(&failed.to_string())).unwrap();
        assert_eq!(p["pageLimitError"], true);
        assert_eq!(p["arguments"], failed["arguments"]);
        assert!(p.get("error").is_none());
        let call = json!({"type":"mcpToolCall","server":"freddai","tool":"freddai_read_thread",
            "arguments":{"thread":"t","limit":20,"offset":421},"status":"completed",
            "result":{"structuredContent":{"messages":{"total":441,"next_offset":null,"items":["secret"]}}}});
        let stored = crate::workspace_store::tool_preview(&call.to_string());
        let p: Value = serde_json::from_str(&preview(&stored)).unwrap();
        assert_eq!(p["arguments"], call["arguments"]);
        assert_eq!(p["page"]["count"], 1);
        assert!(!p.to_string().contains("secret"));
        let old = json!({"type":"mcpToolCall","status":"completed",
            "preview_head":"{\n  \"tool\": \"freddai_read_thread\",\n  \"arguments\": {\"thread\":\"t\"},\n  \"result\": {",
            "preview_tail":"\n        \"total\": 441,\n        \"next_offset\": 421\n      }\n    },\n    \"_meta\": null\n  },\n  \"error\": null,"});
        let p: Value = serde_json::from_str(&preview(&old.to_string())).unwrap();
        assert_eq!(p["page"]["next_offset"], 421);
        assert_eq!(p["arguments"]["thread"], "t");
    }

    #[test]
    fn review_result_keeps_a_small_arguments_object_in_both_shapes_over_and_under_the_limit() {
        let long = "w".repeat(900);
        let args = json!({"id":"todo-1","outcome":"needs_user","outcome_line":long,"user_question":"Ship it?",
            "verification":[{"requirement":"r","status":"met","evidence":"e"}]});
        // Claude tool_use, prefixed tool name, small and large.
        for pad in [0usize, 10_000] {
            let raw = json!({"type":"tool_use","id":"u1","name":"mcp__freddai__freddai_review_result","input":args,"result":"x".repeat(pad)}).to_string();
            let p: Value = serde_json::from_str(&preview(&raw)).unwrap();
            assert_eq!(p["arguments"]["id"], "todo-1");
            assert_eq!(p["arguments"]["outcome"], "needs_user");
            assert_eq!(p["arguments"]["user_question"], "Ship it?");
            assert_eq!(p["arguments"]["outcome_line"].as_str().unwrap().chars().count(), 500);
            assert!(p["arguments"].get("verification").is_none());
            assert!(p.get("result").is_none());
        }
        // Codex mcpToolCall with a real arguments object.
        let call = json!({"type":"mcpToolCall","id":"c1","server":"freddai","tool":"freddai_review_result","status":"completed",
            "arguments":args,"result":{"content":[{"type":"text","text":"y".repeat(6000)}]}});
        let p: Value = serde_json::from_str(&preview(&call.to_string())).unwrap();
        assert_eq!((p["tool"].as_str(), p["arguments"]["outcome"].as_str()), (Some("freddai_review_result"), Some("needs_user")));
        // Codex stored form: only the pretty-printed preview_head carries the arguments.
        let head = "{\n  \"type\": \"mcpToolCall\",\n  \"tool\": \"freddai_review_result\",\n  \"arguments\": {\n    \"id\": \"t9\",\n    \"outcome\": \"accepted\",\n    \"outcome_line\": \"Fixed \\\"the\\\" footer.\",\n    \"verification\": [\n      {\n        \"requirement\": \"deep\"";
        let stored = json!({"type":"mcpToolCall","id":"c2","status":"completed","preview_head":head,"preview_tail":"}"}).to_string();
        assert!(stored.len() < INLINE_TOOL_BYTES);
        let p: Value = serde_json::from_str(&preview(&stored)).unwrap();
        assert_eq!(p["arguments"], json!({"id":"t9","outcome":"accepted","outcome_line":"Fixed \"the\" footer."}));
        assert_eq!(p["tool"], "freddai_review_result");
        // Other tools never get arguments (except the read_thread page ones, unchanged).
        let other = json!({"type":"tool_use","id":"u2","name":"Bash","input":{"outcome":"accepted"}}).to_string();
        assert!(serde_json::from_str::<Value>(&preview(&other)).unwrap().get("arguments").is_none());
        // Through the snapshot compaction: an over-limit record keeps the verdict.
        let big = json!({"type":"mcpToolCall","id":"c3","server":"freddai","tool":"freddai_review_result","status":"completed",
            "arguments":{"id":"t1","outcome":"not_met","outcome_line":"Missing mobile."},"result":"z".repeat(5000)}).to_string();
        assert!(big.len() > INLINE_TOOL_BYTES);
        let session: Session = serde_json::from_value(json!({"id":"t","project":"p","account":"a","title":"T","status":"done","updated":1,"pending":null,"error":null,
            "messages":[{"id":"m1","role":"tool","text":big}]})).unwrap();
        let v = session_value(session, true);
        let kept: Value = serde_json::from_str(v["messages"][0]["text"].as_str().unwrap()).unwrap();
        assert_eq!(kept["arguments"]["outcome"], "not_met");
    }

    #[test]
    fn compact_preview_preserves_task_metadata_without_mcp_output() {
        let raw = json!({"type":"tool_use","id":"agent","name":"Agent","input":{"prompt":"x".repeat(10000)},"result":"x".repeat(10000)}).to_string();
        let p: Value = serde_json::from_str(&preview(&raw)).unwrap();
        assert_eq!(p["id"], "agent");
        assert!(p.get("result").is_none());
        let todo = json!({"type":"tool_use","name":"TodoWrite","input":{"todos":[{"content":"Do it","status":"pending"}]},"result":"x".repeat(10000)});
        let p: Value = serde_json::from_str(&preview(&todo.to_string())).unwrap();
        assert_eq!(p["input"], todo["input"]);
    }
}
