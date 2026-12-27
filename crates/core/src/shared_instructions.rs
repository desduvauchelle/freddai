//! One-way sync of the user's global rules (`~/.claude/CLAUDE.md`) into the instruction file each
//! launched agent really reads, as a managed block between two marker lines. Text outside the
//! markers is never touched. Claude needs no copy: it already reads `~/.claude/CLAUDE.md`.

use std::path::{Path, PathBuf};
use std::sync::Mutex;

pub const START: &str = "<!-- freddai:shared-instructions:start -->";
pub const END: &str = "<!-- freddai:shared-instructions:end -->";
const PREAMBLE: &str = "Shared rules for every agent, copied by Freddai from ~/.claude/CLAUDE.md. Edit that file, not this block: changes here are overwritten.\nRules that name a Claude model (Opus, Fable, Sonnet) or a Claude-only tool apply only there; every other rule applies to you.";

static SYNC_LOCK: Mutex<()> = Mutex::new(());

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Synced {
    pub path: PathBuf,
    pub changed: bool,
    /// The block had lost its end marker and was rewritten from the proven boundaries.
    pub repaired: bool,
}

/// Result of [`merge`]: the new file text and whether a missing end marker was repaired.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Merged {
    pub text: String,
    pub repaired: bool,
}

/// Where the managed block sits in a target file.
enum Found {
    /// No markers at all.
    None,
    /// Start marker through end marker plus its line ending.
    Block(usize, usize),
    /// Start marker whose end marker was lost, proven to run to end of file.
    Truncated(usize),
}

/// The managed block for `source`, without a trailing newline.
pub fn render_block(source: &str) -> Result<String, String> {
    if source.contains(START) || source.contains(END) {
        return Err("~/.claude/CLAUDE.md contains a freddai:shared-instructions marker; remove it so the block can be managed".into());
    }
    Ok(format!("{START}\n{PREAMBLE}\n\n{}\n{END}", source.trim()))
}

/// Location of the block. A start marker without an end marker is accepted only when the text from
/// the marker to end of file is exactly the block Freddai would write minus its end line (followed
/// by whitespace only); nothing else proves where the block ends.
fn find_block(text: &str, block: Option<&str>) -> Result<Found, String> {
    let starts = text.matches(START).count();
    let ends = text.matches(END).count();
    if starts == 0 && ends == 0 {
        return Ok(Found::None);
    }
    if starts > 1 || ends > 1 {
        return Err(format!(
            "more than one Freddai shared-instructions block. To fix: keep one \"{START}\" line and one \"{END}\" line around the copied rules and delete the extra marker lines and duplicate copied rules"
        ));
    }
    if starts == 0 {
        return Err(format!(
            "found the shared-instructions end marker without a start marker. To fix: delete the \"{END}\" line, or add a \"{START}\" line before the rules it ends"
        ));
    }
    let s = text.find(START).unwrap();
    if ends == 0 {
        let body = block.and_then(|b| b.strip_suffix(&format!("\n{END}")));
        if let Some(body) = body {
            if let Some(rest) = text[s..].strip_prefix(body) {
                if rest.trim().is_empty() {
                    return Ok(Found::Truncated(s));
                }
            }
        }
        let why = if block.is_some() {
            "the text after it does not match ~/.claude/CLAUDE.md"
        } else {
            "~/.claude/CLAUDE.md is missing or blank"
        };
        return Err(format!(
            "found the shared-instructions start marker without an end marker, and {why} so Freddai cannot tell where its block ends. To fix: add a line \"{END}\" after the last copied rule, or delete the start marker line and the copied rules below it"
        ));
    }
    let e = text.find(END).unwrap();
    if e < s {
        return Err(format!(
            "the shared-instructions end marker comes before its start marker. To fix: move the \"{END}\" line below the \"{START}\" line, or delete both marker lines and the copied rules between them"
        ));
    }
    let mut stop = e + END.len();
    if text[stop..].starts_with("\r\n") {
        stop += 2;
    } else if text[stop..].starts_with('\n') {
        stop += 1;
    }
    Ok(Found::Block(s, stop))
}

