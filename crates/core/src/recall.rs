//! Local, evidence-linked recall. Reads the host snapshot without changing history or
//! contacting a model. Project scope is selected by the caller, never inferred from text.
use crate::runtime::{Message, Session};
use serde::Serialize;
use std::collections::BTreeSet;

pub fn terms(text: &str) -> BTreeSet<String> {
    text.split(|c: char| !c.is_alphanumeric())
        .filter(|s| !s.is_empty())
        .map(|s| singular(&s.to_lowercase()))
        .collect()
}

/// Folds simple English plurals so `video` and `videos` match. Applied to query and indexed tokens
/// alike; tokens of three characters or fewer are left alone.
fn singular(token: &str) -> String {
    if token.chars().count() <= 3 {
        return token.to_owned();
    }
    if let Some(stem) = token.strip_suffix("ies") {
        if !stem.is_empty() {
            return format!("{stem}y");
        }
    }
    for tail in ["sses", "xes", "zes", "ches", "shes"] {
        if token.ends_with(tail) {
            return token[..token.len() - 2].to_owned();
        }
    }
    if token.ends_with('s')
        && !token.ends_with("ss")
        && !token.ends_with("us")
        && !token.ends_with("is")
    {
        return token[..token.len() - 1].to_owned();
    }
    token.to_owned()
}

struct Query {
    wanted: BTreeSet<String>,
    phrase: String,
}
impl Query {
    fn new(text: &str) -> Self {
        Self {
            wanted: terms(text),
            phrase: text.trim().to_lowercase(),
        }
    }
    fn relevance(&self, text: &str) -> usize {
        if self.wanted.is_empty() {
            return 0;
        }
        let found = terms(text);
        let hits = self.wanted.intersection(&found).count();
        if hits == 0 {
            return 0;
        }
        let phrase = text.to_lowercase().contains(&self.phrase);
        hits * 10 + usize::from(hits == self.wanted.len()) * 20 + usize::from(phrase) * 10
    }
}

/// Whole tokens prevent e.g. `mail` matching unrelated `thumbnail` text.
pub fn relevance(query: &str, text: &str) -> usize {
    Query::new(query).relevance(text)
}

#[derive(Serialize, Debug)]
pub struct Hit {
    pub thread: String,
    pub link: String,
    pub project: String,
    pub account: String,
    pub title: String,
    pub message_id: String,
    /// Offset accepted by freddai_read_thread for expanding the source evidence.
    pub message_offset: usize,
    pub role: String,
    pub excerpt: String,
    pub truncated: bool,
    pub thread_updated: u64,
    pub automated: bool,
    pub score: usize,
}

fn excerpt(text: &str, query: &str) -> (String, bool) {
    const CAP: usize = 1200;
    let chars: Vec<char> = text.chars().collect();
    if chars.len() <= CAP {
        return (text.into(), false);
    }
    let wanted = terms(query);
    let mut start = 0;
    let mut word_start = 0;
    for end in 0..=chars.len() {
        if end == chars.len() || !chars[end].is_alphanumeric() {
            if word_start < end
                && wanted.contains(&singular(
                    &chars[word_start..end]
                        .iter()
                        .collect::<String>()
                        .to_lowercase(),
                ))
            {
                start = word_start.saturating_sub(180);
                break;
            }
            word_start = end + 1;
        }
    }
    (
        chars[start..(start + CAP).min(chars.len())]
            .iter()
            .collect(),
        true,
    )
}

pub fn search(
    sessions: &[Session],
    query: &str,
    project: Option<&str>,
    account: Option<&str>,
    include_tools: bool,
    limit: usize,
) -> Vec<Hit> {
    let Some(mut search) = Search::new(query, project, account, include_tools, limit) else {
        return Vec::new();
    };
    for s in sessions {
        let items: Vec<(usize, &Message)> = s.messages.iter().enumerate().collect();
        search.add(s, &items);
    }
    search.finish()
}

