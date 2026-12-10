//! The subset of Gmail search syntax Scout uses, as a pure function producing a small filter that the Mail script evaluates.
//!
//! Supported: `in:inbox`, the archive set `-in:inbox -in:spam -in:trash -in:drafts -in:sent`, `after:<unix seconds>`,
//! `before:<unix seconds>`, `newer_than:<N>d|m|y`, `older_than:<N>d|m|y`, bare words and "quoted phrases" (subject or sender
//! contains), `from:` / `subject:`, `-word` (does not contain), `( ... )` (AND group) and `{ ... }` (OR group).
//! Everything else (`category:`, `label:`, `has:`, ...) cannot be evaluated in Mail: inside an OR group it is dropped and logged
//! (`apple_mail.query_term_unsupported`), anywhere else it is an error naming the term.
use serde_json::{json, Value};

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Scope {
    Inbox,
    Archive,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Clause {
    /// Subject or sender contains (case-insensitive).
    Text(String),
    From(String),
    Subject(String),
    Not(Box<Clause>),
    And(Vec<Clause>),
    Or(Vec<Clause>),
}

impl Clause {
    pub fn to_json(&self) -> Value {
        match self {
            Clause::Text(v) => json!({"t": "text", "v": v}),
            Clause::From(v) => json!({"t": "from", "v": v}),
            Clause::Subject(v) => json!({"t": "subject", "v": v}),
            Clause::Not(c) => json!({"t": "not", "c": c.to_json()}),
            Clause::And(c) => {
                json!({"t": "and", "c": c.iter().map(Clause::to_json).collect::<Vec<_>>()})
            }
            Clause::Or(c) => {
                json!({"t": "or", "c": c.iter().map(Clause::to_json).collect::<Vec<_>>()})
            }
        }
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Filter {
    pub scope: Scope,
    /// Received strictly after (ms).
    pub after_ms: Option<i64>,
    /// Received strictly before (ms).
    pub before_ms: Option<i64>,
    /// All of these must hold.
    pub clauses: Vec<Clause>,
}

#[derive(Debug)]
enum Node {
    Atom { text: String, negated: bool },
    Group { or: bool, items: Vec<Node> },
}

fn tokenize_group(chars: &[char], i: &mut usize, close: Option<char>) -> Result<Vec<Node>, String> {
    let mut out = vec![];
    while *i < chars.len() {
        let c = chars[*i];
        if c.is_whitespace() {
            *i += 1;
            continue;
        }
        if Some(c) == close {
            *i += 1;
            return Ok(out);
        }
        let negated = c == '-' && chars.get(*i + 1).is_some_and(|n| !n.is_whitespace());
        let start = if negated { *i + 1 } else { *i };
        match chars.get(start).copied() {
            Some(o @ ('(' | '{')) => {
                *i = start + 1;
                let items = tokenize_group(chars, i, Some(if o == '(' { ')' } else { '}' }))?;
                let g = Node::Group {
                    or: o == '{',
                    items,
                };
                // `-(...)`: negated groups are not part of the supported subset.
                if negated {
                    return Err("a negated group (-(...)) is not supported".into());
                }
                out.push(g);
            }
            Some(')' | '}') => return Err(format!("unbalanced {:?} in the query", chars[start])),
            _ => {
                let mut text = String::new();
                let mut j = start;
                let mut quoted = false;
                while j < chars.len() {
                    let ch = chars[j];
                    if ch == '"' {
                        quoted = !quoted;
                        j += 1;
                        continue;
                    }
                    if !quoted
                        && (ch.is_whitespace() || ch == ')' || ch == '}' || ch == '(' || ch == '{')
                    {
                        break;
                    }
                    text.push(ch);
                    j += 1;
                }
                if quoted {
                    return Err("unterminated quote in the query".into());
                }
                *i = j;
                if !text.is_empty() {
                    out.push(Node::Atom { text, negated });
                }
            }
        }
    }
    match close {
        Some(c) => Err(format!("missing closing {c:?} in the query")),
        None => Ok(out),
    }
}

fn parse_span_ms(v: &str) -> Option<i64> {
    let (num, unit) = v.split_at(v.len().checked_sub(1)?);
    let n: i64 = num.parse().ok().filter(|n| *n >= 0)?;
    let day = 86_400_000i64;
    Some(match unit {
        "d" => n * day,
        "m" => n * 30 * day,
        "y" => n * 365 * day,
        _ => return None,
    })
}

enum Lowered {
    Clause(Clause),
    Unsupported(String),
}

fn lower_atom(text: &str, negated: bool) -> Lowered {
    let (key, val) = match text.split_once(':') {
        Some((k, v)) if !k.is_empty() && k.chars().all(|c| c.is_ascii_alphabetic() || c == '_') => {
            (Some(k.to_ascii_lowercase()), v)
        }
        _ => (None, text),
    };
    let base = match key.as_deref() {
        None => Clause::Text(val.to_owned()),
        Some("from") if !val.is_empty() => Clause::From(val.to_owned()),
        Some("subject") if !val.is_empty() => Clause::Subject(val.to_owned()),
        Some(_) => {
            return Lowered::Unsupported(format!("{}{text}", if negated { "-" } else { "" }))
        }
    };
    Lowered::Clause(if negated {
        Clause::Not(Box::new(base))
    } else {
        base
    })
}

fn lower_items(items: &[Node], query: &str) -> Result<Vec<Clause>, String> {
    items.iter().map(|n| lower_node(n, query)).collect()
}

fn describe(n: &Node) -> String {
    match n {
        Node::Atom { text, negated } => format!("{}{text}", if *negated { "-" } else { "" }),
        Node::Group { or, items } => format!(
            "{}{}{}",
            if *or { "{" } else { "(" },
            items.iter().map(describe).collect::<Vec<_>>().join(" "),
            if *or { "}" } else { ")" }
        ),
    }
}

fn lower_node(n: &Node, query: &str) -> Result<Clause, String> {
    match n {
        Node::Atom { text, negated } => match lower_atom(text, *negated) {
            Lowered::Clause(c) => Ok(c),
            Lowered::Unsupported(t) => Err(t),
        },
        Node::Group { or: false, items } => Ok(Clause::And(lower_items(items, query)?)),
        Node::Group { or: true, items } => {
            let mut kept = vec![];
            for it in items {
                match lower_node(it, query) {
                    Ok(c) => kept.push(c),
                    Err(term) => {
                        let term = if term.is_empty() { describe(it) } else { term };
                        eprintln!(
                            "{}",
                            json!({"event": "apple_mail.query_term_unsupported", "term": term, "query": query, "in": "or_group", "action": "dropped"})
                        );
                    }
                }
            }
            if kept.is_empty() {
                return Err(format!(
                    "{}: none of the terms in this OR group can be evaluated in Apple Mail",
                    describe(n)
                ));
            }
            Ok(Clause::Or(kept))
        }
    }
}

/// Parses `query` (Gmail syntax subset). `now_ms` anchors `newer_than:` / `older_than:`.
pub fn parse(query: &str, now_ms: i64) -> Result<Filter, String> {
    let fail = |m: String| format!("apple_mail: cannot evaluate the query {query:?}: {m}");
    let chars: Vec<char> = query.chars().collect();
    let mut i = 0;
    let nodes = tokenize_group(&chars, &mut i, None).map_err(&fail)?;
    let (mut inbox, mut neg) = (false, std::collections::BTreeSet::<String>::new());
    let (mut after, mut before) = (None::<i64>, None::<i64>);
    let mut clauses = vec![];
    for n in &nodes {
        if let Node::Atom { text, negated } = n {
            let lower = text.to_ascii_lowercase();
            if let Some(w) = lower.strip_prefix("in:") {
                match (w, *negated) {
                    ("inbox", false) => inbox = true,
                    ("inbox" | "spam" | "trash" | "drafts" | "sent", true) => {
                        neg.insert(w.to_owned());
                    }
                    _ => {
                        return Err(fail(format!(
                            "{}{text} is not supported (only in:inbox and the archive set -in:inbox -in:spam -in:trash -in:drafts -in:sent)",
                            if *negated { "-" } else { "" }
                        )))
                    }
                }
                continue;
            }
            let time_arg = |k: &str| lower.strip_prefix(k).map(str::to_owned);
            if !*negated {
                if let Some(v) = time_arg("after:") {
                    let secs: i64 = v
                        .parse()
                        .map_err(|_| fail(format!("{text}: after: needs unix seconds")))?;
                    after = Some(after.map_or(secs * 1000, |a| a.max(secs * 1000)));
                    continue;
                }
                if let Some(v) = time_arg("before:") {
                    let secs: i64 = v
                        .parse()
                        .map_err(|_| fail(format!("{text}: before: needs unix seconds")))?;
                    before = Some(before.map_or(secs * 1000, |b| b.min(secs * 1000)));
                    continue;
                }
                if let Some(v) = time_arg("newer_than:") {
                    let span = parse_span_ms(&v).ok_or_else(|| {
                        fail(format!("{text}: newer_than: needs a number and d, m or y"))
                    })?;
                    after = Some(after.map_or(now_ms - span, |a| a.max(now_ms - span)));
                    continue;
                }
                if let Some(v) = time_arg("older_than:") {
                    let span = parse_span_ms(&v).ok_or_else(|| {
                        fail(format!("{text}: older_than: needs a number and d, m or y"))
                    })?;
                    before = Some(before.map_or(now_ms - span, |b| b.min(now_ms - span)));
                    continue;
                }
            }
        }
        match lower_node(n, query) {
            Ok(c) => clauses.push(c),
            Err(term) => {
                let term = if term.is_empty() { describe(n) } else { term };
                return Err(fail(format!("{term} cannot be evaluated in Apple Mail (supported: in:inbox, the archive set, after:, before:, newer_than:, older_than:, from:, subject:, plain words, ( ) and {{ }})")));
            }
        }
    }
    let full_archive = ["inbox", "spam", "trash", "drafts", "sent"]
        .iter()
        .all(|k| neg.contains(*k));
    let scope = match (inbox, neg.is_empty(), full_archive) {
        (true, true, _) => Scope::Inbox,
        (true, false, _) => return Err(fail("in:inbox together with -in: terms is contradictory".into())),
        (false, false, true) => Scope::Archive,
        (false, false, false) => {
            return Err(fail(format!(
                "-in: terms {neg:?} are not the complete archive set -in:inbox -in:spam -in:trash -in:drafts -in:sent"
            )))
        }
        (false, true, _) => {
            return Err(fail(
                "no mailbox scope: add in:inbox or the archive set -in:inbox -in:spam -in:trash -in:drafts -in:sent".into(),
            ))
        }
    };
    Ok(Filter {
        scope,
        after_ms: after,
        before_ms: before,
        clauses,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    const NOW: i64 = 1_800_000_000_000;
    fn ok(q: &str) -> Filter {
        parse(q, NOW).unwrap_or_else(|e| panic!("{q}: {e}"))
    }

    #[test]
    fn every_query_scout_uses() {
        let f = ok("in:inbox newer_than:7d");
        assert_eq!(
            (f.scope, f.after_ms, f.before_ms, f.clauses.len()),
            (Scope::Inbox, Some(NOW - 7 * 86_400_000), None, 0)
        );
        let f = ok("in:inbox after:1794996400");
        assert_eq!(
            (f.scope, f.after_ms),
            (Scope::Inbox, Some(1_794_996_400_000))
        );
        assert_eq!(ok("in:inbox after:0").after_ms, Some(0));
        let f = ok("-in:inbox -in:spam -in:trash -in:drafts -in:sent");
        assert_eq!((f.scope, f.clauses.len()), (Scope::Archive, 0));
        let f = ok("in:inbox newer_than:7d");
        assert_eq!(f.scope, Scope::Inbox);
    }

    #[test]
    fn archived_query_with_user_text() {
        let q = crate::scout_mail::archived_query(Some("invoice  \"acme corp\""));
        let f = ok(&q);
        assert_eq!(f.scope, Scope::Archive);
        assert_eq!(
            f.clauses,
            vec![Clause::And(vec![
                Clause::Text("invoice".into()),
                Clause::Text("acme corp".into())
            ])]
        );
        // The user's text cannot widen the search: `) OR in:inbox (` is neutralised by archived_query.
        let evil = crate::scout_mail::archived_query(Some(") OR in:inbox ("));
        assert!(
            parse(&evil, NOW).is_err(),
            "in:inbox next to -in:inbox is contradictory: {evil}"
        );
    }

    #[test]
    fn newsletter_poll_query_drops_unsupported_term_in_the_or_group() {
        let f = ok("in:inbox {category:promotions unsubscribe newsletter digest}");
        assert_eq!(f.scope, Scope::Inbox);
        assert_eq!(
            f.clauses,
            vec![Clause::Or(vec![
                Clause::Text("unsubscribe".into()),
                Clause::Text("newsletter".into()),
                Clause::Text("digest".into())
            ])]
        );
    }

    #[test]
    fn unsupported_standalone_term_is_a_loud_error_naming_it() {
        for (q, term) in [
            ("in:inbox category:promotions", "category:promotions"),
            ("in:inbox label:work", "label:work"),
            ("in:inbox has:attachment", "has:attachment"),
            ("in:inbox -label:x", "-label:x"),
        ] {
            let e = parse(q, NOW).unwrap_err();
            assert!(e.contains(term) && e.starts_with("apple_mail:"), "{q}: {e}");
        }
        // inside an AND group too
        assert!(parse("in:inbox (foo label:x)", NOW)
            .unwrap_err()
            .contains("label:x"));
        // an OR group with nothing evaluable
        assert!(parse("in:inbox {category:promotions label:x}", NOW)
            .unwrap_err()
            .contains("OR group"));
    }

    #[test]
    fn scope_rules() {
        assert!(parse("newer_than:7d", NOW)
            .unwrap_err()
            .contains("no mailbox scope"));
        assert!(parse("", NOW).is_err());
        assert!(parse("-in:inbox", NOW)
            .unwrap_err()
            .contains("complete archive set"));
        assert!(parse("in:sent", NOW).is_err());
        assert!(parse("in:inbox -in:trash", NOW)
            .unwrap_err()
            .contains("contradictory"));
    }

    #[test]
    fn groups_words_quotes_and_field_terms() {
        let f = ok("in:inbox (alpha beta) {gamma \"delta epsilon\"} from:bob -spam subject:Report");
        assert_eq!(
            f.clauses,
            vec![
                Clause::And(vec![
                    Clause::Text("alpha".into()),
                    Clause::Text("beta".into())
                ]),
                Clause::Or(vec![
                    Clause::Text("gamma".into()),
                    Clause::Text("delta epsilon".into())
                ]),
                Clause::From("bob".into()),
                Clause::Not(Box::new(Clause::Text("spam".into()))),
                Clause::Subject("Report".into()),
            ]
        );
        assert!(parse("in:inbox (alpha", NOW).is_err());
        assert!(parse("in:inbox alpha)", NOW).is_err());
        assert!(parse("in:inbox \"alpha", NOW).is_err());
        assert!(parse("in:inbox -(a b)", NOW).is_err());
    }

    #[test]
    fn time_terms() {
        assert_eq!(
            ok("in:inbox newer_than:2m").after_ms,
            Some(NOW - 60 * 86_400_000)
        );
        assert_eq!(
            ok("in:inbox older_than:1y").before_ms,
            Some(NOW - 365 * 86_400_000)
        );
        assert_eq!(ok("in:inbox before:100").before_ms, Some(100_000));
        assert!(parse("in:inbox newer_than:x", NOW).is_err());
        assert!(parse("in:inbox after:soon", NOW).is_err());
        // the tightest bound wins
        assert_eq!(ok("in:inbox after:100 after:200").after_ms, Some(200_000));
    }

    #[test]
    fn clause_json_shape() {
        let f = ok("in:inbox {a -b}");
        assert_eq!(
            f.clauses[0].to_json(),
            json!({"t": "or", "c": [{"t": "text", "v": "a"}, {"t": "not", "c": {"t": "text", "v": "b"}}]})
        );
    }
}
