//! Keeps inline media (base64 screenshots, huge blobs) out of persisted tool transcript text.
use serde_json::{json, Value};

const MAX_STRING: usize = 256 * 1024;
const KEEP_CHARS: usize = 4096;
const FAST_PATH_BYTES: usize = 64 * 1024;

#[derive(Default, Debug, PartialEq)]
pub struct StripStats {
    pub replaced: usize,
    pub bytes_removed: usize,
}

/// Replace base64 `source` objects and oversized strings in place.
pub fn strip_inline_media(value: &mut Value) -> StripStats {
    let mut stats = StripStats::default();
    walk(value, &mut stats);
    stats
}

fn walk(value: &mut Value, stats: &mut StripStats) {
    match value {
        Value::Object(map) => {
            let media = map.get("source").and_then(|s| {
                let o = s.as_object()?;
                if o.get("type").and_then(Value::as_str) != Some("base64") {
                    return None;
                }
                let data = o.get("data")?.as_str()?;
                let mt = o
                    .get("media_type")
                    .and_then(Value::as_str)
                    .unwrap_or("application/octet-stream");
                Some((data.len(), mt.to_string()))
            });
            if let Some((len, mt)) = media {
                map.insert(
                    "source".into(),
                    json!({"type":"omitted","media_type":mt,"bytes":len * 3 / 4}),
                );
                stats.replaced += 1;
                stats.bytes_removed += len;
            }
            for v in map.values_mut() {
                walk(v, stats);
            }
        }
        Value::Array(items) => items.iter_mut().for_each(|v| walk(v, stats)),
        Value::String(s) if s.len() > MAX_STRING => {
            let total = s.len();
            let head: String = s.chars().take(KEEP_CHARS).collect();
            let kept = head.len();
            *s = format!("{head}\n… [omitted {} bytes]", total - kept);
            stats.replaced += 1;
            stats.bytes_removed += total - kept;
        }
        _ => {}
    }
}

/// Pretty JSON for a tool block with inline media removed.
pub fn pretty_stripped(block: &Value) -> String {
    let mut v = block.clone();
    strip_inline_media(&mut v);
    serde_json::to_string_pretty(&v).unwrap_or_default()
}

/// Cleaned replacement for persisted tool text, or None when nothing needs to change.
pub fn sanitize_tool_text(text: &str) -> Option<String> {
    if text.len() < FAST_PATH_BYTES || !text.trim_start().starts_with('{') {
        return None;
    }
    let mut value: Value = serde_json::from_str(text).ok()?;
    if strip_inline_media(&mut value).replaced == 0 {
        return None;
    }
    serde_json::to_string_pretty(&value).ok()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn image(n: usize) -> Value {
        json!({"type":"tool_result","tool_use_id":"t1","is_error":false,"content":[
            {"type":"text","text":"shot"},
            {"type":"image","note":"keep","source":{"type":"base64","data":"A".repeat(n),"media_type":"image/jpeg"}}]})
    }

    #[test]
    fn strips_image_source_keeping_siblings() {
        let mut v = image(40_000);
        let s = strip_inline_media(&mut v);
        assert_eq!(
            s,
            StripStats {
                replaced: 1,
                bytes_removed: 40_000
            }
        );
        assert_eq!(v["type"], "tool_result");
        assert_eq!(v["tool_use_id"], "t1");
        assert_eq!(v["content"][0]["text"], "shot");
        assert_eq!(v["content"][1]["note"], "keep");
        let src = &v["content"][1]["source"];
        assert_eq!(src["type"], "omitted");
        assert_eq!(src["media_type"], "image/jpeg");
        assert_eq!(src["bytes"], 30_000);
    }

    #[test]
    fn strips_nested_arrays_and_defaults_media_type() {
        let mut v = json!({"a":[[{"source":{"type":"base64","data":"QQ=="}}]]});
        assert_eq!(strip_inline_media(&mut v).replaced, 1);
        assert_eq!(
            v["a"][0][0]["source"]["media_type"],
            "application/octet-stream"
        );
    }

    #[test]
    fn leaves_other_objects_alone() {
        let orig = json!({"source":{"type":"url","url":"http://x"},"n":[1,"two",{"k":null}]});
        let mut v = orig.clone();
        assert_eq!(strip_inline_media(&mut v), StripStats::default());
        assert_eq!(v, orig);
    }

    #[test]
    fn truncates_huge_plain_strings() {
        let mut v = json!({"out":"x".repeat(300 * 1024)});
        let s = strip_inline_media(&mut v);
        assert_eq!(s.replaced, 1);
        let out = v["out"].as_str().unwrap();
        assert!(out.starts_with(&"x".repeat(4096)));
        assert!(out.contains("[omitted"));
        assert!(out.len() < 5000);
    }

    #[test]
    fn sanitize_rewrites_large_media_as_valid_json() {
        let text = serde_json::to_string_pretty(&image(100_000)).unwrap();
        let out = sanitize_tool_text(&text).unwrap();
        assert!(!out.contains("AAAA"));
        let v: Value = serde_json::from_str(&out).unwrap();
        assert_eq!(v["content"][1]["source"]["type"], "omitted");
    }

    #[test]
    fn sanitize_skips_small_invalid_and_clean_text() {
        assert!(sanitize_tool_text("{\"a\":1}").is_none());
        assert!(sanitize_tool_text(&format!("{{{}", "x".repeat(70_000))).is_none());
        assert!(sanitize_tool_text(&"y".repeat(70_000)).is_none());
        let clean = serde_json::to_string(&json!({"t":"z".repeat(70_000)})).unwrap();
        assert!(sanitize_tool_text(&clean).is_none());
    }
}
