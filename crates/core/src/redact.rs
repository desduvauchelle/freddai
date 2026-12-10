//! Shared secret redaction: exact known-secret replacement plus shape-based
//! pattern masking. Dependency-free apart from `base64` and `serde_json`.

use base64::Engine as _;

pub const MASK: &str = "[redacted]";

const MIN_SECRET_LEN: usize = 4;
const KEY_SUFFIXES: [&str; 6] = ["token", "password", "passwd", "secret", "api_key", "apikey"];
const TOKEN_PREFIXES: [&str; 5] = ["sk-", "ghp_", "xoxb-", "xoxp-", "AKIA"];

fn percent_encode(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    for b in s.bytes() {
        if b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.' | b'~') {
            out.push(b as char);
        } else {
            out.push_str(&format!("%{b:02X}"));
        }
    }
    out
}

/// Replace every occurrence of each secret (and its URL-encoded and base64
/// forms) with [`MASK`]. Secrets shorter than 4 chars are ignored. Matching is
/// case-sensitive; at each position the longest candidate wins.
pub fn redact_known(text: &str, secrets: &[&str]) -> String {
    let mut variants: Vec<String> = Vec::new();
    for s in secrets.iter().filter(|s| s.len() >= MIN_SECRET_LEN) {
        let b = s.as_bytes();
        variants.push((*s).to_string());
        variants.push(percent_encode(s));
        variants.push(base64::engine::general_purpose::STANDARD.encode(b));
        variants.push(base64::engine::general_purpose::STANDARD_NO_PAD.encode(b));
        variants.push(base64::engine::general_purpose::URL_SAFE.encode(b));
        variants.push(base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(b));
    }
    variants.retain(|v| v.len() >= MIN_SECRET_LEN);
    variants.sort_by(|a, b| b.len().cmp(&a.len()).then_with(|| a.cmp(b)));
    variants.dedup();
    if variants.is_empty() {
        return text.to_string();
    }
    let mut out = String::with_capacity(text.len());
    let mut i = 0;
    while i < text.len() {
        let rest = &text[i..];
        if let Some(v) = variants.iter().find(|v| rest.starts_with(v.as_str())) {
            out.push_str(MASK);
            i += v.len();
        } else {
            let ch = rest.chars().next().unwrap();
            out.push(ch);
            i += ch.len_utf8();
        }
    }
    out
}

fn is_run(c: char) -> bool {
    c.is_ascii_alphanumeric() || c == '_' || c == '-'
}

/// Mask JWT-like runs, prefixed tokens and long opaque runs inside one word.
fn mask_runs(word: &str) -> String {
    let chars: Vec<char> = word.chars().collect();
    let mut out = String::with_capacity(word.len());
    let mut i = 0;
    while i < chars.len() {
        if !is_run(chars[i]) {
            out.push(chars[i]);
            i += 1;
            continue;
        }
        let starts_run = i == 0 || !is_run(chars[i - 1]);
        let mut j = i;
        if starts_run && chars[i..].starts_with(&['e', 'y', 'J']) {
            while j < chars.len() && (is_run(chars[j]) || chars[j] == '.') {
                j += 1;
            }
            out.push_str(MASK);
            i = j;
            continue;
        }
        while j < chars.len() && is_run(chars[j]) {
            j += 1;
        }
        let run: String = chars[i..j].iter().collect();
        let prefixed = TOKEN_PREFIXES
            .iter()
            .any(|p| run.starts_with(p) && run.len() >= p.len() + 8);
        if prefixed || run.len() >= 32 {
            out.push_str(MASK);
        } else {
            out.push_str(&run);
        }
        i = j;
    }
    out
}

fn key_matches(key: &str) -> bool {
    let k = key
        .trim_matches(|c: char| !c.is_ascii_alphanumeric())
        .to_ascii_lowercase();
    KEY_SUFFIXES.iter().any(|s| k.ends_with(s))
}

/// Mask common secret shapes, keeping keys and masking values.
pub fn redact_patterns(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    let mut mask_next = false;
    let mut prev_word_bearer = false;
    let mut rest = text;
    while !rest.is_empty() {
        let ws = rest
            .find(|c: char| !c.is_whitespace())
            .unwrap_or(rest.len());
        out.push_str(&rest[..ws]);
        rest = &rest[ws..];
        if rest.is_empty() {
            break;
        }
        let end = rest.find(char::is_whitespace).unwrap_or(rest.len());
        let word = &rest[..end];
        rest = &rest[end..];

        let mut next_mask = false;
        if mask_next || prev_word_bearer {
            out.push_str(MASK);
        } else if let Some(d) = word.find(['=', ':']).filter(|&d| key_matches(&word[..d])) {
            out.push_str(&word[..=d]);
            if word[d + 1..].is_empty() {
                next_mask = true;
            } else {
                out.push_str(MASK);
            }
        } else {
            out.push_str(&mask_runs(word));
        }
        prev_word_bearer = word.eq_ignore_ascii_case("bearer");
        mask_next = next_mask;
    }
    out
}