/// Replace the managed block in place, append it after one blank line, or (None) remove it with
/// its separator. Text outside the markers is preserved byte for byte.
pub fn merge(existing: &str, block: Option<&str>) -> Result<Merged, String> {
    let found = find_block(existing, block)?;
    let mut repaired = false;
    let text = match (found, block) {
        (Found::Truncated(s), Some(b)) => {
            repaired = true;
            format!("{}{b}\n", &existing[..s])
        }
        (Found::Truncated(_), None) => unreachable!("a repair needs a block"),
        (Found::Block(s, e), Some(b)) => {
            let tail = &existing[e..];
            let line_end = &existing[..e];
            // Keep the original line ending after the end marker, if there was one.
            let ending = if line_end.ends_with("\r\n") {
                "\r\n"
            } else if line_end.ends_with('\n') {
                "\n"
            } else {
                ""
            };
            format!("{}{b}{ending}{tail}", &existing[..s])
        }
        (Found::Block(s, e), None) => {
            let mut before = existing[..s].to_string();
            let mut after = &existing[e..];
            if before.ends_with("\n\n") {
                before.pop();
            } else if before.is_empty() && after.starts_with('\n') {
                after = &after[1..];
            }
            format!("{before}{after}")
        }
        (Found::None, Some(b)) => {
            if existing.trim().is_empty() {
                format!("{b}\n")
            } else if existing.ends_with('\n') {
                format!("{existing}\n{b}\n")
            } else {
                format!("{existing}\n\n{b}\n")
            }
        }
        (Found::None, None) => existing.to_string(),
    };
    Ok(Merged { text, repaired })
}

/// Antigravity silently truncates GEMINI.md beyond this many bytes.
pub const ANTIGRAVITY_CAP_BYTES: usize = 24_000;

/// Codex reads AGENTS.override.md instead of AGENTS.md when the override is non-blank. An override
/// that cannot be read is an error, never treated as blank.
fn codex_file(dir: &Path) -> Result<PathBuf, String> {
    let over = dir.join("AGENTS.override.md");
    match read_utf8(&over)? {
        Some(t) if !t.trim().is_empty() => Ok(over),
        _ => Ok(dir.join("AGENTS.md")),
    }
}

/// THE TABLE: which instruction file each provider really reads. Adjust here only.
pub fn targets(
    provider: &str,
    account_home: &Path,
    user_home: &Path,
) -> Result<Vec<PathBuf>, String> {
    let mut out = match provider {
        "codex" => {
            let mut v = vec![codex_file(account_home)?];
            // The user's own ~/.codex is also synced when it exists and is not the account home.
            let own = user_home.join(".codex");
            let same = match (
                crate::platform::canonicalize(&own),
                crate::platform::canonicalize(account_home),
            ) {
                (Ok(a), Ok(b)) => a == b,
                _ => own == account_home,
            };
            if own.is_dir() && !same {
                v.push(codex_file(&own)?);
            }
            v
        }
        "copilot" => vec![user_home.join(".copilot").join("copilot-instructions.md")],
        "antigravity" => vec![user_home.join(".gemini").join("GEMINI.md")],
        // GEMINI_CLI_HOME is the account home; the CLI keeps its files in <home>/.gemini.
        "gemini" => vec![account_home.join(".gemini").join("GEMINI.md")],
        // claude reads ~/.claude/CLAUDE.md itself; ollama (Claude Code against a local model) and the
        // rest have no confirmed instruction file.
        _ => vec![],
    };
    let mut seen = std::collections::HashSet::new();
    out.retain(|p| seen.insert(p.clone()));
    Ok(out)
}

pub fn source_path(user_home: &Path) -> PathBuf {
    user_home.join(".claude").join("CLAUDE.md")
}

