//! Message and thread identity. Mail's numeric message id changes when a message moves between mailboxes, so identity is the
//! RFC 5322 Message-ID: message id = first 32 lowercase hex chars of sha256(Message-ID without angle brackets); thread id = the
//! same hash of the thread root (first id of References, else In-Reply-To, else the message's own Message-ID).
use sha2::{Digest, Sha256};

/// A Message-ID without surrounding whitespace and angle brackets.
pub fn clean(id: &str) -> String {
    id.trim()
        .trim_start_matches('<')
        .trim_end_matches('>')
        .trim()
        .to_owned()
}

/// First 32 lowercase hex chars of sha256 (passes `scout_mail::is_hex_id`).
pub fn hash32(rfc_id: &str) -> String {
    let d = Sha256::digest(clean(rfc_id).as_bytes());
    d.iter().take(16).map(|b| format!("{b:02x}")).collect()
}

/// All `<id>` tokens of a References / In-Reply-To header; a header without any bracket is split on whitespace.
pub fn id_list(header: &str) -> Vec<String> {
    let mut out = vec![];
    let mut rest = header;
    while let Some(s) = rest.find('<') {
        match rest[s..].find('>') {
            Some(e) => {
                let id = clean(&rest[s..s + e + 1]);
                if !id.is_empty() {
                    out.push(id);
                }
                rest = &rest[s + e + 1..];
            }
            None => break,
        }
    }
    if out.is_empty() {
        out = header
            .split_whitespace()
            .map(clean)
            .filter(|s| !s.is_empty())
            .collect();
    }
    out
}

/// Root of the thread a message belongs to (cleaned RFC id).
pub fn thread_root(own_id: &str, references: &str, in_reply_to: &str) -> String {
    id_list(references)
        .into_iter()
        .next()
        .or_else(|| id_list(in_reply_to).into_iter().next())
        .unwrap_or_else(|| clean(own_id))
}

pub fn thread_id(own_id: &str, references: &str, in_reply_to: &str) -> String {
    hash32(&thread_root(own_id, references, in_reply_to))
}

pub fn account_service_id(mail_account_id: &str) -> String {
    let d = Sha256::digest(mail_account_id.as_bytes());
    let hex: String = d.iter().map(|b| format!("{b:02x}")).collect();
    format!("applemail-{}", &hex[..12])
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn hash_is_32_lowercase_hex_and_ignores_brackets() {
        let h = hash32("<abc@example.com>");
        assert_eq!(h.len(), 32);
        assert!(h
            .chars()
            .all(|c| c.is_ascii_hexdigit() && !c.is_ascii_uppercase()));
        assert_eq!(h, hash32("abc@example.com"));
        assert_eq!(h, hash32("  <abc@example.com> "));
        assert_ne!(h, hash32("abd@example.com"));
        assert!(crate::scout_mail::is_hex_id(&h));
    }

    #[test]
    fn thread_root_prefers_references_then_in_reply_to_then_self() {
        let refs = "<root@x> <mid@x>\r\n <leaf@x>";
        assert_eq!(thread_root("<me@x>", refs, "<mid@x>"), "root@x");
        assert_eq!(thread_root("<me@x>", "", "<parent@x>"), "parent@x");
        assert_eq!(thread_root("<me@x>", "  ", " "), "me@x");
        assert_eq!(thread_id("<me@x>", "", ""), hash32("me@x"));
        // a root message and its replies share one thread id
        assert_eq!(
            thread_id("<root@x>", "", ""),
            thread_id("<r1@x>", "<root@x>", "<root@x>")
        );
        assert_eq!(
            thread_id("<r2@x>", "<root@x> <r1@x>", "<r1@x>"),
            thread_id("<root@x>", "", "")
        );
    }

    #[test]
    fn id_list_handles_bare_ids() {
        assert_eq!(id_list("a@x b@x"), vec!["a@x", "b@x"]);
        assert_eq!(id_list("<a@x><b@x>"), vec!["a@x", "b@x"]);
        assert!(id_list("").is_empty());
    }

    #[test]
    fn service_id_format() {
        let id = account_service_id("0F1E2D3C-ACCOUNT");
        assert!(id.starts_with("applemail-") && id.len() == 10 + 12, "{id}");
        assert_eq!(id, account_service_id("0F1E2D3C-ACCOUNT"));
        assert_ne!(id, account_service_id("other"));
    }
}