/// Known-secret replacement followed by pattern masking.
pub fn redact(text: &str, secrets: &[&str]) -> String {
    redact_patterns(&redact_known(text, secrets))
}

pub fn looks_like_secret(text: &str) -> bool {
    redact_patterns(text) != text
}

/// Apply [`redact`] to every string inside a JSON value (values only).
pub fn redact_json(value: &mut serde_json::Value, secrets: &[&str]) {
    match value {
        serde_json::Value::String(s) => *s = redact(s, secrets),
        serde_json::Value::Array(a) => a.iter_mut().for_each(|v| redact_json(v, secrets)),
        serde_json::Value::Object(m) => m.values_mut().for_each(|v| redact_json(v, secrets)),
        _ => {}
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn known_longest_first_and_overlapping() {
        assert_eq!(
            redact_known("a hunter2 b hunter2long", &["hunter2", "hunter2long"]),
            "a [redacted] b [redacted]"
        );
        assert_eq!(
            redact_known("xabcdabcdx", &["abcd", "bcdabc"]),
            "x[redacted][redacted]x"
        );
    }

    #[test]
    fn known_ignores_short_and_is_case_sensitive() {
        assert_eq!(
            redact_known("abc ABCD abcd", &["abc", "", "abcd"]),
            "abc ABCD [redacted]"
        );
    }

    #[test]
    fn known_encoded_forms() {
        let s = "p@ss word!";
        let text = format!(
            "{} {} {}",
            s,
            percent_encode(s),
            base64::engine::general_purpose::STANDARD.encode(s)
        );
        assert_eq!(
            redact_known(&text, &[s]),
            "[redacted] [redacted] [redacted]"
        );
        assert_eq!(percent_encode(s), "p%40ss%20word%21");
    }

    #[test]
    fn bearer_and_jwt() {
        assert_eq!(
            redact_patterns("Authorization: Bearer abc.def ok"),
            "Authorization: Bearer [redacted] ok"
        );
        assert_eq!(
            redact_patterns("jwt eyJhbGciOi.payload.sig end"),
            "jwt [redacted] end"
        );
    }

    #[test]
    fn key_values() {
        assert_eq!(redact_patterns("token=xyz"), "token=[redacted]");
        assert_eq!(
            redact_patterns("PASSWORD=hunter2 x"),
            "PASSWORD=[redacted] x"
        );
        assert_eq!(
            redact_patterns("passwd:abc secret=s api_key=k apikey=k"),
            "passwd:[redacted] secret=[redacted] api_key=[redacted] apikey=[redacted]"
        );
        assert_eq!(
            redact_patterns("password: hunter2 done"),
            "password: [redacted] done"
        );
        assert_eq!(
            redact_patterns("access_token=abc"),
            "access_token=[redacted]"
        );
    }

    #[test]
    fn prefixed_tokens_and_long_runs() {
        for t in [
            "sk-abcdef123456",
            "ghp_abcdef123456",
            "xoxb-1234-abcdef",
            "xoxp-1234-abcdef",
            "AKIAABCDEFGH1234",
        ] {
            assert_eq!(
                redact_patterns(&format!("key {t} end")),
                "key [redacted] end",
                "{t}"
            );
        }
        let long = "a".repeat(32);
        assert_eq!(redact_patterns(&format!("x {long}.")), "x [redacted].");
        assert_eq!(redact_patterns(&"a".repeat(31)), "a".repeat(31));
    }

    #[test]
    fn ordinary_text_untouched() {
        for t in [
            "Hello world, this is a normal sentence.",
            "Contact denis@example.com about the sky-blue token budget.",
            "ok sk-1 AKIA short",
            "Line one\n  line two\ttabbed",
        ] {
            assert_eq!(redact_patterns(t), t);
            assert!(!looks_like_secret(t));
        }
    }

    #[test]
    fn looks_like_secret_detects() {
        assert!(looks_like_secret("token=abc"));
        assert!(looks_like_secret("Bearer abc"));
    }

    #[test]
    fn json_walk() {
        let mut v = serde_json::json!({"a": "pw hunter2", "b": ["token=abc", 5, {"c": "fine"}]});
        redact_json(&mut v, &["hunter2"]);
        assert_eq!(
            v,
            serde_json::json!({"a": "pw [redacted]", "b": ["token=[redacted]", 5, {"c": "fine"}]})
        );
    }

    #[test]
    fn combined() {
        assert_eq!(
            redact("hunter2 Bearer zzz", &["hunter2"]),
            "[redacted] Bearer [redacted]"
        );
    }
}
