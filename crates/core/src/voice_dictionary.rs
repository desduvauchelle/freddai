//! User-editable voice transcription dictionary: "heard" spellings (speech-to-text mishearings) mapped to the
//! spelling the user wants. Stored at `<root>/voice/dictionary.json`; applied to dictation and voice calls only.

use regex::Regex;
use serde::{Deserialize, Serialize};
use std::fs;
use std::path::{Path, PathBuf};
use std::collections::HashMap;
use std::sync::{Arc, Mutex};

pub const MAX_RULES: usize = 500;
const MAX_TEXT: usize = 100;
const MAX_KEEP_ENTRY: usize = 50;
const MAX_KEEP_ENTRIES: usize = 20;

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DictionaryRule {
    pub id: String,
    pub heard: String,
    pub replacement: String,
    pub enabled: bool,
    /// Preceding word(s) that mean "this is genuine, leave it", e.g. ["AWS", "Amazon"].
    pub keep_after: Vec<String>,
    /// "seed" | "settings" | "agent"
    pub source: String,
    pub created_at: i64,
    pub updated_at: i64,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct RuleInput {
    pub heard: String,
    pub replacement: String,
    pub enabled: Option<bool>,
    pub keep_after: Option<Vec<String>>,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct RulePatch {
    pub heard: Option<String>,
    pub replacement: Option<String>,
    pub enabled: Option<bool>,
    pub keep_after: Option<Vec<String>>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Hit {
    pub rule_id: String,
    /// The exact source text that matched.
    pub heard: String,
    pub replacement: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Applied {
    pub text: String,
    pub hits: Vec<Hit>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Store {
    #[serde(default = "one")]
    version: u32,
    #[serde(default)]
    seeded: bool,
    #[serde(default)]
    rules: Vec<DictionaryRule>,
}

fn one() -> u32 {
    1
}

fn now_ms() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

fn new_id() -> String {
    format!("vd_{}", &uuid::Uuid::new_v4().simple().to_string()[..10])
}

fn file_path(root: &Path) -> PathBuf {
    root.join("voice").join("dictionary.json")
}

fn seed_rules() -> Vec<DictionaryRule> {
    let now = now_ms();
    [("RDS CLI", "Ardia CLI"), ("RDI CLI", "Ardia CLI")]
        .into_iter()
        .map(|(heard, replacement)| DictionaryRule {
            id: new_id(),
            heard: heard.into(),
            replacement: replacement.into(),
            enabled: true,
            keep_after: vec!["AWS".into(), "Amazon".into()],
            source: "seed".into(),
            created_at: now,
            updated_at: now,
        })
        .collect()
}

/// Lowercase with whitespace, dots and hyphens removed (the spellings the matcher treats as the same); other
/// symbols are kept so "C++" and "C" are different rules. The key used to spot duplicate rules.
fn normalize(s: &str) -> String {
    s.chars()
        .filter(|c| !c.is_whitespace() && *c != '.' && *c != '-')
        .flat_map(|c| c.to_lowercase())
        .collect()
}

// ------------------------------------------------------------------ persistence

static PROCESS_LOCK: Mutex<()> = Mutex::new(());

fn write_atomic(path: &Path, store: &Store) -> Result<(), String> {
    let dir = path.parent().ok_or("dictionary path has no parent")?;
    let json = serde_json::to_string_pretty(store).map_err(|e| e.to_string())?;
    let tmp = dir.join(format!(".dictionary.json.tmp-{}", uuid::Uuid::new_v4().simple()));
    fs::write(&tmp, json).map_err(|e| format!("Could not write {}: {e}", tmp.display()))?;
    fs::rename(&tmp, path).map_err(|e| {
        let _ = fs::remove_file(&tmp);
        format!("Could not replace {}: {e}", path.display())
    })
}

/// Run `f` on the loaded store under the process mutex and an advisory file lock; save if it changed anything.
fn transact<T>(root: &Path, f: impl FnOnce(&mut Store) -> Result<T, String>) -> Result<T, String> {
    use fs2::FileExt;
    let _guard = PROCESS_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let path = file_path(root);
    let dir = path.parent().ok_or("dictionary path has no parent")?;
    fs::create_dir_all(dir).map_err(|e| format!("Could not create {}: {e}", dir.display()))?;
    let lock = fs::OpenOptions::new()
        .create(true)
        .truncate(false)
        .write(true)
        .open(dir.join("dictionary.lock"))
        .map_err(|e| format!("Could not open the dictionary lock in {}: {e}", dir.display()))?;
    lock.lock_exclusive()
        .map_err(|e| format!("Could not lock the voice dictionary: {e}"))?;
    let result = (|| {
        let mut dirty = false;
        let mut store = match fs::read_to_string(&path) {
            Ok(raw) => serde_json::from_str::<Store>(&raw).map_err(|e| {
                format!(
                    "The voice dictionary at {} is not valid JSON ({e}); fix or delete the file. It was left untouched.",
                    path.display()
                )
            })?,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
                dirty = true;
                Store { version: 1, seeded: true, rules: seed_rules() }
            }
            Err(e) => return Err(format!("Could not read {}: {e}", path.display())),
        };
        let before = serde_json::to_string(&store).map_err(|e| e.to_string())?;
        let out = f(&mut store)?;
        if dirty || serde_json::to_string(&store).map_err(|e| e.to_string())? != before {
            write_atomic(&path, &store)?;
        }
        Ok(out)
    })();
    let _ = FileExt::unlock(&lock);
    result
}

// ------------------------------------------------------------------ validation

fn clean_text(field: &str, value: &str, max: usize) -> Result<String, String> {
    let v = value.trim();
    if v.is_empty() {
        return Err(format!("{field} must not be empty"));
    }
    if v.chars().count() > max {
        return Err(format!("{field} must be at most {max} characters"));
    }
    Ok(v.to_string())
}

fn clean_heard(value: &str) -> Result<String, String> {
    let v = clean_text("heard", value, MAX_TEXT)?;
    if !v.chars().any(|c| c.is_alphanumeric()) {
        return Err("heard must contain at least one letter or digit".into());
    }
    check_regex(&v, REGEX_SIZE_LIMIT)?;
    Ok(v)
}

fn clean_keep_after(list: &[String]) -> Result<Vec<String>, String> {
    if list.len() > MAX_KEEP_ENTRIES {
        return Err(format!("keep_after must have at most {MAX_KEEP_ENTRIES} entries"));
    }
    list.iter()
        .enumerate()
        .map(|(i, e)| clean_text(&format!("keep_after[{i}]"), e, MAX_KEEP_ENTRY))
        .collect()
}

fn check_duplicate(rules: &[DictionaryRule], heard: &str, except: Option<&str>) -> Result<(), String> {
    let key = normalize(heard);
    match rules.iter().find(|r| Some(r.id.as_str()) != except && normalize(&r.heard) == key) {
        Some(r) => Err(format!(
            "heard \"{heard}\" duplicates existing rule {} (\"{}\")",
            r.id, r.heard
        )),
        None => Ok(()),
    }
}

fn no_rule(id: &str) -> String {
    format!("No dictionary rule with id {id}")
}

// ------------------------------------------------------------------ public CRUD

pub fn list(root: &Path) -> Result<Vec<DictionaryRule>, String> {
    transact(root, |s| Ok(s.rules.clone()))
}

pub fn add(root: &Path, input: RuleInput, source: &str) -> Result<DictionaryRule, String> {
    let heard = clean_heard(&input.heard)?;
    let replacement = clean_text("replacement", &input.replacement, MAX_TEXT)?;
    let keep_after = clean_keep_after(&input.keep_after.unwrap_or_default())?;
    transact(root, |s| {
        if s.rules.len() >= MAX_RULES {
            return Err(format!("The dictionary is full ({MAX_RULES} rules)"));
        }
        check_duplicate(&s.rules, &heard, None)?;
        let now = now_ms();
        let rule = DictionaryRule {
            id: new_id(),
            heard,
            replacement,
            enabled: input.enabled.unwrap_or(true),
            keep_after,
            source: source.to_string(),
            created_at: now,
            updated_at: now,
        };
        s.rules.push(rule.clone());
        Ok(rule)
    })
}

pub fn update(root: &Path, id: &str, patch: RulePatch) -> Result<DictionaryRule, String> {
    let heard = patch.heard.as_deref().map(clean_heard).transpose()?;
    let replacement = patch
        .replacement
        .as_deref()
        .map(|v| clean_text("replacement", v, MAX_TEXT))
        .transpose()?;
    let keep_after = patch.keep_after.as_deref().map(clean_keep_after).transpose()?;
    transact(root, |s| {
        let idx = s.rules.iter().position(|r| r.id == id).ok_or_else(|| no_rule(id))?;
        if let Some(h) = &heard {
            check_duplicate(&s.rules, h, Some(id))?;
        }
        let r = &mut s.rules[idx];
        if let Some(h) = heard {
            r.heard = h;
        }
        if let Some(v) = replacement {
            r.replacement = v;
        }
        if let Some(v) = keep_after {
            r.keep_after = v;
        }
        if let Some(v) = patch.enabled {
            r.enabled = v;
        }
        r.updated_at = now_ms();
        Ok(r.clone())
    })
}

pub fn remove(root: &Path, id: &str) -> Result<DictionaryRule, String> {
    transact(root, |s| {
        let idx = s.rules.iter().position(|r| r.id == id).ok_or_else(|| no_rule(id))?;
        Ok(s.rules.remove(idx))
    })
}

pub fn find_by_heard(root: &Path, heard: &str) -> Result<Option<DictionaryRule>, String> {
    let key = normalize(heard);
    if key.is_empty() {
        return Ok(None);
    }
    Ok(list(root)?.into_iter().find(|r| normalize(&r.heard) == key))
}

pub fn apply_from_disk(root: &Path, text: &str) -> Result<Applied, String> {
    Ok(apply(&list(root)?, text))
}

// ------------------------------------------------------------------ matching

/// A heard token that is spelled letter by letter: after removing dots, 2-6 letters that are either all
/// uppercase or were written with dots ("R.D.S."). Lowercase words like "free" stay literal.
fn is_acronym_token(token: &str) -> bool {
    let letters: Vec<char> = token.chars().filter(|c| *c != '.').collect();
    let dotted = token.contains('.');
    (2..=6).contains(&letters.len())
        && letters.iter().all(|c| c.is_alphabetic())
        && (dotted || letters.iter().all(|c| c.is_uppercase()))
}

fn token_pattern(token: &str) -> String {
    if !is_acronym_token(token) {
        return regex::escape(token);
    }
    let letters: Vec<String> = token
        .chars()
        .filter(|c| *c != '.')
        .map(|c| regex::escape(&c.to_string()))
        .collect();
    let dotted = format!(r"{}\.?", letters.join(r"\.[\s\-]*"));
    let plain = letters.join(r"[\s.\-]*");
    format!("(?:{dotted}|{plain})")
}

/// Compiled-regex size cap; a rule that exceeds it is invalid.
const REGEX_SIZE_LIMIT: usize = 1 << 20;

/// Build the case-insensitive matcher for a rule's `heard` text (no word boundaries; those are checked by hand).
fn build_regex(heard: &str, size_limit: usize) -> Result<Regex, String> {
    let tokens: Vec<&str> = heard
        .split(|c: char| c.is_whitespace() || c == '-')
        .filter(|t| !t.is_empty())
        .collect();
    if tokens.is_empty() {
        return Err("it has no words".into());
    }
    let body = tokens.iter().map(|t| token_pattern(t)).collect::<Vec<_>>().join(r"[\s,\-]+");
    regex::RegexBuilder::new(&format!("(?i){body}"))
        .size_limit(size_limit)
        .build()
        .map_err(|e| e.to_string())
}

/// Validation for add/update: the error names the `heard` field.
fn check_regex(heard: &str, size_limit: usize) -> Result<(), String> {
    build_regex(heard, size_limit)
        .map(|_| ())
        .map_err(|e| format!("heard \"{heard}\" cannot be matched: {e}"))
}

type Compiled = Result<Arc<Regex>, String>;
static REGEX_CACHE: Mutex<Option<HashMap<(String, usize), Compiled>>> = Mutex::new(None);
const REGEX_CACHE_MAX: usize = 2000;

/// Compiled matcher for `heard`, cached process-wide (compiling is a pure function of the text). The error case is
/// cached too, so an invalid rule is reported once, not on every segment.
fn compiled(heard: &str, size_limit: usize) -> (Compiled, bool) {
    let mut g = REGEX_CACHE.lock().unwrap_or_else(|e| e.into_inner());
    let map = g.get_or_insert_with(HashMap::new);
    let key = (heard.to_string(), size_limit);
    if let Some(c) = map.get(&key) {
        return (c.clone(), false);
    }
    if map.len() >= REGEX_CACHE_MAX {
        map.clear();
    }
    let c = build_regex(heard, size_limit).map(Arc::new);
    map.insert(key, c.clone());
    (c, true)
}

fn words(s: &str) -> Vec<String> {
    s.split(|c: char| !c.is_alphanumeric())
        .filter(|w| !w.is_empty())
        .map(|w| w.to_lowercase())
        .collect()
}

/// Words with each run of single-letter words joined, so "A.W.S." and "A W S" both read as "aws".
fn merged_words(s: &str) -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    let mut in_run = false;
    for w in words(s) {
        if w.chars().count() == 1 {
            if in_run {
                out.last_mut().expect("run has a word").push_str(&w);
            } else {
                out.push(w);
            }
            in_run = true;
        } else {
            out.push(w);
            in_run = false;
        }
    }
    out
}

/// The part of `before` after its last sentence end: `.` `!` `?` followed by whitespace. A dot inside a
/// letter-dot acronym ("A.W.S. ") is not a sentence end.
fn since_sentence_end(before: &str) -> &str {
    let chars: Vec<(usize, char)> = before.char_indices().collect();
    let mut cut = 0;
    for (i, &(idx, c)) in chars.iter().enumerate() {
        if !matches!(c, '.' | '!' | '?') || !chars.get(i + 1).is_some_and(|(_, n)| n.is_whitespace()) {
            continue;
        }
        if c == '.' && i >= 2 && chars[i - 1].1.is_alphabetic() && chars[i - 2].1 == '.' {
            continue;
        }
        cut = idx + c.len_utf8();
    }
    &before[cut..]
}

fn kept_by_preceding(before: &str, keep_after: &[String]) -> bool {
    if keep_after.is_empty() {
        return false;
    }
    let prior = merged_words(since_sentence_end(before));
    keep_after.iter().any(|entry| {
        let want = merged_words(entry);
        !want.is_empty() && prior.len() >= want.len() && prior[prior.len() - want.len()..] == want[..]
    })
}

struct Candidate {
    start: usize,
    end: usize,
    rule: usize,
}

/// Apply the enabled rules to `text` in one left-to-right pass (longest match wins at a position, the output is
/// never rescanned). Text with no hits comes back identical.
pub fn apply(rules: &[DictionaryRule], text: &str) -> Applied {
    apply_with_context(rules, "", text)
}

/// Like [`apply`] for one piece of a longer transcript: `preceding` is the text before it, used only for the
/// keepAfter check ("AWS" | "RDS CLI" across a boundary stays kept). Only the tail of `preceding` is read.
pub fn apply_with_context(rules: &[DictionaryRule], preceding: &str, text: &str) -> Applied {
    apply_impl(rules, preceding, text, REGEX_SIZE_LIMIT).0
}

const CONTEXT_TAIL_CHARS: usize = 200;

/// Returns the result and the `(rule id, error)` of every enabled rule whose regex does not compile.
fn apply_impl(
    rules: &[DictionaryRule],
    preceding: &str,
    text: &str,
    size_limit: usize,
) -> (Applied, Vec<(String, String)>) {
    let tail_start = preceding
        .char_indices()
        .rev()
        .nth(CONTEXT_TAIL_CHARS - 1)
        .map_or(0, |(i, _)| i);
    let preceding = &preceding[tail_start..];
    let mut invalid = Vec::new();
    let mut candidates: Vec<Candidate> = Vec::new();
    for (idx, rule) in rules.iter().enumerate() {
        if !rule.enabled {
            continue;
        }
        let (re, fresh) = compiled(&rule.heard, size_limit);
        let re = match re {
            Ok(re) => re,
            Err(error) => {
                if fresh {
                    eprintln!("voice_dictionary_rule_invalid id={} error={}", rule.id, error.replace(['\n', '\r'], " "));
                }
                invalid.push((rule.id.clone(), error));
                continue;
            }
        };
        let mut pos = 0;
        while pos <= text.len() {
            let Some(m) = re.find_at(text, pos) else { break };
            let (start, end) = (m.start(), m.end());
            let before_ok = text[..start].chars().next_back().is_none_or(|c| !c.is_alphanumeric());
            let after_ok = text[end..].chars().next().is_none_or(|c| !c.is_alphanumeric());
            if before_ok && after_ok && end > start {
                let kept = if rule.keep_after.is_empty() {
                    false
                } else if preceding.is_empty() {
                    kept_by_preceding(&text[..start], &rule.keep_after)
                } else {
                    kept_by_preceding(&format!("{preceding} {}", &text[..start]), &rule.keep_after)
                };
                if !kept {
                    candidates.push(Candidate { start, end, rule: idx });
                }
                pos = end;
            } else {
                // Not a whole-word match: retry from the next character after the start.
                pos = start + text[start..].chars().next().map_or(1, char::len_utf8);
            }
        }
    }
    candidates.sort_by(|a, b| a.start.cmp(&b.start).then(b.end.cmp(&a.end)).then(a.rule.cmp(&b.rule)));
    let mut out = String::with_capacity(text.len());
    let mut hits = Vec::new();
    let mut cursor = 0;
    for c in &candidates {
        if c.start < cursor {
            continue;
        }
        let rule = &rules[c.rule];
        out.push_str(&text[cursor..c.start]);
        out.push_str(&rule.replacement);
        hits.push(Hit {
            rule_id: rule.id.clone(),
            heard: text[c.start..c.end].to_string(),
            replacement: rule.replacement.clone(),
        });
        cursor = c.end;
    }
    if hits.is_empty() {
        return (Applied { text: text.to_string(), hits }, invalid);
    }
    out.push_str(&text[cursor..]);
    (Applied { text: out, hits }, invalid)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn tmp() -> PathBuf {
        let p = std::env::temp_dir().join(format!("freddai-vd-{}", uuid::Uuid::new_v4().simple()));
        fs::create_dir_all(&p).unwrap();
        p
    }

    fn rule(heard: &str, replacement: &str, keep: &[&str]) -> DictionaryRule {
        DictionaryRule {
            id: format!("vd_{}", heard.replace(' ', "_")),
            heard: heard.into(),
            replacement: replacement.into(),
            enabled: true,
            keep_after: keep.iter().map(|s| s.to_string()).collect(),
            source: "settings".into(),
            created_at: 0,
            updated_at: 0,
        }
    }

    fn seeds() -> Vec<DictionaryRule> {
        let mut r = vec![rule("RDS CLI", "Ardia CLI", &["AWS", "Amazon"]), rule("RDI CLI", "Ardia CLI", &["AWS", "Amazon"])];
        r[1].id = "vd_rdi".into();
        r
    }

    fn run(text: &str) -> String {
        apply(&seeds(), text).text
    }

    #[test]
    fn matches_spaced_dotted_and_case_variants() {
        for v in ["RDS CLI", "rds cli", "Rds Cli", "R D S CLI", "R.D.S. CLI", "r-d-s cli", "RDS C L I", "R.D.S. C.L.I.", "RDS-CLI", "RDS, CLI"] {
            assert_eq!(run(&format!("use {v} now")), "use Ardia CLI now", "{v}");
        }
        assert_eq!(run("R.D.I. C.L.I."), "Ardia CLI");
        assert_eq!(run("rdi cli"), "Ardia CLI");
        assert_eq!(run("R D I CLI"), "Ardia CLI");
    }

    #[test]
    fn whole_word_boundaries_and_punctuation() {
        assert_eq!(run("RDS CLIs"), "RDS CLIs");
        assert_eq!(run("xRDS CLI"), "xRDS CLI");
        assert_eq!(run("RDS CLI2"), "RDS CLI2");
        assert_eq!(run("RDS CLI."), "Ardia CLI.");
        assert_eq!(run("(RDS CLI)"), "(Ardia CLI)");
        assert_eq!(run("RDS CLI, then"), "Ardia CLI, then");
        assert_eq!(run("say \"RDS CLI\"!"), "say \"Ardia CLI\"!");
        // A missed boundary does not hide a later real match.
        assert_eq!(run("xRDS CLI and RDS CLI"), "xRDS CLI and Ardia CLI");
    }

    #[test]
    fn keep_after_exception() {
        assert_eq!(run("use the AWS RDS CLI"), "use the AWS RDS CLI");
        assert_eq!(run("aws rds cli"), "aws rds cli");
        assert_eq!(run("Amazon, RDS CLI"), "Amazon, RDS CLI");
        assert_eq!(run("the RDS CLI"), "the Ardia CLI");
        assert_eq!(run("RDS CLI"), "Ardia CLI");
        let rules = vec![rule("foo bar", "Foo Bar", &["new york"])];
        assert_eq!(apply(&rules, "in New York foo bar").text, "in New York foo bar");
        assert_eq!(apply(&rules, "in york foo bar").text, "in york Foo Bar");
    }

    #[test]
    fn disabled_rule_is_not_applied() {
        let mut r = seeds();
        r[0].enabled = false;
        assert_eq!(apply(&r, "RDS CLI").text, "RDS CLI");
        assert_eq!(apply(&r, "RDI CLI").text, "Ardia CLI");
    }

    #[test]
    fn longest_match_wins_and_no_chaining() {
        let rules = vec![rule("foo", "X", &[]), rule("foo bar", "LONG", &[])];
        let a = apply(&rules, "a foo bar b foo");
        assert_eq!(a.text, "a LONG b X");
        assert_eq!(a.hits.len(), 2);
        assert_eq!(a.hits[0].heard, "foo bar");
        let chain = vec![rule("alpha", "beta", &[]), rule("beta", "gamma", &[])];
        assert_eq!(apply(&chain, "alpha beta").text, "beta gamma");
    }

    #[test]
    fn no_hits_returns_identical_text_and_hits_report_source_text() {
        let a = apply(&seeds(), "nothing here  \n café");
        assert_eq!(a.text, "nothing here  \n café");
        assert!(a.hits.is_empty());
        let a = apply(&seeds(), "ok r d s cli ok");
        assert_eq!(a.hits[0].heard, "r d s cli");
        assert_eq!(a.hits[0].replacement, "Ardia CLI");
    }

    #[test]
    fn non_acronym_tokens_and_regex_chars_are_literal() {
        let rules = vec![rule("c++ (beta)", "C++ Beta", &[])];
        assert_eq!(apply(&rules, "try c++ (beta) now").text, "try C++ Beta now");
        let rules = vec![rule("free dee", "Freddai", &[])];
        assert_eq!(apply(&rules, "ask Free Dee").text, "ask Freddai");
    }

    #[test]
    fn seeds_on_first_load_and_never_reseeds() {
        let root = tmp();
        let rules = list(&root).unwrap();
        assert_eq!(rules.len(), 2);
        assert!(rules.iter().all(|r| r.source == "seed" && r.enabled && r.id.starts_with("vd_")));
        let raw: serde_json::Value =
            serde_json::from_str(&fs::read_to_string(file_path(&root)).unwrap()).unwrap();
        assert_eq!(raw["version"], 1);
        assert_eq!(raw["seeded"], true);
        assert_eq!(raw["rules"][0]["keepAfter"][0], "AWS");
        remove(&root, &rules[0].id).unwrap();
        remove(&root, &rules[1].id).unwrap();
        assert!(list(&root).unwrap().is_empty());
        assert!(list(&root).unwrap().is_empty());
        let _ = fs::remove_dir_all(root);
    }

    #[test]
    fn crud_round_trips_across_fresh_loads() {
        let root = tmp();
        let added = add(
            &root,
            RuleInput { heard: "  Free Dee ".into(), replacement: " Freddai ".into(), enabled: None, keep_after: Some(vec![" x ".into()]) },
            "settings",
        )
        .unwrap();
        assert_eq!((added.heard.as_str(), added.replacement.as_str()), ("Free Dee", "Freddai"));
        assert_eq!(added.keep_after, vec!["x"]);
        assert!(added.enabled);
        assert_eq!(find_by_heard(&root, "free-dee").unwrap().unwrap().id, added.id);
        assert!(find_by_heard(&root, "nope").unwrap().is_none());
        let upd = update(&root, &added.id, RulePatch { replacement: Some("Freddai!".into()), enabled: Some(false), ..Default::default() }).unwrap();
        assert!(!upd.enabled);
        let reloaded = list(&root).unwrap().into_iter().find(|r| r.id == added.id).unwrap();
        assert_eq!(reloaded.replacement, "Freddai!");
        assert!(!reloaded.enabled);
        assert_eq!(reloaded.created_at, added.created_at);
        assert_eq!(apply_from_disk(&root, "ask free dee").unwrap().text, "ask free dee");
        update(&root, &added.id, RulePatch { enabled: Some(true), ..Default::default() }).unwrap();
        assert_eq!(apply_from_disk(&root, "ask free dee").unwrap().text, "ask Freddai!");
        remove(&root, &added.id).unwrap();
        assert!(list(&root).unwrap().iter().all(|r| r.id != added.id));
        assert_eq!(list(&root).unwrap().len(), 2);
        let _ = fs::remove_dir_all(root);
    }

    #[test]
    fn corrupt_file_is_a_loud_error_and_left_untouched() {
        let root = tmp();
        let path = file_path(&root);
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        fs::write(&path, "{ not json").unwrap();
        let err = list(&root).unwrap_err();
        assert!(err.contains("dictionary.json"), "{err}");
        let err = add(&root, RuleInput { heard: "a b".into(), replacement: "c".into(), ..Default::default() }, "agent").unwrap_err();
        assert!(err.contains("not valid JSON"), "{err}");
        assert_eq!(fs::read_to_string(&path).unwrap(), "{ not json");
        let _ = fs::remove_dir_all(root);
    }

    #[test]
    fn validation_errors_name_the_field() {
        let root = tmp();
        let input = |h: &str, r: &str, k: Option<Vec<String>>| RuleInput { heard: h.into(), replacement: r.into(), enabled: None, keep_after: k };
        let e = add(&root, input("  ", "x", None), "agent").unwrap_err();
        assert!(e.starts_with("heard"), "{e}");
        let e = add(&root, input("a", "", None), "agent").unwrap_err();
        assert!(e.starts_with("replacement"), "{e}");
        let e = add(&root, input(&"h".repeat(101), "x", None), "agent").unwrap_err();
        assert!(e.contains("heard") && e.contains("100"), "{e}");
        let e = add(&root, input("a", &"r".repeat(101), None), "agent").unwrap_err();
        assert!(e.contains("replacement"), "{e}");
        let e = add(&root, input("a", "x", Some(vec!["ok".into(), " ".into()])), "agent").unwrap_err();
        assert!(e.contains("keep_after[1]"), "{e}");
        let e = add(&root, input("a", "x", Some(vec!["k".repeat(51)])), "agent").unwrap_err();
        assert!(e.contains("keep_after[0]") && e.contains("50"), "{e}");
        let e = add(&root, input("a", "x", Some(vec!["k".into(); 21])), "agent").unwrap_err();
        assert!(e.contains("keep_after") && e.contains("20"), "{e}");
        let e = update(&root, "vd_missing", RulePatch::default()).unwrap_err();
        assert_eq!(e, "No dictionary rule with id vd_missing");
        let e = remove(&root, "vd_missing").unwrap_err();
        assert!(e.starts_with("No dictionary rule with id"), "{e}");
        let e = update(&root, "vd_missing", RulePatch { heard: Some("".into()), ..Default::default() }).unwrap_err();
        assert!(e.starts_with("heard"), "{e}");
        let _ = fs::remove_dir_all(root);
    }

    #[test]
    fn duplicate_heard_is_rejected_with_the_existing_id() {
        let root = tmp();
        let seed = list(&root).unwrap();
        let e = add(&root, RuleInput { heard: "r.d.s-cli".into(), replacement: "x".into(), ..Default::default() }, "agent").unwrap_err();
        assert!(e.contains("heard") && e.contains(&seed[0].id), "{e}");
        let other = add(&root, RuleInput { heard: "zed".into(), replacement: "Zed".into(), ..Default::default() }, "agent").unwrap();
        let e = update(&root, &other.id, RulePatch { heard: Some("rdi cli".into()), ..Default::default() }).unwrap_err();
        assert!(e.contains(&seed[1].id), "{e}");
        // Renaming a rule to its own normalized form is fine.
        update(&root, &other.id, RulePatch { heard: Some("ZED".into()), ..Default::default() }).unwrap();
        let _ = fs::remove_dir_all(root);
    }

    #[test]
    fn rule_limit_is_enforced() {
        let root = tmp();
        let mut store = Store { version: 1, seeded: true, rules: Vec::new() };
        for i in 0..MAX_RULES {
            let mut r = rule(&format!("w{i}"), "x", &[]);
            r.id = format!("vd_{i}");
            store.rules.push(r);
        }
        fs::create_dir_all(file_path(&root).parent().unwrap()).unwrap();
        fs::write(file_path(&root), serde_json::to_string(&store).unwrap()).unwrap();
        let e = add(&root, RuleInput { heard: "extra".into(), replacement: "x".into(), ..Default::default() }, "agent").unwrap_err();
        assert!(e.contains("500"), "{e}");
        let _ = fs::remove_dir_all(root);
    }

    #[test]
    fn keep_after_matches_dotted_and_spaced_acronym_spellings() {
        for t in ["A.W.S. RDS CLI is", "A W S RDS CLI is", "a.w.s. rds cli is", "AWS RDS CLI is"] {
            assert_eq!(run(t), t, "{t}");
        }
        assert_eq!(run("Use A.W.S, then RDS CLI"), "Use A.W.S, then Ardia CLI");
    }

    #[test]
    fn keep_after_stops_at_sentence_end_but_not_inside_dotted_acronyms() {
        assert_eq!(run("Use AWS. RDS CLI is"), "Use AWS. Ardia CLI is");
        assert_eq!(run("Is it AWS? RDS CLI is"), "Is it AWS? Ardia CLI is");
        assert_eq!(run("Wow AWS! RDS CLI"), "Wow AWS! Ardia CLI");
        assert_eq!(run("Use A.W.S. RDS CLI"), "Use A.W.S. RDS CLI");
        assert_eq!(run("Use AWS.RDS CLI"), "Use AWS.RDS CLI");
    }

    #[test]
    fn context_keeps_keep_after_across_segment_boundaries() {
        let r = seeds();
        assert_eq!(apply_with_context(&r, "Use the AWS", "RDS CLI today").text, "RDS CLI today");
        assert_eq!(apply_with_context(&r, "Use the AWS.", "RDS CLI today").text, "Ardia CLI today");
        assert_eq!(apply_with_context(&r, "", "RDS CLI today").text, "Ardia CLI today");
        let long = format!("AWS {}", "x ".repeat(300));
        assert_eq!(apply_with_context(&r, &long, "RDS CLI").text, "Ardia CLI");
        assert_eq!(apply_with_context(&r, "é".repeat(500).as_str(), "RDS CLI").text, "Ardia CLI");
    }

    #[test]
    fn acronym_detection_strips_dots_and_accepts_dotted_lowercase() {
        assert!(is_acronym_token("RDS") && is_acronym_token("R.D.S.") && is_acronym_token("r.d.s."));
        assert!(!is_acronym_token("rds") && !is_acronym_token("Free") && !is_acronym_token("A") && !is_acronym_token("ABCDEFG"));
        let rules = vec![rule("r.d.s. cli", "Ardia CLI", &[])];
        assert_eq!(apply(&rules, "use R D S CLI now").text, "use Ardia CLI now");
        assert_eq!(apply(&rules, "use rds cli now").text, "use Ardia CLI now");
        let rules = vec![rule("rds cli", "Ardia CLI", &[])];
        assert_eq!(apply(&rules, "use R D S CLI now").text, "use R D S CLI now", "lowercase heard stays literal");
    }

    #[test]
    fn invalid_regex_is_reported_and_rejected_on_add() {
        assert!(build_regex("RDS CLI", REGEX_SIZE_LIMIT).is_ok());
        let e = check_regex("RDS CLI", 10).unwrap_err();
        assert!(e.starts_with("heard"), "{e}");
        let rules = vec![rule("RDS CLI", "Ardia CLI", &[])];
        let (a, invalid) = apply_impl(&rules, "", "use RDS CLI", 10);
        assert_eq!(a.text, "use RDS CLI");
        assert_eq!(invalid.len(), 1);
        assert_eq!(invalid[0].0, rules[0].id);
        let (a, invalid) = apply_impl(&rules, "", "use RDS CLI", REGEX_SIZE_LIMIT);
        assert_eq!(a.text, "use Ardia CLI");
        assert!(invalid.is_empty());
    }

    #[test]
    fn compiled_regexes_are_cached() {
        let (_, fresh1) = compiled("cache probe unique", REGEX_SIZE_LIMIT);
        let (_, fresh2) = compiled("cache probe unique", REGEX_SIZE_LIMIT);
        assert!(fresh1 && !fresh2);
    }

    #[test]
    fn duplicate_key_folds_only_case_space_dots_hyphens() {
        assert_ne!(normalize("C++"), normalize("C"));
        assert_ne!(normalize("C#"), normalize("C"));
        assert_eq!(normalize(".NET"), normalize("net"));
        assert_eq!(normalize("R.D.S-CLI"), normalize("rds cli"));
        let root = tmp();
        add(&root, RuleInput { heard: "see".into(), replacement: "C".into(), ..Default::default() }, "agent").unwrap();
        add(&root, RuleInput { heard: "see++".into(), replacement: "C++".into(), ..Default::default() }, "agent").unwrap();
        assert!(find_by_heard(&root, "see++").unwrap().is_some());
        assert!(add(&root, RuleInput { heard: "++".into(), replacement: "x".into(), ..Default::default() }, "agent").unwrap_err().contains("letter or digit"));
        let _ = fs::remove_dir_all(root);
    }
}