/// Streaming search: threads are fed one at a time (`add`), so a whole-history search never needs
/// every transcript in memory. Only each thread's best three candidates (with excerpts) are kept,
/// which is exactly what the final ranking can use (at most three hits per thread).
pub struct Search<'q> {
    prepared: Query,
    query: &'q str,
    project: Option<&'q str>,
    account: Option<&'q str>,
    include_tools: bool,
    limit: usize,
    /// (score, automated, updated, thread id, offset, hit)
    kept: Vec<(usize, bool, u64, String, usize, Hit)>,
}
impl<'q> Search<'q> {
    pub fn new(
        query: &'q str,
        project: Option<&'q str>,
        account: Option<&'q str>,
        include_tools: bool,
        limit: usize,
    ) -> Option<Self> {
        let prepared = Query::new(query);
        if prepared.wanted.is_empty() || limit == 0 {
            return None;
        }
        Some(Self {
            prepared,
            query,
            project,
            account,
            include_tools,
            limit,
            kept: Vec::new(),
        })
    }
    /// Message roles a caller must supply.
    pub fn roles(&self) -> &'static [&'static str] {
        if self.include_tools {
            &["user", "assistant", "tool"]
        } else {
            &["user", "assistant"]
        }
    }
    pub fn wants(&self, s: &Session) -> bool {
        s.deleted_at.is_none()
            && !s.private
            && !s
                .origin
                .as_ref()
                .is_some_and(|o| crate::runtime::is_hidden_analysis_kind(&o.kind))
            && self.project.is_none_or(|p| p == s.project)
            && self.account.is_none_or(|a| a == s.account)
    }
    /// One thread's messages as (position in the thread, message).
    pub fn add(&mut self, s: &Session, messages: &[(usize, &Message)]) {
        if !self.wants(s) {
            return;
        }
        let automated = s.schedule_id.is_some() || s.options.scheduled;
        let mut candidates: Vec<(usize, usize, &Message)> = Vec::new();
        for (offset, m) in messages {
            if !matches!(m.role.as_str(), "user" | "assistant")
                && !(self.include_tools && m.role == "tool")
            {
                continue;
            }
            let score = self.prepared.relevance(m.text.as_str());
            if score > 0 {
                candidates.push((score, *offset, m));
            }
        }
        // Inside one thread the global order reduces to score, then position.
        candidates.sort_by(|a, b| b.0.cmp(&a.0).then(a.1.cmp(&b.1)));
        for (score, offset, m) in candidates.into_iter().take(3) {
            let (excerpt, truncated) = excerpt(m.text.as_str(), self.query);
            let hit = Hit {
                thread: s.id.clone(),
                link: format!("freddai://thread/{}", s.id),
                project: s.project.clone(),
                account: s.account.clone(),
                title: s.title.clone(),
                message_id: m.id.clone(),
                message_offset: offset,
                role: m.role.clone(),
                excerpt,
                truncated,
                thread_updated: s.updated,
                automated,
                score,
            };
            self.kept
                .push((score, automated, s.updated, s.id.clone(), offset, hit));
        }
    }
    pub fn finish(mut self) -> Vec<Hit> {
        self.kept.sort_by(|a, b| {
            b.0.cmp(&a.0)
                .then(a.1.cmp(&b.1))
                .then(b.2.cmp(&a.2))
                .then(a.3.cmp(&b.3))
                .then(a.4.cmp(&b.4))
        });
        // Repeated schedules must not crowd out diverse source conversations (max three per thread
        // is already guaranteed by `add`).
        self.kept
            .into_iter()
            .take(self.limit.min(50))
            .map(|k| k.5)
            .collect()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    fn session(id: &str, project: &str, text: &str) -> Session {
        serde_json::from_value(json!({"id":id,"project":project,"account":"a","title":id,"status":"done","updated":1,"messages":[{"id":"m1","role":"user","text":text}]})).unwrap()
    }
    #[test]
    fn recall_is_scoped_and_preserves_source_evidence() {
        let a = session("t1", "p1", "We chose SQLite for durable recovery.");
        let b = session("t2", "p2", "We chose SQLite for durable recovery.");
        let hits = search(
            &[a, b],
            "durable recovery",
            Some("p1"),
            Some("a"),
            false,
            10,
        );
        assert_eq!(hits.len(), 1);
        assert_eq!(hits[0].thread, "t1");
        assert_eq!(hits[0].message_id, "m1");
        assert_eq!(hits[0].message_offset, 0);
        assert!(hits[0].excerpt.contains("SQLite"));
    }
    #[test]
    fn excludes_deleted_hidden_reasoning_and_optional_tools() {
        let mut a = session("deleted", "p", "recovery");
        a.deleted_at = Some(1);
        let mut b = session("hidden", "p", "recovery");
        b.origin = Some(crate::runtime::Origin {
            kind: crate::runtime::HIDDEN_ANALYSIS.into(),
            thread: None,
        });
        let mut c = session("reasoning", "p", "recovery");
        c.messages[0].role = "reasoning".into();
        let mut d = session("tool", "p", "recovery");
        d.messages[0].role = "tool".into();
        let sessions = vec![a, b, c, d];
        assert!(search(&sessions, "recovery", Some("p"), None, false, 10).is_empty());
        assert_eq!(
            search(&sessions, "recovery", Some("p"), None, true, 10).len(),
            1
        );
        assert!(search(&sessions, "recovery", Some("p"), Some("other"), true, 10).is_empty());
    }
    #[test]
    fn limits_preserve_diverse_sources_and_exact_message_offsets() {
        let mut first = session("first", "p", "recall source");
        first.updated = 2;
        for i in 1..6 {
            let mut message = first.messages[0].clone();
            message.id = format!("m{i}");
            first.messages.push(message);
        }
        let sessions = [first, session("second", "p", "recall source")];
        let hits = search(&sessions, "recall", None, None, false, 50);
        assert_eq!(hits.len(), 4);
        assert_eq!(
            hits.iter().map(|h| h.message_offset).collect::<Vec<_>>(),
            vec![0, 1, 2, 0]
        );
        assert_eq!(hits[3].thread, "second");
        assert!(search(&sessions, "recall", None, None, false, 0).is_empty());
        assert_eq!(search(&sessions, "recall", None, None, false, 2).len(), 2);
    }
    #[test]
    fn human_evidence_wins_ties_and_unicode_excerpts_keep_the_match() {
        let mut auto = session("auto", "p", "café recovery");
        auto.options.scheduled = true;
        auto.updated = 100;
        let human = session("human", "p", "café recovery");
        assert_eq!(
            search(&[auto, human], "café recovery", None, None, false, 1)[0].thread,
            "human"
        );
        let long = format!("{} café recovery {}", "界".repeat(2000), "é".repeat(2000));
        let (snippet, cut) = excerpt(&long, "recovery");
        assert!(cut && snippet.contains("recovery"));
        assert!(snippet.chars().count() <= 1200);
        assert_eq!(relevance("mail", "thumbnail"), 0);
    }
    #[test]
    fn simple_plurals_match_in_both_directions() {
        assert!(relevance("video", "We edited the videos together") > 0);
        assert!(relevance("videos", "Export the video now") > 0);
        assert!(relevance("queries", "one query") > 0 && relevance("query", "many queries") > 0);
        assert!(relevance("box", "two boxes") > 0 && relevance("boxes", "one box") > 0);
        assert!(relevance("page", "landing pages") > 0);
        // Short words, double-s and -us/-is words keep their form.
        assert_eq!(singular("bus"), "bus");
        assert_eq!(singular("class"), "class");
        assert_eq!(singular("status"), "status");
        assert_eq!(singular("analysis"), "analysis");
        assert_eq!(relevance("mail", "thumbnail"), 0);
        let hits = search(
            &[session("t", "p", "Rendered the videos last night")],
            "video",
            None,
            None,
            false,
            5,
        );
        assert_eq!(hits.len(), 1);
    }
}