fn read_utf8(path: &Path) -> Result<Option<String>, String> {
    match std::fs::read(path) {
        Ok(b) => String::from_utf8(b)
            .map(Some)
            .map_err(|_| format!("{}: not valid UTF-8", path.display())),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(e) => Err(format!("{}: cannot read ({e})", path.display())),
    }
}

/// Bring every target of `provider` in line with `~/.claude/CLAUDE.md`. Writes only on change.
pub fn sync(
    provider: &str,
    account_home: &Path,
    user_home: &Path,
    backups_dir: &Path,
) -> Result<Vec<Synced>, String> {
    let list = targets(provider, account_home, user_home)?;
    if list.is_empty() {
        return Ok(vec![]);
    }
    let _guard = SYNC_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let source = source_path(user_home);
    let text = read_utf8(&source)?;
    let block = match text.as_deref().map(str::trim) {
        Some(t) if !t.is_empty() => Some(render_block(t)?),
        _ => None,
    };
    let source_real = crate::platform::canonicalize(&source).ok();
    let mut out = Vec::new();
    let mut errors = Vec::new();
    for path in list {
        let cap = (provider == "antigravity").then_some(ANTIGRAVITY_CAP_BYTES);
        match sync_one(
            &path,
            block.as_deref(),
            source_real.as_deref(),
            backups_dir,
            cap,
        ) {
            Ok((changed, repaired)) => out.push(Synced {
                path,
                changed,
                repaired,
            }),
            Err(e) => errors.push(e),
        }
    }
    if errors.is_empty() {
        Ok(out)
    } else {
        Err(errors.join("; "))
    }
}

/// How often a target is re-merged when it changes under us before giving up for this turn.
const MAX_ATTEMPTS: usize = 3;

/// Returns `(changed, repaired)`.
fn sync_one(
    path: &Path,
    block: Option<&str>,
    source_real: Option<&Path>,
    backups: &Path,
    cap: Option<usize>,
) -> Result<(bool, bool), String> {
    if let (Some(src), Ok(real)) = (source_real, crate::platform::canonicalize(path)) {
        if real == src {
            return Ok((false, false));
        }
    }
    update_target(path, block, backups, cap, &read_utf8)
}

/// Read, merge, and write only if the file is still what was merged. An outside edit that lands
/// between the read and the write is merged on the next attempt, never overwritten.
fn update_target(
    path: &Path,
    block: Option<&str>,
    backups: &Path,
    cap: Option<usize>,
    read: &dyn Fn(&Path) -> Result<Option<String>, String>,
) -> Result<(bool, bool), String> {
    for _ in 0..MAX_ATTEMPTS {
        let existing = read(path)?;
        if existing.is_none() && block.is_none() {
            return Ok((false, false));
        }
        let current = existing.clone().unwrap_or_default();
        let merged = merge(&current, block)
            .map_err(|e| format!("{}: {e}; file not modified", path.display()))?;
        let next = merged.text;
        if next != current {
            if read(path)? != existing {
                continue;
            }
            crate::agent_config::write_text_file(backups, path, &next)?;
        }
        // Written anyway, but the agent would silently drop the tail: say so.
        if let (Some(cap), Some(_)) = (cap, block) {
            if next.len() > cap {
                return Err(format!("{}: {} bytes exceeds the {cap}-byte limit, so the end of the file is ignored by the agent", path.display(), next.len()));
            }
        }
        return Ok((next != current, merged.repaired));
    }
    Err(format!(
        "{}: changed while Freddai was updating it; file not modified, it is retried on the next turn",
        path.display()
    ))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;

    fn tmp() -> PathBuf {
        let d = std::env::temp_dir().join(format!("freddai-si-{}", uuid::Uuid::new_v4().simple()));
        fs::create_dir_all(&d).unwrap();
        d
    }
    struct Env {
        user: PathBuf,
        home: PathBuf,
        backups: PathBuf,
    }
    fn env() -> Env {
        let root = tmp();
        let user = root.join("user");
        let home = root.join("acct");
        fs::create_dir_all(user.join(".claude")).unwrap();
        fs::create_dir_all(&home).unwrap();
        Env {
            backups: root.join("backups"),
            user,
            home,
        }
    }
    fn set_source(e: &Env, s: &str) {
        fs::write(source_path(&e.user), s).unwrap();
    }
    fn run(e: &Env, p: &str) -> Result<Vec<Synced>, String> {
        sync(p, &e.home, &e.user, &e.backups)
    }

    #[test]
    fn render_has_markers_preamble_and_trimmed_source() {
        let b = render_block("\n\nRule one\n\n").unwrap();
        assert!(b.starts_with(&format!("{START}\nShared rules for every agent")));
        assert!(b.contains(
            "Claude-only tool apply only there; every other rule applies to you.\n\nRule one\n"
        ));
        assert!(b.ends_with(&format!("Rule one\n{END}")));
        assert!(render_block(&format!("x {END}")).is_err());
        assert!(render_block(START).is_err());
    }

    #[test]
    fn merge_appends_replaces_and_removes() {
        let b1 = render_block("one").unwrap();
        let b2 = render_block("two").unwrap();
        let appended = merge("mine\n", Some(&b1)).unwrap().text;
        assert_eq!(appended, format!("mine\n\n{b1}\n"));
        assert_eq!(
            merge("mine", Some(&b1)).unwrap().text,
            format!("mine\n\n{b1}\n")
        );
        assert_eq!(merge("", Some(&b1)).unwrap().text, format!("{b1}\n"));
        let replaced = merge(&format!("top\n\n{b1}\n\nbottom\n"), Some(&b2))
            .unwrap()
            .text;
        assert_eq!(replaced, format!("top\n\n{b2}\n\nbottom\n"));
        assert_eq!(merge(&appended, None).unwrap().text, "mine\n");
        assert_eq!(
            merge(&format!("{b1}\n\nrest\n"), None).unwrap().text,
            "rest\n"
        );
        assert_eq!(merge("plain\n", None).unwrap().text, "plain\n");
    }

    #[test]
    fn merge_preserves_outside_bytes() {
        let b = render_block("x").unwrap();
        let outside_a = "  odd  \t\r\nspaces\n\n\n";
        let outside_b = "\n\n  trailing \u{e9}\t\n";
        let text = format!("{outside_a}{b}\n{outside_b}");
        let out = merge(&text, Some(&render_block("y").unwrap()))
            .unwrap()
            .text;
        assert!(out.starts_with(outside_a) && out.ends_with(outside_b));
        let crlf = format!("a\r\n{b}\r\nz\r\n");
        let out = merge(&crlf, Some(&render_block("y").unwrap()))
            .unwrap()
            .text;
        assert!(out.starts_with("a\r\n") && out.ends_with("\r\nz\r\n") && out.contains("\r\nz"));
    }

    #[test]
    fn merge_rejects_malformed() {
        let b = render_block("x").unwrap();
        for bad in [
            format!("{START}\nno end"),
            format!("no start\n{END}"),
            format!("{END}\n{START}"),
            format!("{b}\n{b}"),
        ] {
            assert!(merge(&bad, Some(&b)).is_err(), "{bad}");
            assert!(merge(&bad, None).is_err(), "{bad}");
        }
        assert!(merge(&format!("{START}\n"), Some(&b))
            .unwrap_err()
            .contains("without an end"));
    }

    #[test]
    fn targets_table() {
        let (h, u) = (Path::new("/a"), Path::new("/u"));
        assert_eq!(
            targets("codex", h, u).unwrap(),
            vec![PathBuf::from("/a/AGENTS.md")]
        );
        assert_eq!(
            targets("copilot", h, u).unwrap(),
            vec![PathBuf::from("/u/.copilot/copilot-instructions.md")]
        );
        assert_eq!(
            targets("antigravity", h, u).unwrap(),
            vec![PathBuf::from("/u/.gemini/GEMINI.md")]
        );
        assert_eq!(
            targets("gemini", h, u).unwrap(),
            vec![PathBuf::from("/a/.gemini/GEMINI.md")]
        );
        for p in ["claude", "ollama", "cursor", "grok", ""] {
            assert!(targets(p, h, u).unwrap().is_empty(), "{p}");
        }
    }

    #[test]
    fn codex_override_wins_only_when_non_blank() {
        let e = env();
        fs::write(e.home.join("AGENTS.override.md"), "  \n").unwrap();
        assert_eq!(
            targets("codex", &e.home, &e.user).unwrap(),
            vec![e.home.join("AGENTS.md")]
        );
        fs::write(e.home.join("AGENTS.override.md"), "mine").unwrap();
        assert_eq!(
            targets("codex", &e.home, &e.user).unwrap(),
            vec![e.home.join("AGENTS.override.md")]
        );
    }

    #[test]
    fn unreadable_override_is_an_error() {
        let e = env();
        fs::write(e.home.join("AGENTS.override.md"), [0xff, 0xfe]).unwrap();
        assert!(targets("codex", &e.home, &e.user)
            .unwrap_err()
            .contains("not valid UTF-8"));
        set_source(&e, "Rule A");
        assert!(run(&e, "codex").is_err());
        assert!(!e.home.join("AGENTS.md").exists());
    }

    #[test]
    fn codex_also_syncs_the_users_own_codex_dir_once() {
        let e = env();
        let own = e.user.join(".codex");
        fs::create_dir_all(&own).unwrap();
        fs::write(own.join("AGENTS.override.md"), "override").unwrap();
        let t = targets("codex", &e.home, &e.user).unwrap();
        assert_eq!(
            t,
            vec![e.home.join("AGENTS.md"), own.join("AGENTS.override.md")]
        );
        // The account home being ~/.codex itself is deduped.
        assert_eq!(targets("codex", &own, &e.user).unwrap().len(), 1);
        set_source(&e, "Rule A");
        let r = run(&e, "codex").unwrap();
        assert_eq!(r.len(), 2);
        assert!(fs::read_to_string(own.join("AGENTS.override.md"))
            .unwrap()
            .contains("Rule A"));
        // No ~/.codex dir: only the account file.
        let e2 = env();
        assert_eq!(targets("codex", &e2.home, &e2.user).unwrap().len(), 1);
    }

    #[test]
    fn antigravity_over_the_cap_writes_but_errors() {
        let e = env();
        set_source(&e, &"x".repeat(ANTIGRAVITY_CAP_BYTES));
        let err = run(&e, "antigravity").unwrap_err();
        assert!(err.contains("exceeds the 24000-byte limit"), "{err}");
        assert!(
            fs::read_to_string(e.user.join(".gemini/GEMINI.md"))
                .unwrap()
                .contains("xxxx"),
            "still written"
        );
        set_source(&e, "short");
        assert!(run(&e, "antigravity").unwrap()[0].changed);
        assert!(run(&e, "copilot").is_ok(), "no cap for copilot");
    }

    #[test]
    fn sync_creates_is_idempotent_and_follows_source() {
        let e = env();
        set_source(&e, "Rule A\n");
        let r = run(&e, "codex").unwrap();
        assert_eq!(r.len(), 1);
        assert!(r[0].changed);
        let file = e.home.join("AGENTS.md");
        let first = fs::read_to_string(&file).unwrap();
        assert!(first.contains("Rule A") && first.starts_with(START));
        assert!(
            !run(&e, "codex").unwrap()[0].changed,
            "second run is a no-op"
        );
        set_source(&e, "Rule B\n");
        assert!(run(&e, "codex").unwrap()[0].changed);
        let second = fs::read_to_string(&file).unwrap();
        assert!(second.contains("Rule B") && !second.contains("Rule A"));
        assert!(e.backups.is_dir(), "update backed up the previous file");
    }

    #[test]
    fn sync_preserves_user_text() {
        let e = env();
        let file = e.home.join("AGENTS.md");
        fs::write(&file, "# My own notes\nkeep me\n").unwrap();
        set_source(&e, "Rule A");
        run(&e, "codex").unwrap();
        set_source(&e, "Rule B");
        run(&e, "codex").unwrap();
        let t = fs::read_to_string(&file).unwrap();
        assert!(t.starts_with("# My own notes\nkeep me\n\n") && t.contains("Rule B"));
        fs::remove_file(source_path(&e.user)).unwrap();
        assert!(run(&e, "codex").unwrap()[0].changed);
        assert_eq!(
            fs::read_to_string(&file).unwrap(),
            "# My own notes\nkeep me\n"
        );
    }

    #[test]
    fn missing_or_blank_source_removes_block_but_creates_nothing() {
        let e = env();
        assert!(!run(&e, "codex").unwrap()[0].changed);
        assert!(!e.home.join("AGENTS.md").exists());
        set_source(&e, "Rule A");
        run(&e, "codex").unwrap();
        set_source(&e, " \n\t");
        assert!(run(&e, "codex").unwrap()[0].changed);
        assert!(!fs::read_to_string(e.home.join("AGENTS.md"))
            .unwrap()
            .contains(START));
    }

    #[cfg(unix)]
    #[test]
    fn writes_through_symlink_target() {
        let e = env();
        let real = e.home.join("real-agents.md");
        fs::write(&real, "mine\n").unwrap();
        let link = e.home.join("AGENTS.md");
        std::os::unix::fs::symlink(&real, &link).unwrap();
        set_source(&e, "Rule A");
        assert!(run(&e, "codex").unwrap()[0].changed);
        assert!(
            fs::symlink_metadata(&link)
                .unwrap()
                .file_type()
                .is_symlink(),
            "link kept"
        );
        assert!(fs::read_to_string(&real).unwrap().contains("Rule A"));
    }

    #[cfg(unix)]
    #[test]
    fn target_that_is_the_source_is_left_alone() {
        let e = env();
        set_source(&e, "Rule A");
        std::os::unix::fs::symlink(source_path(&e.user), e.home.join("AGENTS.md")).unwrap();
        assert!(!run(&e, "codex").unwrap()[0].changed);
        assert_eq!(fs::read_to_string(source_path(&e.user)).unwrap(), "Rule A");
    }

    #[test]
    fn unreadable_source_is_an_error_not_missing() {
        let e = env();
        fs::write(source_path(&e.user), [0xff, 0xfe, 0x00]).unwrap();
        let err = run(&e, "codex").unwrap_err();
        assert!(err.contains("not valid UTF-8"), "{err}");
        fs::remove_file(source_path(&e.user)).unwrap();
        fs::create_dir(source_path(&e.user)).unwrap(); // a directory cannot be read
        assert!(run(&e, "codex").unwrap_err().contains("cannot read"));
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            fs::remove_dir(source_path(&e.user)).unwrap();
            fs::write(source_path(&e.user), "x").unwrap();
            fs::set_permissions(source_path(&e.user), fs::Permissions::from_mode(0o000)).unwrap();
            if fs::read(source_path(&e.user)).is_err() {
                assert!(run(&e, "codex").unwrap_err().contains("cannot read"));
            }
        }
    }

    #[test]
    fn malformed_target_is_an_error_and_untouched() {
        let e = env();
        let file = e.home.join("AGENTS.md");
        fs::write(&file, format!("{START}\nhalf")).unwrap();
        set_source(&e, "Rule A");
        assert!(run(&e, "codex")
            .unwrap_err()
            .contains("without an end marker"));
        assert_eq!(fs::read_to_string(&file).unwrap(), format!("{START}\nhalf"));
    }

    fn backup_contents(e: &Env) -> Vec<String> {
        fn walk(dir: &Path, out: &mut Vec<String>) {
            let Ok(rd) = fs::read_dir(dir) else { return };
            for entry in rd.flatten() {
                let p = entry.path();
                if p.is_dir() {
                    walk(&p, out);
                } else if let Ok(t) = fs::read_to_string(&p) {
                    out.push(t);
                }
            }
        }
        let mut out = Vec::new();
        walk(&e.backups, &mut out);
        out
    }
    fn truncated(user_text: &str, source: &str) -> String {
        format!("{user_text}{START}\n{PREAMBLE}\n\n{}", source.trim())
    }

    #[test]
    fn missing_end_marker_with_proven_body_is_repaired() {
        let e = env();
        let file = e.home.join("AGENTS.md");
        let source = "Rule A\n\nRule B";
        set_source(&e, source);
        let original = format!("# mine\nkeep me\n\n{}\n", truncated("", source));
        fs::write(&file, &original).unwrap();
        let r = run(&e, "codex").unwrap();
        assert!(r[0].changed && r[0].repaired);
        let expected = format!("# mine\nkeep me\n\n{}\n", render_block(source).unwrap());
        assert_eq!(fs::read_to_string(&file).unwrap(), expected);
        assert!(
            backup_contents(&e).contains(&original),
            "backup of the malformed original"
        );
        let r = run(&e, "codex").unwrap();
        assert!(!r[0].changed && !r[0].repaired, "second sync is a no-op");
        assert_eq!(fs::read_to_string(&file).unwrap(), expected);
    }

    #[test]
    fn missing_end_marker_repair_tolerates_trailing_whitespace_variants() {
        for tail in ["", "\n", "\n\n\n\n", " \t\n\n"] {
            let e = env();
            let file = e.home.join("AGENTS.md");
            set_source(&e, "Rule A\n");
            fs::write(&file, format!("{}{tail}", truncated("top\n\n", "Rule A"))).unwrap();
            let r = run(&e, "codex").unwrap();
            assert!(r[0].changed && r[0].repaired, "{tail:?}");
            assert_eq!(
                fs::read_to_string(&file).unwrap(),
                format!("top\n\n{}\n", render_block("Rule A").unwrap()),
                "{tail:?}"
            );
        }
    }

    #[test]
    fn unproven_missing_end_marker_stays_an_error_and_untouched() {
        let cases: Vec<(&str, Option<&str>, String)> = vec![
            ("one char differs", Some("Rule A"), truncated("", "Rule B")),
            (
                "user text follows",
                Some("Rule A"),
                format!("{}\n\n# my later notes\n", truncated("", "Rule A")),
            ),
            (
                "stale longer body",
                Some("Rule A"),
                truncated("", "Rule A\n\n## Old rule\nx"),
            ),
            ("source missing", None, truncated("", "Rule A")),
            ("source blank", Some(" \n\t"), truncated("", "Rule A")),
        ];
        for (name, source, content) in cases {
            let e = env();
            let file = e.home.join("AGENTS.md");
            if let Some(src) = source {
                set_source(&e, src);
            }
            fs::write(&file, &content).unwrap();
            let err = run(&e, "codex").unwrap_err();
            assert!(
                err.contains("without an end marker") && err.contains("To fix"),
                "{name}: {err}"
            );
            assert_eq!(fs::read_to_string(&file).unwrap(), content, "{name}");
            assert!(backup_contents(&e).is_empty(), "{name}: no backup written");
            if name == "user text follows" {
                assert!(fs::read_to_string(&file)
                    .unwrap()
                    .contains("# my later notes"));
            }
        }
    }

    #[test]
    fn other_malformed_shapes_error_with_a_fix_and_stay_untouched() {
        let b = render_block("Rule A").unwrap();
        let cases: Vec<(&str, String, &str)> = vec![
            (
                "orphan end",
                format!("mine\n{END}\n"),
                "end marker without a start marker",
            ),
            (
                "reversed",
                format!("{END}\nx\n{START}\n"),
                "end marker comes before its start marker",
            ),
            (
                "duplicate blocks",
                format!("{b}\n\n{b}\n"),
                "more than one Freddai shared-instructions block",
            ),
            (
                "two starts no end",
                format!("{START}\na\n{START}\nb\n"),
                "more than one Freddai shared-instructions block",
            ),
        ];
        for (name, content, phrase) in cases {
            let e = env();
            let file = e.home.join("AGENTS.md");
            set_source(&e, "Rule A");
            fs::write(&file, &content).unwrap();
            let err = run(&e, "codex").unwrap_err();
            assert!(err.contains(phrase), "{name}: {err}");
            assert!(err.contains("To fix"), "{name}: {err}");
            assert!(err.ends_with("; file not modified"), "{name}: {err}");
            assert_eq!(fs::read_to_string(&file).unwrap(), content, "{name}");
            assert!(backup_contents(&e).is_empty(), "{name}");
        }
    }

    #[test]
    fn source_containing_a_marker_errors_and_leaves_target_untouched() {
        let e = env();
        let file = e.home.join("AGENTS.md");
        let content = truncated("mine\n\n", "Rule A");
        fs::write(&file, &content).unwrap();
        set_source(&e, &format!("Rule A\n{END}\n"));
        assert!(run(&e, "codex").unwrap_err().contains("marker"));
        assert_eq!(fs::read_to_string(&file).unwrap(), content);
        set_source(&e, &format!("{START}\nRule A"));
        assert!(run(&e, "codex").is_err());
        assert_eq!(fs::read_to_string(&file).unwrap(), content);
    }

    #[test]
    fn well_formed_block_keeps_text_before_and_after_byte_for_byte() {
        let e = env();
        let file = e.home.join("AGENTS.md");
        let before = "# top \u{e9}\n  indented\t\n\n";
        let after = "\n# bottom\nlast line no newline";
        set_source(&e, "Rule A");
        fs::write(
            &file,
            format!("{before}{}\n{after}", render_block("Rule A").unwrap()),
        )
        .unwrap();
        set_source(&e, "Rule B\n\nRule C");
        let r = run(&e, "codex").unwrap();
        assert!(r[0].changed && !r[0].repaired);
        assert_eq!(
            fs::read_to_string(&file).unwrap(),
            format!(
                "{before}{}\n{after}",
                render_block("Rule B\n\nRule C").unwrap()
            )
        );
    }

    #[test]
    fn concurrent_edit_between_read_and_write_is_merged_not_lost() {
        let e = env();
        let file = e.home.join("AGENTS.md");
        fs::write(&file, "mine\n").unwrap();
        let block = render_block("Rule A").unwrap();
        let calls = std::cell::Cell::new(0usize);
        let read = |p: &Path| {
            calls.set(calls.get() + 1);
            if calls.get() == 2 {
                // The outside edit lands after the first read, before the write.
                fs::write(p, "mine\nOUTSIDE\n").unwrap();
            }
            read_utf8(p)
        };
        let r = update_target(&file, Some(&block), &e.backups, None, &read).unwrap();
        assert_eq!(r, (true, false));
        assert_eq!(
            fs::read_to_string(&file).unwrap(),
            format!("mine\nOUTSIDE\n\n{block}\n")
        );
    }

    #[test]
    fn target_that_keeps_changing_is_an_error_and_no_edit_is_lost() {
        let e = env();
        let file = e.home.join("AGENTS.md");
        fs::write(&file, "mine\n").unwrap();
        let block = render_block("Rule A").unwrap();
        let calls = std::cell::Cell::new(0usize);
        let read = |p: &Path| {
            calls.set(calls.get() + 1);
            if calls.get() % 2 == 0 {
                fs::write(p, format!("mine\nedit {}\n", calls.get())).unwrap();
            }
            read_utf8(p)
        };
        let err = update_target(&file, Some(&block), &e.backups, None, &read).unwrap_err();
        assert!(
            err.contains("changed while Freddai was updating it"),
            "{err}"
        );
        assert!(err.contains("file not modified"), "{err}");
        let t = fs::read_to_string(&file).unwrap();
        assert_eq!(t, "mine\nedit 6\n", "latest outside edit intact");
        assert!(backup_contents(&e).is_empty());
    }

    #[test]
    fn providers_without_target_do_nothing() {
        let e = env();
        set_source(&e, "Rule A");
        assert!(run(&e, "claude").unwrap().is_empty());
    }
}
