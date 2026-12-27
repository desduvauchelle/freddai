//! Shared skills registry.
//!
//! Freddai owns a private store of skills (`<root>/skills/<name>/SKILL.md`) and
//! projects them outward by symlink into every harness directory that does not
//! read `~/.agents/skills` natively. Project-scope skills live checked in at
//! `<project>/.agents/skills/<name>` and are projected into `.claude/skills`
//! with a relative symlink. Discovery is read-only; real directories created by
//! somebody else are never overwritten, only reported (`conflict`) or, on an
//! explicit `adopt`, moved into the store with a symlink left behind.

use serde::{Deserialize, Serialize};
use serde_json::{json, Map, Value};
use sha2::{Digest, Sha256};
use std::collections::BTreeMap;
use std::fs;
use std::path::{Component, Path, PathBuf};
use std::process::Command;

type Res<T> = Result<T, String>;

/// Approximate listing caps in characters. Claude reserves ~1% of the context
/// window (200k tokens * 4 chars ~= 8,000 chars) for the skill listing; Codex
/// uses 2% or 8,000 chars. Both are labelled approximate in the UI.
const CLAUDE_CAP_CHARS: usize = 8000;
const CODEX_CAP_CHARS: usize = 8000;
const DESCRIPTION_MAX: usize = 1536;
/// Antigravity (agy 1.5.15 bundled docs) user-level skills folder, relative to home. Reading
/// `~/.agents/skills` is not confirmed, so shared skills are projected here by symlink.
const ANTIGRAVITY_SKILLS: &str = ".gemini/config/skills";

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Request {
    #[serde(default)]
    pub project: Option<String>,
    #[serde(default)]
    pub claude_homes: Vec<String>,
    #[serde(default)]
    pub codex_homes: Vec<String>,
    #[serde(flatten)]
    pub action: Action,
}

#[derive(Deserialize)]
#[serde(tag = "action", rename_all = "camelCase")]
pub enum Action {
    List,
    Create {
        name: String,
        description: String,
        #[serde(default)]
        body: String,
        scope: String,
    },
    Install {
        source: String,
        scope: String,
        #[serde(default)]
        skill: Option<String>,
        #[serde(default)]
        replace: bool,
    },
    Update {
        id: String,
    },
    Remove {
        id: String,
    },
    Adopt {
        id: String,
    },
    Read {
        id: String,
    },
    Save {
        id: String,
        description: String,
        #[serde(default)]
        body: String,
    },
    Relink,
    SetEnabled {
        id: String,
        harness: String,
        enabled: bool,
    },
    /// Removes one dangling symlink inside a scanned skills folder (nothing else).
    RemoveBrokenLink {
        path: String,
    },
    /// Master switch for a Freddai-managed skill: off removes every link, on restores them.
    SetAllEnabled {
        id: String,
        enabled: bool,
    },
    /// Deletes an agent-installed (external) skill from the given scanned locations.
    DeleteExternal {
        id: String,
        paths: Vec<String>,
    },
}

// ---------------------------------------------------------------- harnesses

struct Harness {
    id: &'static str,
    label: &'static str,
    reads_agents: bool,
    supported: bool,
    supports_toggle: bool,
}

const HARNESSES: [Harness; 8] = [
    Harness {
        id: "claude",
        label: "Claude Code",
        reads_agents: false,
        supported: true,
        supports_toggle: true,
    },
    Harness {
        id: "codex",
        label: "Codex",
        reads_agents: true,
        supported: true,
        supports_toggle: true,
    },
    Harness {
        id: "gemini",
        label: "Gemini CLI",
        reads_agents: true,
        supported: true,
        supports_toggle: false,
    },
    Harness {
        id: "cursor",
        label: "Cursor",
        reads_agents: true,
        supported: true,
        supports_toggle: false,
    },
    Harness {
        id: "opencode",
        label: "OpenCode",
        reads_agents: true,
        supported: true,
        supports_toggle: false,
    },
    Harness {
        id: "copilot",
        label: "GitHub Copilot",
        reads_agents: true,
        supported: true,
        supports_toggle: false,
    },
    Harness {
        id: "antigravity",
        label: "Antigravity",
        reads_agents: false,
        supported: true,
        supports_toggle: false,
    },
    Harness {
        id: "grok",
        label: "Grok",
        reads_agents: false,
        supported: false,
        supports_toggle: false,
    },
];

fn harness_user_dirs(id: &str, home: &Path, claude_homes: &[PathBuf]) -> Vec<PathBuf> {
    let agents = home.join(".agents/skills");
    match id {
        "claude" => claude_homes.iter().map(|h| h.join("skills")).collect(),
        "codex" => vec![agents, home.join(".codex/skills")],
        "gemini" => vec![home.join(".gemini/skills"), agents],
        "cursor" => vec![
            home.join(".cursor/skills"),
            agents,
            home.join(".claude/skills"),
            home.join(".codex/skills"),
        ],
        "opencode" => vec![
            home.join(".config/opencode/skills"),
            home.join(".claude/skills"),
            agents,
        ],
        "copilot" => vec![home.join(".copilot/skills"), agents],
        "antigravity" => vec![home.join(ANTIGRAVITY_SKILLS)],
        _ => vec![],
    }
}

fn harness_project_dirs(id: &str, p: &Path) -> Vec<PathBuf> {
    let agents = p.join(".agents/skills");
    match id {
        "claude" => vec![p.join(".claude/skills")],
        "codex" => vec![agents],
        "gemini" => vec![p.join(".gemini/skills"), agents],
        "cursor" => vec![
            p.join(".cursor/skills"),
            agents,
            p.join(".claude/skills"),
            p.join(".codex/skills"),
        ],
        "opencode" => vec![p.join(".opencode/skills"), p.join(".claude/skills"), agents],
        "copilot" => vec![p.join(".github/skills"), p.join(".claude/skills"), agents],
        // Workspace-level skills (documented by agy): <project>/.agents/skills.
        "antigravity" => vec![agents],
        _ => vec![],
    }
}

// ------------------------------------------------------------------ context

struct Ctx {
    root: PathBuf,
    home: PathBuf,
    claude_homes: Vec<PathBuf>,
    project: Option<PathBuf>,
    /// `~/.codex` plus every Freddai Codex account home. Toggles are written to all of them.
    codex_homes: Vec<PathBuf>,
}

impl Ctx {
    fn backups(&self) -> PathBuf {
        self.root.join("agent-config-backups")
    }
    fn store(&self) -> PathBuf {
        self.root.join("skills")
    }
    fn project_skills(&self) -> Option<PathBuf> {
        self.project.as_ref().map(|p| p.join(".agents/skills"))
    }
    fn agents_user(&self) -> PathBuf {
        self.home.join(".agents/skills")
    }
    fn scope_dir(&self, scope: &str) -> Res<PathBuf> {
        match scope {
            "global" => Ok(self.store()),
            "project" => self.project_skills().ok_or_else(|| {
                "project_required: pass `project` for project-scope skills".to_string()
            }),
            other => Err(format!(
                "invalid_scope: {other:?} (expected \"global\" or \"project\")"
            )),
        }
    }
    fn lock_path(&self, scope: &str) -> Res<PathBuf> {
        Ok(self.scope_dir(scope)?.join("skills-lock.json"))
    }
    /// True when a (lexically resolved) link target points into a store we own.
    fn is_ours(&self, resolved: &Path) -> bool {
        let r = norm(resolved);
        if r.starts_with(norm(&self.store())) {
            return true;
        }
        self.project_skills()
            .is_some_and(|p| r.starts_with(norm(&p)))
    }
    fn global_scan_dirs(&self) -> Vec<PathBuf> {
        let h = &self.home;
        let mut v = vec![self.agents_user()];
        v.extend(self.claude_homes.iter().map(|c| c.join("skills")));
        for rel in [
            ".codex/skills",
            ".gemini/skills",
            ANTIGRAVITY_SKILLS,
            ".cursor/skills",
            ".config/opencode/skills",
            ".copilot/skills",
        ] {
            v.push(h.join(rel));
        }
        v
    }
    /// Every skills folder `discover` reads, plugin folders included.
    fn all_scan_dirs(&self) -> Vec<PathBuf> {
        let mut v = vec![self.store()];
        v.extend(self.global_scan_dirs());
        for h in &self.claude_homes {
            v.extend(plugin_skill_dirs(h));
        }
        v.extend(self.project_scan_dirs());
        v
    }
    /// Which agent's own folder `dir` is, for "installed on <agent>" labels. The shared
    /// `~/.agents/skills` folder is reported as `"shared"`.
    fn dir_owner(&self, dir: &Path) -> Option<&'static str> {
        let d = norm(dir);
        if d == norm(&self.agents_user())
            || self
                .project
                .as_ref()
                .is_some_and(|p| d == norm(&p.join(".agents/skills")))
        {
            return Some("shared");
        }
        if self
            .claude_homes
            .iter()
            .any(|c| d == norm(&c.join("skills")))
        {
            return Some("claude");
        }
        let h = &self.home;
        let user: [(&str, &str); 6] = [
            (".codex/skills", "codex"),
            (".gemini/skills", "gemini"),
            (ANTIGRAVITY_SKILLS, "antigravity"),
            (".cursor/skills", "cursor"),
            (".config/opencode/skills", "opencode"),
            (".copilot/skills", "copilot"),
        ];
        for (rel, id) in user {
            if d == norm(&h.join(rel)) {
                return Some(id);
            }
        }
        if let Some(p) = &self.project {
            let proj: [(&str, &str); 6] = [
                (".claude/skills", "claude"),
                (".codex/skills", "codex"),
                (".gemini/skills", "gemini"),
                (".cursor/skills", "cursor"),
                (".opencode/skills", "opencode"),
                (".github/skills", "copilot"),
            ];
            for (rel, id) in proj {
                if d == norm(&p.join(rel)) {
                    return Some(id);
                }
            }
        }
        None
    }
    fn project_scan_dirs(&self) -> Vec<PathBuf> {
        match &self.project {
            Some(p) => [
                ".agents/skills",
                ".claude/skills",
                ".codex/skills",
                ".gemini/skills",
                ".cursor/skills",
                ".opencode/skills",
                ".github/skills",
            ]
            .iter()
            .map(|r| p.join(r))
            .collect(),
            None => vec![],
        }
    }
}

// ------------------------------------------------------------------ helpers

fn io<T>(r: std::io::Result<T>, what: &str, p: &Path) -> Res<T> {
    r.map_err(|e| format!("io_failed: {what} {}: {e}", p.display()))
}

/// Canonicalize the longest existing ancestor and re-append the rest.
fn norm(p: &Path) -> PathBuf {
    if let Ok(c) = crate::platform::canonicalize(p) {
        return c;
    }
    match (p.parent(), p.file_name()) {
        (Some(parent), Some(name)) if !parent.as_os_str().is_empty() => norm(parent).join(name),
        _ => p.to_path_buf(),
    }
}

fn lexical(p: &Path) -> PathBuf {
    let mut out = PathBuf::new();
    for c in p.components() {
        match c {
            Component::ParentDir => {
                out.pop();
            }
            Component::CurDir => {}
            other => out.push(other.as_os_str()),
        }
    }
    out
}

/// Where a symlink points, resolved against its parent when relative.
fn resolve_link(link: &Path) -> Option<PathBuf> {
    let t = fs::read_link(link).ok()?;
    Some(if t.is_absolute() {
        lexical(&t)
    } else {
        lexical(&link.parent()?.join(t))
    })
}

fn is_symlink(p: &Path) -> bool {
    fs::symlink_metadata(p)
        .map(|m| m.file_type().is_symlink())
        .unwrap_or(false)
}

fn exists_any(p: &Path) -> bool {
    fs::symlink_metadata(p).is_ok()
}

fn valid_name(n: &str) -> bool {
    let b = n.as_bytes();
    if b.is_empty() || b.len() > 64 {
        return false;
    }
    let ok = |c: u8| c.is_ascii_lowercase() || c.is_ascii_digit();
    ok(b[0]) && ok(b[b.len() - 1]) && b.iter().all(|&c| ok(c) || c == b'-')
}

fn check_name(n: &str) -> Res<()> {
    if valid_name(n) {
        Ok(())
    } else {
        Err(format!(
            "invalid_name: {n:?} must match ^[a-z0-9]([a-z0-9-]*[a-z0-9])?$ and be at most 64 characters"
        ))
    }
}

fn now() -> String {
    chrono::Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Secs, true)
}

fn sha_hex(bytes: &[u8]) -> String {
    Sha256::digest(bytes)
        .iter()
        .map(|b| format!("{b:02x}"))
        .collect()
}

fn skip_entry(name: &str) -> bool {
    name == ".git" || name == "node_modules" || name == ".DS_Store"
}

/// Sorted relative file paths below `dir` (symlinked directories are not followed).
fn walk_files(dir: &Path) -> Vec<PathBuf> {
    fn rec(base: &Path, dir: &Path, out: &mut Vec<PathBuf>, depth: usize) {
        if depth > 12 {
            return;
        }
        let Ok(rd) = fs::read_dir(dir) else { return };
        for e in rd.flatten() {
            let name = e.file_name().to_string_lossy().into_owned();
            if skip_entry(&name) {
                continue;
            }
            let p = e.path();
            match e.file_type() {
                Ok(t) if t.is_dir() => rec(base, &p, out, depth + 1),
                Ok(_) => {
                    if let Ok(r) = p.strip_prefix(base) {
                        out.push(r.to_path_buf());
                    }
                }
                Err(_) => {}
            }
        }
    }
    let mut out = vec![];
    rec(dir, dir, &mut out, 0);
    out.sort();
    out
}

fn hash_dir(dir: &Path) -> String {
    let mut h = Sha256::new();
    for rel in walk_files(dir) {
        h.update(rel.to_string_lossy().as_bytes());
        h.update([0]);
        h.update(fs::read(dir.join(&rel)).unwrap_or_default());
        h.update([0]);
    }
    h.finalize().iter().map(|b| format!("{b:02x}")).collect()
}

fn copy_dir(src: &Path, dst: &Path) -> Res<()> {
    io(fs::create_dir_all(dst), "create", dst)?;
    for rel in walk_files(src) {
        let to = dst.join(&rel);
        if let Some(parent) = to.parent() {
            io(fs::create_dir_all(parent), "create", parent)?;
        }
        io(fs::copy(src.join(&rel), &to), "copy", &to)?;
    }
    Ok(())
}

fn move_dir(src: &Path, dst: &Path) -> Res<()> {
    if fs::rename(src, dst).is_ok() {
        return Ok(());
    }
    // Cross-filesystem: copy then remove.
    copy_dir(src, dst)?;
    io(fs::remove_dir_all(src), "remove", src)
}

fn write_atomic(path: &Path, bytes: &[u8]) -> Res<()> {
    if let Some(parent) = path.parent() {
        io(fs::create_dir_all(parent), "create", parent)?;
    }
    let tmp = path.with_extension(format!("tmp-{}", uuid::Uuid::new_v4().simple()));
    io(fs::write(&tmp, bytes), "write", &tmp)?;
    io(fs::rename(&tmp, path), "rename", path)
}

#[cfg(unix)]
fn symlink(target: &Path, link: &Path) -> std::io::Result<()> {
    std::os::unix::fs::symlink(target, link)
}
#[cfg(windows)]
fn symlink(target: &Path, link: &Path) -> std::io::Result<()> {
    std::os::windows::fs::symlink_dir(target, link)
}

// -------------------------------------------------------------- frontmatter

type FmEntries = Vec<(String, Vec<String>)>;

/// Splits `---` frontmatter into ordered (key, raw lines) entries plus the body.
fn split_fm(text: &str) -> Option<(FmEntries, String)> {
    let text = text.strip_prefix('\u{feff}').unwrap_or(text);
    let mut lines = text.split('\n');
    if lines.next().map(|l| l.trim_end()) != Some("---") {
        return None;
    }
    let mut entries: FmEntries = vec![];
    let mut closed = false;
    let mut consumed = 4;
    for line in lines {
        consumed += line.len() + 1;
        if line.trim_end() == "---" {
            closed = true;
            break;
        }
        let cont = line.starts_with(' ')
            || line.starts_with('\t')
            || line.trim().is_empty()
            || line.trim_start().starts_with('#');
        if !cont {
            if let Some((k, _)) = line.split_once(':') {
                entries.push((
                    k.trim().to_string(),
                    vec![line.trim_end_matches('\r').to_string()],
                ));
                continue;
            }
        }
        if let Some(last) = entries.last_mut() {
            last.1.push(line.trim_end_matches('\r').to_string());
        }
    }
    if !closed {
        return None;
    }
    let body = text
        .get(consumed.min(text.len())..)
        .unwrap_or("")
        .to_string();
    Some((entries, body))
}

fn unquote(v: &str) -> String {
    let v = v.trim();
    if v.len() >= 2 && v.starts_with('"') && v.ends_with('"') {
        v[1..v.len() - 1]
            .replace("\\\"", "\"")
            .replace("\\\\", "\\")
    } else if v.len() >= 2 && v.starts_with('\'') && v.ends_with('\'') {
        v[1..v.len() - 1].replace("''", "'")
    } else {
        v.to_string()
    }
}

fn entry_value(raw: &[String]) -> String {
    let first = raw[0]
        .split_once(':')
        .map(|x| x.1)
        .unwrap_or("")
        .trim()
        .to_string();
    let rest: Vec<&str> = raw[1..]
        .iter()
        .map(|l| l.trim())
        .filter(|l| !l.is_empty() && !l.starts_with('#'))
        .collect();
    if matches!(first.as_str(), ">" | "|" | ">-" | "|-" | ">+" | "|+") || first.is_empty() {
        rest.join(" ")
    } else if rest.is_empty() {
        unquote(&first)
    } else {
        format!("{} {}", unquote(&first), rest.join(" "))
    }
}

fn fm_get(entries: &FmEntries, key: &str) -> Option<String> {
    entries
        .iter()
        .find(|(k, _)| k == key)
        .map(|(_, raw)| entry_value(raw))
}

fn yaml_scalar(v: &str) -> String {
    let one: String = v.split_whitespace().collect::<Vec<_>>().join(" ");
    let needs = one.is_empty()
        || one.contains(": ")
        || one.contains(" #")
        || one.ends_with(':')
        || one.starts_with(|c: char| "-?:,[]{}#&*!|>'\"%@`".contains(c));
    if needs {
        format!("\"{}\"", one.replace('\\', "\\\\").replace('"', "\\\""))
    } else {
        one
    }
}

struct Parsed {
    name: String,
    description: String,
    errors: Vec<String>,
    lint: Vec<String>,
}

fn parse_skill(dir: &Path) -> Parsed {
    let folder = dir
        .file_name()
        .map(|n| n.to_string_lossy().into_owned())
        .unwrap_or_default();
    let mut p = Parsed {
        name: folder.clone(),
        description: String::new(),
        errors: vec![],
        lint: vec![],
    };
    let text = match fs::read_to_string(dir.join("SKILL.md")) {
        Ok(t) => t,
        Err(e) => {
            p.errors.push(format!("SKILL.md unreadable: {e}"));
            return p;
        }
    };
    let Some((entries, _)) = split_fm(&text) else {
        p.errors
            .push("SKILL.md has no parsable `---` frontmatter".into());
        return p;
    };
    match fm_get(&entries, "name").filter(|n| !n.is_empty()) {
        Some(n) => {
            if n != folder {
                p.lint
                    .push(format!("name {n:?} does not match folder {folder:?}"));
            }
            if !valid_name(&n) {
                p.lint.push(format!(
                    "name {n:?} must match ^[a-z0-9]([a-z0-9-]*[a-z0-9])?$ (max 64)"
                ));
            }
            p.name = n;
        }
        None => p.lint.push("missing name".into()),
    }
    p.description = fm_get(&entries, "description").unwrap_or_default();
    if p.description.is_empty() {
        p.lint.push("missing description".into());
    } else if p.description.chars().count() > DESCRIPTION_MAX {
        p.lint.push(format!(
            "description is {} chars (over {DESCRIPTION_MAX})",
            p.description.chars().count()
        ));
    }
    p
}

// --------------------------------------------------------------------- lock

#[derive(Serialize, Deserialize, Clone, Default)]
#[serde(rename_all = "camelCase")]
struct Source {
    kind: String,
    #[serde(skip_serializing_if = "Option::is_none", default)]
    url: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none", default)]
    commit: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none", default)]
    subdir: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none", default)]
    original_path: Option<String>,
}

#[derive(Serialize, Deserialize, Clone)]
#[serde(rename_all = "camelCase")]
struct LockEntry {
    source: Source,
    installed_at: String,
    updated_at: String,
    hash: String,
    /// Master switch: when true Freddai keeps the skill in its library but links it nowhere.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    disabled: bool,
}

#[derive(Serialize, Deserialize)]
struct Lock {
    version: u32,
    skills: BTreeMap<String, LockEntry>,
}

fn read_lock(path: &Path) -> Res<Lock> {
    match fs::read_to_string(path) {
        Ok(t) => serde_json::from_str(&t)
            .map_err(|e| format!("lockfile_invalid: {}: {e}", path.display())),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(Lock {
            version: 1,
            skills: BTreeMap::new(),
        }),
        Err(e) => Err(format!("io_failed: read {}: {e}", path.display())),
    }
}

fn write_lock(path: &Path, lock: &Lock) -> Res<()> {
    let text = serde_json::to_string_pretty(lock).map_err(|e| e.to_string())?;
    write_atomic(path, format!("{text}\n").as_bytes())
}

fn lock_upsert(ctx: &Ctx, scope: &str, name: &str, source: Source, dir: &Path) -> Res<()> {
    let path = ctx.lock_path(scope)?;
    let mut lock = read_lock(&path)?;
    let t = now();
    let installed = lock
        .skills
        .get(name)
        .map(|e| e.installed_at.clone())
        .unwrap_or_else(|| t.clone());
    let disabled = lock.skills.get(name).is_some_and(|e| e.disabled);
    lock.skills.insert(
        name.to_string(),
        LockEntry {
            source,
            installed_at: installed,
            updated_at: t,
            hash: hash_dir(dir),
            disabled,
        },
    );
    write_lock(&path, &lock)
}

// --------------------------------------------------------------- projection

enum Link {
    Ok,
    Conflict(String),
}

fn ensure_link(ctx: &Ctx, link: &Path, target: &Path, desired: &Path) -> Res<Link> {
    // `desired` is the literal symlink value (absolute or relative); `target` the resolved destination.
    match fs::symlink_metadata(link) {
        Err(_) => {
            if let Some(parent) = link.parent() {
                io(fs::create_dir_all(parent), "create", parent)?;
            }
            io(symlink(desired, link), "symlink", link)?;
            Ok(Link::Ok)
        }
        Ok(m) if m.file_type().is_symlink() => {
            if fs::read_link(link).ok().as_deref() == Some(desired) {
                return Ok(Link::Ok);
            }
            let resolved = resolve_link(link).unwrap_or_default();
            // A dangling link gives the agent nothing, so ours may replace it, whoever made it.
            if ctx.is_ours(&resolved) || !link.exists() {
                io(fs::remove_file(link), "remove", link)?;
                io(symlink(desired, link), "symlink", link)?;
                Ok(Link::Ok)
            } else if norm(link) == norm(target) {
                Ok(Link::Ok)
            } else {
                Ok(Link::Conflict(format!(
                    "conflict: {} is a symlink to {}",
                    link.display(),
                    resolved.display()
                )))
            }
        }
        Ok(_) => Ok(Link::Conflict(format!(
            "conflict: {} is a real directory",
            link.display()
        ))),
    }
}

/// True when the skill's lock entry carries the master-switch-off flag.
fn is_disabled(ctx: &Ctx, scope: &str, name: &str) -> bool {
    ctx.lock_path(scope)
        .and_then(|p| read_lock(&p))
        .is_ok_and(|l| l.skills.get(name).is_some_and(|e| e.disabled))
}

/// Projects one managed skill outward. Conflicts are collected, never fatal.
fn project(ctx: &Ctx, scope: &str, name: &str) -> Res<Vec<String>> {
    if is_disabled(ctx, scope, name) {
        return Ok(vec![]);
    }
    let mut conflicts = vec![];
    let mut push = |r: Res<Link>| -> Res<()> {
        if let Link::Conflict(c) = r? {
            conflicts.push(c);
        }
        Ok(())
    };
    if scope == "global" {
        let target = ctx.store().join(name);
        for h in &ctx.claude_homes {
            push(ensure_link(
                ctx,
                &h.join("skills").join(name),
                &target,
                &target,
            ))?;
        }
        push(ensure_link(
            ctx,
            &ctx.agents_user().join(name),
            &target,
            &target,
        ))?;
    } else if let Some(p) = &ctx.project {
        let target = p.join(".agents/skills").join(name);
        let rel = PathBuf::from("../../.agents/skills").join(name);
        push(ensure_link(
            ctx,
            &p.join(".claude/skills").join(name),
            &target,
            &rel,
        ))?;
    }
    Ok(conflicts)
}

fn managed_names(ctx: &Ctx, scope: &str) -> Vec<String> {
    let Ok(dir) = ctx.scope_dir(scope) else {
        return vec![];
    };
    let mut v: Vec<String> = fs::read_dir(dir)
        .map(|rd| {
            rd.flatten()
                .filter(|e| {
                    e.path().join("SKILL.md").is_file()
                        && !e.file_name().to_string_lossy().starts_with('.')
                })
                .map(|e| e.file_name().to_string_lossy().into_owned())
                .collect()
        })
        .unwrap_or_default();
    v.sort();
    v
}

/// Every place a symlink to `<scope store>/<name>` could live (for removal).
fn candidate_links(ctx: &Ctx, scope: &str, name: &str, extra: Option<&str>) -> Vec<PathBuf> {
    let dirs = if scope == "global" {
        ctx.global_scan_dirs()
    } else {
        ctx.project_scan_dirs()
    };
    let mut v: Vec<PathBuf> = dirs.into_iter().map(|d| d.join(name)).collect();
    if let Some(e) = extra {
        v.push(PathBuf::from(e));
    }
    v
}

fn unlink_ours(ctx: &Ctx, scope: &str, name: &str, extra: Option<&str>) -> Res<usize> {
    let canonical = ctx.scope_dir(scope)?.join(name);
    let mut n = 0;
    for p in candidate_links(ctx, scope, name, extra) {
        if !is_symlink(&p) || p == canonical {
            continue;
        }
        if resolve_link(&p).is_some_and(|r| norm(&r) == norm(&canonical) || ctx.is_ours(&r)) {
            io(fs::remove_file(&p), "remove", &p)?;
            n += 1;
        }
    }
    Ok(n)
}

// ---------------------------------------------------------------- discovery

#[derive(Clone)]
struct Found {
    scope: &'static str,
    folder: String,
    canon: PathBuf,
    locations: Vec<PathBuf>,
    plugin: bool,
}

fn scan_dir(
    dir: &Path,
    scope: &'static str,
    plugin: bool,
    found: &mut Vec<Found>,
    errors: &mut Vec<String>,
) {
    let Ok(rd) = fs::read_dir(dir) else { return };
    let mut entries: Vec<_> = rd.flatten().collect();
    entries.sort_by_key(|e| e.file_name());
    for e in entries {
        let folder = e.file_name().to_string_lossy().into_owned();
        if folder.starts_with('.') {
            continue;
        }
        let loc = e.path();
        if is_symlink(&loc) && !loc.exists() {
            errors.push(format!(
                "broken_link: {} points to a missing target",
                loc.display()
            ));
            continue;
        }
        if !loc.join("SKILL.md").is_file() {
            continue;
        }
        let canon = norm(&loc);
        match found.iter_mut().find(|f| f.canon == canon) {
            Some(f) => f.locations.push(loc),
            None => found.push(Found {
                scope,
                folder,
                canon,
                locations: vec![loc],
                plugin,
            }),
        }
    }
}

/// Every `skills` folder below `<claude home>/plugins`.
fn plugin_skill_dirs(home: &Path) -> Vec<PathBuf> {
    fn rec(dir: &Path, depth: usize, out: &mut Vec<PathBuf>) {
        if depth > 8 {
            return;
        }
        let Ok(rd) = fs::read_dir(dir) else { return };
        for e in rd.flatten() {
            let name = e.file_name().to_string_lossy().into_owned();
            if name.starts_with('.')
                || name == "node_modules"
                || !e.file_type().map(|t| t.is_dir()).unwrap_or(false)
            {
                continue;
            }
            if name == "skills" {
                out.push(e.path());
            } else {
                rec(&e.path(), depth + 1, out);
            }
        }
    }
    let mut dirs = vec![];
    rec(&home.join("plugins"), 0, &mut dirs);
    dirs
}

fn scan_plugins(home: &Path, found: &mut Vec<Found>, errors: &mut Vec<String>) {
    for d in plugin_skill_dirs(home) {
        scan_dir(&d, "global", true, found, errors);
    }
}

fn discover(ctx: &Ctx, errors: &mut Vec<String>) -> Vec<Found> {
    let mut found: Vec<Found> = vec![];
    scan_dir(&ctx.store(), "global", false, &mut found, errors);
    for d in ctx.global_scan_dirs() {
        scan_dir(&d, "global", false, &mut found, errors);
    }
    for h in &ctx.claude_homes {
        scan_plugins(h, &mut found, errors);
    }
    for d in ctx.project_scan_dirs() {
        scan_dir(&d, "project", false, &mut found, errors);
    }
    // Scope is decided by where the canonical directory lives.
    let store = norm(&ctx.store());
    let pstore = ctx.project_skills().map(|p| norm(&p));
    for f in &mut found {
        if f.canon.starts_with(&store) {
            f.scope = "global";
        } else if pstore.as_ref().is_some_and(|p| f.canon.starts_with(p)) {
            f.scope = "project";
        }
    }
    found
}

fn is_managed(ctx: &Ctx, f: &Found) -> bool {
    !f.plugin
        && (f.canon.starts_with(norm(&ctx.store()))
            || ctx
                .project_skills()
                .is_some_and(|p| f.canon.starts_with(norm(&p))))
}

fn external_id(canon: &Path) -> String {
    format!(
        "external:{}",
        &sha_hex(canon.to_string_lossy().as_bytes())[..16]
    )
}

fn skill_id(ctx: &Ctx, f: &Found) -> String {
    if is_managed(ctx, f) {
        format!("{}:{}", f.scope, f.folder)
    } else {
        external_id(&f.canon)
    }
}

struct Vis {
    native: Option<PathBuf>,
    linked: Option<PathBuf>,
    other: Option<PathBuf>,
    missing: Vec<PathBuf>,
}

fn visibility(ctx: &Ctx, dirs: &[PathBuf], f: &Found) -> Vis {
    let mut v = Vis {
        native: None,
        linked: None,
        other: None,
        missing: vec![],
    };
    for d in dirs {
        let p = d.join(&f.folder);
        if !exists_any(&p) {
            v.missing.push(d.clone());
            continue;
        }
        if norm(&p) == f.canon {
            let ours = is_symlink(&p) && resolve_link(&p).is_some_and(|r| ctx.is_ours(&r));
            if ours {
                v.linked.get_or_insert(p);
            } else {
                v.native.get_or_insert(p);
            }
        } else {
            v.other.get_or_insert(p);
            v.missing.push(d.clone());
        }
    }
    v
}

fn build_skills(ctx: &Ctx, errors: &mut Vec<String>) -> Res<Vec<Value>> {
    let found = discover(ctx, errors);
    let glock = read_lock(&ctx.lock_path("global")?).unwrap_or(Lock {
        version: 1,
        skills: BTreeMap::new(),
    });
    let plock = match ctx.project_skills() {
        Some(_) => read_lock(&ctx.lock_path("project")?).unwrap_or(Lock {
            version: 1,
            skills: BTreeMap::new(),
        }),
        None => Lock {
            version: 1,
            skills: BTreeMap::new(),
        },
    };
    let toggles = Toggles::load(ctx, errors);
    let mut out = vec![];
    for f in &found {
        let parsed = parse_skill(&f.canon);
        let managed = is_managed(ctx, f);
        let entry = if managed {
            (if f.scope == "global" { &glock } else { &plock })
                .skills
                .get(&f.folder)
        } else {
            None
        };
        let source = if f.plugin {
            json!({ "kind": "plugin", "path": f.canon })
        } else if managed {
            match entry {
                Some(e) => {
                    let mut s = serde_json::to_value(&e.source).unwrap_or(json!({}));
                    s["path"] = json!(f.canon);
                    s
                }
                None => json!({ "kind": "local", "path": f.canon }),
            }
        } else {
            json!({ "kind": "external", "path": f.canon })
        };
        let mut harnesses = Map::new();
        let mut own_hash: Option<String> = None;
        for h in &HARNESSES {
            let cell = if !h.supported {
                json!({ "status": "unsupported" })
            } else if f.plugin {
                if h.id == "claude" {
                    json!({ "status": "native", "path": f.canon })
                } else {
                    json!({ "status": "hidden" })
                }
            } else {
                let dirs = if f.scope == "global" {
                    harness_user_dirs(h.id, &ctx.home, &ctx.claude_homes)
                } else if let Some(p) = &ctx.project {
                    harness_project_dirs(h.id, p)
                } else {
                    vec![]
                };
                let v = visibility(ctx, &dirs, f);
                if let Some(p) = v.native.clone() {
                    json!({ "status": "native", "path": p })
                } else if let Some(p) = v.linked.clone() {
                    let mut c = json!({ "status": "linked", "path": p });
                    if h.id == "claude" && managed && !v.missing.is_empty() {
                        c["detail"] = json!(format!(
                            "not linked in {}",
                            v.missing
                                .iter()
                                .map(|m| m.display().to_string())
                                .collect::<Vec<_>>()
                                .join(", ")
                        ));
                    }
                    c
                } else if let Some(other) = v.other.clone() {
                    let mine = own_hash.get_or_insert_with(|| hash_dir(&f.canon)).clone();
                    if hash_dir(&norm(&other)) == mine {
                        json!({ "status": "native", "path": other, "detail": "identical copy" })
                    } else {
                        json!({ "status": "conflict", "path": other, "detail": format!("a different skill named {} already exists here", f.folder) })
                    }
                } else {
                    json!({ "status": "hidden" })
                }
            };
            let mut cell = cell;
            if h.supports_toggle
                && matches!(cell["status"].as_str(), Some("native" | "linked"))
                && !(f.plugin)
            {
                let path = cell["path"].as_str().map(PathBuf::from);
                let off = match h.id {
                    "claude" => toggles.claude_off(&parsed.name),
                    _ => toggles.codex_off(path.as_deref(), &f.canon, &parsed.name),
                };
                cell["enabled"] = json!(!off);
            }
            harnesses.insert(h.id.to_string(), cell);
        }
        let mut lint = parsed.lint.clone();
        if f.plugin {
            lint.retain(|l| !l.starts_with("name ")); // plugin skills are namespaced; not ours to lint
        }
        let mut errs = parsed.errors.clone();
        for e in &parsed.errors {
            errors.push(format!("{}: {e}", f.canon.display()));
        }
        errs.dedup();
        let desc_chars = parsed.description.chars().count();
        let enabled = !entry.is_some_and(|e| e.disabled);
        let mut found_on: Vec<&str> = vec![];
        let mut shared = false;
        if !managed && !f.plugin {
            for l in &f.locations {
                match l.parent().and_then(|d| ctx.dir_owner(d)) {
                    Some("shared") => shared = true,
                    Some(id) if !found_on.contains(&id) => found_on.push(id),
                    _ => {}
                }
            }
        }
        out.push(json!({
            "id": skill_id(ctx, f),
            "name": parsed.name,
            "folder": f.folder,
            "description": parsed.description,
            "scope": f.scope,
            "managed": managed,
            "source": source,
            "path": f.canon,
            "locations": f.locations,
            "harnesses": harnesses,
            "lint": lint,
            "errors": errs,
            "descriptionChars": desc_chars,
            "enabled": enabled,
            "foundOn": { "agents": found_on, "shared": shared },
            "updatedAt": entry.map(|e| e.updated_at.clone()),
        }));
    }
    out.sort_by(|a, b| {
        (a["scope"].as_str(), a["name"].as_str(), a["id"].as_str()).cmp(&(
            b["scope"].as_str(),
            b["name"].as_str(),
            b["id"].as_str(),
        ))
    });
    Ok(out)
}

fn list(ctx: &Ctx) -> Res<Value> {
    let mut errors = vec![];
    let skills = build_skills(ctx, &mut errors)?;
    let mut per: Map<String, Value> = Map::new();
    for h in &HARNESSES {
        let chars: usize = skills
            .iter()
            .filter(|s| {
                matches!(
                    s["harnesses"][h.id]["status"].as_str(),
                    Some("native" | "linked")
                )
            })
            .map(|s| {
                s["name"].as_str().unwrap_or("").chars().count()
                    + s["descriptionChars"].as_u64().unwrap_or(0) as usize
            })
            .sum();
        per.insert(h.id.to_string(), json!(chars));
    }
    errors.sort();
    errors.dedup();
    Ok(json!({
        "brokenLinks": broken_links(ctx),
        "trashPath": ctx.root.join("trash/skills"),
        "storePath": ctx.store(),
        "skills": skills,
        "harnesses": HARNESSES.iter().map(|h| json!({
            "id": h.id, "label": h.label, "readsAgentsDir": h.reads_agents,
            "supportsToggle": h.supports_toggle, "supported": h.supported,
        })).collect::<Vec<_>>(),
        "budget": { "perHarness": per, "caps": { "claude": CLAUDE_CAP_CHARS, "codex": CODEX_CAP_CHARS }, "approximate": true },
        "errors": errors,
    }))
}

/// Structured twin of the `broken_link:` strings in `errors`: every dangling symlink in a scanned folder.
fn broken_links(ctx: &Ctx) -> Vec<Value> {
    let mut out = vec![];
    let mut seen: Vec<PathBuf> = vec![];
    for dir in ctx.all_scan_dirs() {
        let Ok(rd) = fs::read_dir(&dir) else { continue };
        let mut entries: Vec<_> = rd.flatten().collect();
        entries.sort_by_key(|e| e.file_name());
        for e in entries {
            let name = e.file_name().to_string_lossy().into_owned();
            let p = e.path();
            if name.starts_with('.') || !is_symlink(&p) || p.exists() || seen.contains(&p) {
                continue;
            }
            seen.push(p.clone());
            out.push(json!({
                "kind": "broken_link",
                "name": name,
                "path": p,
                "dir": dir,
                "target": fs::read_link(&p).map(|t| t.to_string_lossy().into_owned()).unwrap_or_default(),
            }));
        }
    }
    out
}

fn find_skill(ctx: &Ctx, id: &str) -> Res<Value> {
    let mut errors = vec![];
    build_skills(ctx, &mut errors)?
        .into_iter()
        .find(|s| s["id"] == id)
        .ok_or_else(|| format!("skill_not_found: {id}"))
}

/// Resolves an id to (scope, folder name, canonical dir) for managed skills.
fn managed_target(ctx: &Ctx, id: &str) -> Res<(&'static str, String, PathBuf)> {
    let (scope, name) = id
        .split_once(':')
        .ok_or_else(|| format!("invalid_id: {id}"))?;
    let scope: &'static str = match scope {
        "global" => "global",
        "project" => "project",
        "external" => {
            return Err(format!(
                "not_managed: {id} is not managed by Freddai; adopt it first"
            ))
        }
        _ => return Err(format!("invalid_id: {id}")),
    };
    if name.contains(['/', '\\']) || name == ".." || name.is_empty() {
        return Err(format!("invalid_id: {id}"));
    }
    let dir = ctx.scope_dir(scope)?.join(name);
    if !dir.join("SKILL.md").is_file() {
        return Err(format!("skill_not_found: {id}"));
    }
    Ok((scope, name.to_string(), dir))
}

/// Resolves any id (managed or external) to its directory.
fn any_dir(ctx: &Ctx, id: &str) -> Res<PathBuf> {
    if id.starts_with("external:") {
        let s = find_skill(ctx, id)?;
        return Ok(PathBuf::from(s["path"].as_str().unwrap_or_default()));
    }
    managed_target(ctx, id).map(|t| t.2)
}

// ------------------------------------------------------------------ actions

fn create(ctx: &Ctx, name: &str, description: &str, body: &str, scope: &str) -> Res<Value> {
    check_name(name)?;
    if description.trim().is_empty() {
        return Err("invalid_description: description is required".into());
    }
    let base = ctx.scope_dir(scope)?;
    let dir = base.join(name);
    if exists_any(&dir) {
        return Err(format!("skill_exists: {name}"));
    }
    io(fs::create_dir_all(&dir), "create", &dir)?;
    let text = format!(
        "---\nname: {name}\ndescription: {}\n---\n\n{}\n",
        yaml_scalar(description),
        body.trim_end()
    );
    io(fs::write(dir.join("SKILL.md"), text), "write", &dir)?;
    lock_upsert(
        ctx,
        scope,
        name,
        Source {
            kind: "local".into(),
            ..Default::default()
        },
        &dir,
    )?;
    project(ctx, scope, name)?;
    sync_all(ctx)?;
    find_skill(ctx, &format!("{scope}:{name}"))
}

struct Candidate {
    name: String,
    description: String,
    subdir: String,
    dir: PathBuf,
}

fn find_skill_dirs(base: &Path, root: &Path) -> Vec<Candidate> {
    fn rec(dir: &Path, root: &Path, depth: usize, out: &mut Vec<Candidate>) {
        if dir.join("SKILL.md").is_file() {
            let p = parse_skill(dir);
            let subdir = dir
                .strip_prefix(root)
                .unwrap_or(dir)
                .to_string_lossy()
                .into_owned();
            out.push(Candidate {
                name: p.name,
                description: p.description,
                subdir,
                dir: dir.to_path_buf(),
            });
            return;
        }
        if depth > 6 {
            return;
        }
        let Ok(rd) = fs::read_dir(dir) else { return };
        let mut es: Vec<_> = rd.flatten().collect();
        es.sort_by_key(|e| e.file_name());
        for e in es {
            let n = e.file_name().to_string_lossy().into_owned();
            if skip_entry(&n) || !e.file_type().map(|t| t.is_dir()).unwrap_or(false) {
                continue;
            }
            rec(&e.path(), root, depth + 1, out);
        }
    }
    let mut out = vec![];
    rec(base, root, 0, &mut out);
    out
}

fn run_git(args: &[&str], cwd: Option<&Path>) -> Res<String> {
    let mut c = Command::new("git");
    c.args(args);
    if let Some(d) = cwd {
        c.current_dir(d);
    }
    let out = c
        .output()
        .map_err(|e| format!("git_failed: cannot run git: {e}"))?;
    if !out.status.success() {
        return Err(format!(
            "git_failed: {}",
            String::from_utf8_lossy(&out.stderr).trim()
        ));
    }
    Ok(String::from_utf8_lossy(&out.stdout).trim().to_string())
}

/// (git url, subpath) for a URL, `owner/repo`, or `owner/repo/path/to/skill`.
fn parse_source(source: &str) -> (String, String) {
    let s = source.trim();
    let is_url = ["http://", "https://", "git@", "ssh://", "file://", "git://"]
        .iter()
        .any(|p| s.starts_with(p));
    if is_url || s.ends_with(".git") {
        return (s.to_string(), String::new());
    }
    let parts: Vec<&str> = s.trim_matches('/').split('/').collect();
    if parts.len() >= 2 {
        return (
            format!("https://github.com/{}/{}.git", parts[0], parts[1]),
            parts[2..].join("/"),
        );
    }
    (s.to_string(), String::new())
}

struct TempDir(PathBuf);
impl Drop for TempDir {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

/// Clones `url` shallowly; returns (guard, clone dir, HEAD commit).
fn clone_repo(url: &str) -> Res<(TempDir, PathBuf, String)> {
    let tmp = TempDir(
        std::env::temp_dir().join(format!("freddai-skill-{}", uuid::Uuid::new_v4().simple())),
    );
    io(fs::create_dir_all(&tmp.0), "create", &tmp.0)?;
    let dest = tmp.0.join("repo");
    run_git(
        &["clone", "--depth", "1", url, &dest.to_string_lossy()],
        None,
    )?;
    let commit = run_git(&["rev-parse", "HEAD"], Some(&dest))?;
    Ok((tmp, dest, commit))
}

fn install(ctx: &Ctx, source: &str, scope: &str, pick: Option<&str>, replace: bool) -> Res<Value> {
    let base = ctx.scope_dir(scope)?;
    let local = Path::new(source).is_absolute() && Path::new(source).is_dir();
    let (guard, root, commit, url, sub): (
        Option<TempDir>,
        PathBuf,
        Option<String>,
        Option<String>,
        String,
    ) = if local {
        (None, PathBuf::from(source), None, None, String::new())
    } else {
        let (url, sub) = parse_source(source);
        let (g, dir, commit) = clone_repo(&url)?;
        (Some(g), dir, Some(commit), Some(url), sub)
    };
    let _keep = guard;
    let search = if sub.is_empty() {
        root.clone()
    } else {
        root.join(&sub)
    };
    if !search.is_dir() {
        return Err(format!(
            "skill_not_found: path {sub:?} does not exist in {source}"
        ));
    }
    let cands = find_skill_dirs(&search, &root);
    let chosen = match (cands.len(), pick) {
        (0, _) => return Err(format!("skill_not_found: no SKILL.md found in {source}")),
        (_, Some(p)) => cands
            .iter()
            .find(|c| c.name == p || c.subdir == p || c.dir.file_name().is_some_and(|n| n == p))
            .ok_or_else(|| {
                format!(
                    "skill_not_found: {p:?} is not among {}",
                    cands
                        .iter()
                        .map(|c| c.name.clone())
                        .collect::<Vec<_>>()
                        .join(", ")
                )
            })?,
        (1, None) => &cands[0],
        _ => {
            return Ok(json!({ "candidates": cands.iter().map(|c| json!({
                "name": c.name, "description": c.description, "subdir": c.subdir,
            })).collect::<Vec<_>>() }));
        }
    };
    // Folder name is the skill name; a repo-root skill takes its frontmatter name.
    let folder = if chosen.dir == root {
        chosen.name.clone()
    } else {
        chosen
            .dir
            .file_name()
            .map(|n| n.to_string_lossy().into_owned())
            .unwrap_or_default()
    };
    check_name(&folder)?;
    let dest = base.join(&folder);
    if exists_any(&dest) {
        if !replace {
            return Err(format!("skill_exists: {folder}"));
        }
        if scope == "global"
            && !read_lock(&ctx.lock_path(scope)?)?
                .skills
                .contains_key(&folder)
        {
            return Err(format!(
                "conflict: {} is a real directory not managed by Freddai",
                dest.display()
            ));
        }
        io(fs::remove_dir_all(&dest), "remove", &dest)?;
    }
    io(fs::create_dir_all(&base), "create", &base)?;
    // Reserve the folder atomically. Two clients can finish cloning at the same time.
    if let Err(error) = fs::create_dir(&dest) {
        if error.kind() == std::io::ErrorKind::AlreadyExists {
            return Err(format!("skill_exists: {folder}"));
        }
        return Err(format!("create {}: {error}", dest.display()));
    }
    copy_dir(&chosen.dir, &dest)?;
    let source = Source {
        kind: if url.is_some() {
            "git".into()
        } else {
            "local".into()
        },
        url,
        commit,
        subdir: Some(chosen.subdir.clone()).filter(|s| !s.is_empty()),
        original_path: if local {
            Some(source.to_string())
        } else {
            None
        },
    };
    lock_upsert(ctx, scope, &folder, source, &dest)?;
    project(ctx, scope, &folder)?;
    sync_all(ctx)?;
    find_skill(ctx, &format!("{scope}:{folder}"))
}

fn update(ctx: &Ctx, id: &str) -> Res<Value> {
    let (scope, name, dir) = managed_target(ctx, id)?;
    let lock_path = ctx.lock_path(scope)?;
    let mut lock = read_lock(&lock_path)?;
    let entry = lock
        .skills
        .get(&name)
        .cloned()
        .ok_or_else(|| format!("not_updatable: {name} has no lock entry"))?;
    let url = match (&entry.source.kind[..], &entry.source.url) {
        ("git", Some(u)) => u.clone(),
        _ => return Err(format!("not_updatable: {name} was not installed from git")),
    };
    let (_g, root, commit) = clone_repo(&url)?;
    let sub = entry.source.subdir.clone().unwrap_or_default();
    let src = if sub.is_empty() {
        root.clone()
    } else {
        root.join(&sub)
    };
    if !src.join("SKILL.md").is_file() {
        return Err(format!(
            "skill_not_found: {sub:?} no longer holds a SKILL.md at {commit}"
        ));
    }
    let parent = dir.parent().ok_or("invalid skill path")?.to_path_buf();
    let fresh = parent.join(format!(".{name}.new-{}", uuid::Uuid::new_v4().simple()));
    let old = parent.join(format!(".{name}.old-{}", uuid::Uuid::new_v4().simple()));
    copy_dir(&src, &fresh)?;
    io(fs::rename(&dir, &old), "rename", &dir)?;
    if let Err(e) = fs::rename(&fresh, &dir) {
        let _ = fs::rename(&old, &dir);
        return Err(format!("io_failed: rename {}: {e}", dir.display()));
    }
    let _ = fs::remove_dir_all(&old);
    let t = now();
    let hash = hash_dir(&dir);
    if let Some(e) = lock.skills.get_mut(&name) {
        e.source.commit = Some(commit);
        e.updated_at = t;
        e.hash = hash;
    }
    write_lock(&lock_path, &lock)?;
    project(ctx, scope, &name)?;
    sync_all(ctx)?;
    find_skill(ctx, id)
}

fn remove(ctx: &Ctx, id: &str) -> Res<Value> {
    let (scope, name, dir) = managed_target(ctx, id)?;
    let lock_path = ctx.lock_path(scope)?;
    let mut lock = read_lock(&lock_path)?;
    let original = lock
        .skills
        .get(&name)
        .and_then(|e| e.source.original_path.clone());
    unlink_ours(ctx, scope, &name, original.as_deref())?;
    if is_symlink(&dir) {
        io(fs::remove_file(&dir), "remove", &dir)?;
    } else {
        io(fs::remove_dir_all(&dir), "remove", &dir)?;
    }
    lock.skills.remove(&name);
    write_lock(&lock_path, &lock)?;
    sync_all(ctx)?;
    Ok(json!({ "removed": true }))
}

fn adopt(ctx: &Ctx, id: &str) -> Res<Value> {
    if !id.starts_with("external:") {
        return Err(format!("not_external: {id} is already managed"));
    }
    let s = find_skill(ctx, id)?;
    if s["source"]["kind"] == "plugin" {
        return Err("not_movable: plugin skills cannot be adopted".into());
    }
    let scope = if s["scope"] == "project" {
        "project"
    } else {
        "global"
    };
    let folder = s["folder"].as_str().unwrap_or_default().to_string();
    check_name(&folder).map_err(|e| format!("{e} (rename the folder before adopting)"))?;
    let canon = PathBuf::from(s["path"].as_str().unwrap_or_default());
    let locations: Vec<PathBuf> = s["locations"]
        .as_array()
        .map(|a| {
            a.iter()
                .filter_map(|v| v.as_str().map(PathBuf::from))
                .collect()
        })
        .unwrap_or_default();
    let base = ctx.scope_dir(scope)?;
    let dest = base.join(&folder);
    if exists_any(&dest) {
        return Err(format!("skill_exists: {folder}"));
    }
    io(fs::create_dir_all(&base), "create", &base)?;
    move_dir(&canon, &dest)?;
    // Leave symlinks behind at the original path and at any other link that pointed at it.
    let desired = if scope == "global" {
        dest.clone()
    } else {
        PathBuf::from("../../.agents/skills").join(&folder)
    };
    let mut left = vec![canon.clone()];
    for l in &locations {
        if l != &canon && !left.contains(l) {
            if is_symlink(l) {
                let _ = fs::remove_file(l);
            }
            left.push(l.clone());
        }
    }
    for l in &left {
        if !exists_any(l) {
            io(symlink(&desired, l), "symlink", l)?;
        }
    }
    let source = Source {
        kind: "adopted".into(),
        original_path: Some(canon.to_string_lossy().into_owned()),
        ..Default::default()
    };
    lock_upsert(ctx, scope, &folder, source, &dest)?;
    project(ctx, scope, &folder)?;
    sync_all(ctx)?;
    find_skill(ctx, &format!("{scope}:{folder}"))
}

fn read(ctx: &Ctx, id: &str) -> Res<Value> {
    let dir = any_dir(ctx, id)?;
    let text = io(fs::read_to_string(dir.join("SKILL.md")), "read", &dir)?;
    let (fm, body) = match split_fm(&text) {
        Some((entries, body)) => {
            let mut m = Map::new();
            for (k, raw) in &entries {
                m.insert(k.clone(), json!(entry_value(raw)));
            }
            (m, body)
        }
        None => (Map::new(), text),
    };
    let files: Vec<String> = walk_files(&dir)
        .iter()
        .map(|p| p.to_string_lossy().into_owned())
        .take(500)
        .collect();
    Ok(json!({ "frontmatter": fm, "body": body.trim_start_matches('\n'), "files": files }))
}

fn save(ctx: &Ctx, id: &str, description: &str, body: &str) -> Res<Value> {
    if description.trim().is_empty() {
        return Err("invalid_description: description is required".into());
    }
    let dir = any_dir(ctx, id)?;
    let path = dir.join("SKILL.md");
    let text = io(fs::read_to_string(&path), "read", &path)?;
    let folder = dir
        .file_name()
        .map(|n| n.to_string_lossy().into_owned())
        .unwrap_or_default();
    let mut entries = split_fm(&text).map(|x| x.0).unwrap_or_default();
    let desc_line = vec![format!("description: {}", yaml_scalar(description))];
    match entries.iter_mut().find(|(k, _)| k == "description") {
        Some(e) => e.1 = desc_line,
        None => entries.push(("description".into(), desc_line)),
    }
    if !entries.iter().any(|(k, _)| k == "name") {
        entries.insert(0, ("name".into(), vec![format!("name: {folder}")]));
    }
    let mut out = String::from("---\n");
    for (_, raw) in &entries {
        for l in raw {
            out.push_str(l);
            out.push('\n');
        }
    }
    out.push_str("---\n\n");
    out.push_str(body.trim_matches('\n'));
    out.push('\n');
    write_atomic(&path, out.as_bytes())?;
    if !id.starts_with("external:") {
        let (scope, name, dir) = managed_target(ctx, id)?;
        let lp = ctx.lock_path(scope)?;
        let mut lock = read_lock(&lp)?;
        let hash = hash_dir(&dir);
        let t = now();
        let e = lock.skills.entry(name).or_insert_with(|| LockEntry {
            source: Source {
                kind: "local".into(),
                ..Default::default()
            },
            installed_at: t.clone(),
            updated_at: t.clone(),
            hash: String::new(),
            disabled: false,
        });
        e.hash = hash;
        e.updated_at = t;
        write_lock(&lp, &lock)?;
    }
    find_skill(ctx, id)
}

/// Makes every user-level shared skill (Freddai store, then `~/.agents/skills`) visible in an
/// isolated Claude account home by absolute symlink `<claude_home>/skills/<name>`. The store wins
/// over `~/.agents` for the same name. Existing real directories and links pointing elsewhere are
/// never touched; they are reported in the returned notes. Only dangling links that point into the
/// store or `~/.agents/skills` are removed. A no-op (one `lstat` per skill) when already in sync and
/// safe to run concurrently. The user's own `<home>/.claude` is skipped.
pub fn sync_skills_dir(root: &Path, home: &Path, skills_dir: &Path) -> Res<Vec<String>> {
    if norm(skills_dir) == norm(&home.join(".claude/skills")) {
        return Ok(vec![]);
    }
    let store = root.join("skills");
    let agents = home.join(".agents/skills");
    // A missing folder is an empty one; an unreadable folder is an error, never "no skills".
    let list_dir = |dir: &Path| -> Res<Vec<(String, PathBuf)>> {
        let rd = match fs::read_dir(dir) {
            Ok(rd) => rd,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(vec![]),
            Err(e) => return Err(format!("io_failed: read {}: {e}", dir.display())),
        };
        let mut v: Vec<(String, PathBuf)> = rd
            .flatten()
            .filter_map(|e| {
                let name = e.file_name().to_string_lossy().into_owned();
                (!name.starts_with('.') && e.path().join("SKILL.md").is_file())
                    .then(|| (name, e.path()))
            })
            .collect();
        v.sort();
        Ok(v)
    };
    let mut wanted: BTreeMap<String, PathBuf> = BTreeMap::new();
    let mut notes = vec![];
    let off: Vec<String> = match read_lock(&store.join("skills-lock.json")) {
        Ok(l) => l
            .skills
            .into_iter()
            .filter(|(_, e)| e.disabled)
            .map(|(n, _)| n)
            .collect(),
        Err(e) => {
            notes.push(format!(
                "skills lock unreadable, switched-off skills not honoured: {e}"
            ));
            vec![]
        }
    };
    for (name, path) in list_dir(&store)? {
        if !off.contains(&name) {
            wanted.insert(name, path);
        }
    }
    for (name, path) in list_dir(&agents)? {
        wanted.entry(name).or_insert(path);
    }
    let dir = skills_dir.to_path_buf();
    let mut dir_ready = dir.is_dir();
    for (name, target) in &wanted {
        let link = dir.join(name);
        match fs::symlink_metadata(&link) {
            Ok(m) if m.file_type().is_symlink() => {
                if fs::read_link(&link).ok().as_deref() == Some(target.as_path())
                    || (link.exists() && norm(&link) == norm(target))
                {
                    continue;
                }
                if !link.exists() {
                    // A dangling link gives the agent nothing, so a skill we manage replaces it,
                    // whoever made it.
                    if let Err(e) = fs::remove_file(&link) {
                        if e.kind() != std::io::ErrorKind::NotFound {
                            return Err(format!("io_failed: remove {}: {e}", link.display()));
                        }
                    }
                } else {
                    notes.push(format!(
                        "skipped {name}: already present at {}",
                        link.display()
                    ));
                    continue;
                }
            }
            Ok(_) => {
                notes.push(format!(
                    "skipped {name}: already present at {}",
                    link.display()
                ));
                continue;
            }
            Err(_) => {}
        }
        if !dir_ready {
            io(fs::create_dir_all(&dir), "create", &dir)?;
            dir_ready = true;
        }
        match symlink(target, &link) {
            Ok(()) => {}
            Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => {}
            Err(e) => return Err(format!("io_failed: symlink {}: {e}", link.display())),
        }
    }
    // Dangling links that we own (pointing into the store or ~/.agents/skills).
    if let Ok(rd) = fs::read_dir(&dir) {
        for e in rd.flatten() {
            let p = e.path();
            if is_symlink(&p) && !p.exists() {
                // Relative targets resolve against the link's own folder (see `resolve_link`).
                let target = resolve_link(&p);
                if target
                    .as_ref()
                    .is_some_and(|r| r.starts_with(&store) || r.starts_with(&agents))
                {
                    if let Err(err) = fs::remove_file(&p) {
                        if err.kind() != std::io::ErrorKind::NotFound {
                            return Err(format!("io_failed: remove {}: {err}", p.display()));
                        }
                    }
                } else {
                    notes.push(format!(
                        "dangling link left in place: {} -> {} (not ours)",
                        p.display(),
                        target.map(|t| t.display().to_string()).unwrap_or_default()
                    ));
                }
            }
        }
    }
    Ok(notes)
}

/// Projects the shared user-level skills into the skills folder the provider's CLI reads.
/// `account_home` is the launcher home (`CLAUDE_CONFIG_DIR`); it is ignored for Antigravity, which
/// reads the fixed `~/.gemini/config/skills`. Codex, Copilot, Gemini and the rest read
/// `~/.agents/skills` themselves, so other providers are a no-op. Skips `<home>/.claude`.
pub fn sync_for_provider(
    root: &Path,
    home: &Path,
    provider: &str,
    account_home: &Path,
) -> Res<Vec<String>> {
    match provider {
        // Ollama is launched through the Claude CLI with its own CLAUDE_CONFIG_DIR (`<root>/accounts/<id>`).
        "claude" | "ollama" | "openrouter" => {
            sync_skills_dir(root, home, &account_home.join("skills"))
        }
        "antigravity" => sync_skills_dir(root, home, &home.join(ANTIGRAVITY_SKILLS)),
        _ => Ok(vec![]),
    }
}

fn sync_all(ctx: &Ctx) -> Res<Vec<String>> {
    let mut notes = vec![];
    for h in &ctx.claude_homes {
        notes.extend(sync_for_provider(&ctx.root, &ctx.home, "claude", h)?);
    }
    notes.extend(sync_for_provider(
        &ctx.root,
        &ctx.home,
        "antigravity",
        &ctx.home,
    )?);
    Ok(notes)
}

/// Claude and Codex homes of Freddai's own accounts, from the host snapshot's `accounts` array,
/// with the same home rule as the launcher (`config_home`, else `<root>/accounts/<id>`).
/// Returns `(claude_homes, codex_homes)`. Ollama is launched through the Claude CLI with
/// `CLAUDE_CONFIG_DIR=<root>/accounts/<id>`; a Claude account that shares the default login
/// (`claude_default_config`) runs without the variable and uses `~/.claude`, so it adds nothing.
pub fn account_homes(root: &Path, accounts: &Value) -> (Vec<String>, Vec<String>) {
    let (mut claude, mut codex) = (vec![], vec![]);
    for a in accounts.as_array().into_iter().flatten() {
        let (Some(id), Some(provider)) = (a["id"].as_str(), a["provider"].as_str()) else {
            continue;
        };
        if id.is_empty() || id.contains(['/', '\\']) || id == ".." {
            continue;
        }
        let own = root.join("accounts").join(id);
        let configured = a["config_home"]
            .as_str()
            .filter(|h| !h.is_empty())
            .map(PathBuf::from);
        let home = match provider {
            "claude"
                if configured.is_some()
                    && a["claude_default_config"].as_bool().unwrap_or(false) =>
            {
                continue
            }
            "claude" | "codex" => configured.unwrap_or(own),
            "ollama" | "openrouter" => own,
            _ => continue,
        };
        let list = if provider == "codex" {
            &mut codex
        } else {
            &mut claude
        };
        let h = home.to_string_lossy().into_owned();
        if !list.contains(&h) {
            list.push(h);
        }
    }
    (claude, codex)
}

/// True when `parent` is one of the folders a scan covers.
fn is_scan_dir(ctx: &Ctx, parent: &Path) -> bool {
    let p = norm(parent);
    ctx.all_scan_dirs().iter().any(|d| norm(d) == p)
}

/// Removes one dangling symlink. Refuses anything that is not a dangling symlink directly inside a
/// scanned skills folder.
fn remove_broken_link(ctx: &Ctx, path: &str) -> Res<Value> {
    let p = PathBuf::from(path);
    let refuse = |why: &str| Err(format!("not_a_broken_link: {path} ({why})"));
    if !p.is_absolute() {
        return refuse("path is not absolute");
    }
    let (Some(parent), Some(name)) = (p.parent(), p.file_name()) else {
        return refuse("no parent folder");
    };
    if !is_scan_dir(ctx, parent) {
        return refuse("not inside a scanned skills folder");
    }
    // Canonical parent + file name: the link itself is never followed.
    let link = norm(parent).join(name);
    if !is_symlink(&link) {
        return refuse("not a symlink");
    }
    if link.exists() {
        return refuse("the link still points to something that exists");
    }
    io(fs::remove_file(&link), "remove", &link)?;
    Ok(json!({ "removed": path }))
}

/// Master switch for a managed skill. Off keeps the store copy and removes every link; on restores them.
fn set_all_enabled(ctx: &Ctx, id: &str, enabled: bool) -> Res<Value> {
    let (scope, name, dir) = managed_target(ctx, id)?;
    let lock_path = ctx.lock_path(scope)?;
    let mut lock = read_lock(&lock_path)?;
    let t = now();
    let hash = hash_dir(&dir);
    let entry = lock
        .skills
        .entry(name.clone())
        .or_insert_with(|| LockEntry {
            source: Source {
                kind: "local".into(),
                ..Default::default()
            },
            installed_at: t.clone(),
            updated_at: t.clone(),
            hash,
            disabled: false,
        });
    entry.disabled = !enabled;
    write_lock(&lock_path, &lock)?;
    if enabled {
        project(ctx, scope, &name)?;
    } else {
        unlink_ours(ctx, scope, &name, None)?;
    }
    sync_all(ctx)?;
    find_skill(ctx, id)
}

fn utc_stamp() -> String {
    chrono::Utc::now().format("%Y%m%dT%H%M%SZ").to_string()
}

/// Deletes an external skill from the chosen locations. Links are removed (never their targets);
/// real folders are moved to `<root>/trash/skills/` so they can be restored.
fn delete_external(ctx: &Ctx, id: &str, paths: &[String]) -> Res<Value> {
    if !id.starts_with("external:") {
        return Err(format!("not_external: {id} is managed; use remove"));
    }
    if paths.is_empty() {
        return Err("invalid_paths: no locations given".into());
    }
    let s = find_skill(ctx, id)?;
    if s["source"]["kind"] == "plugin" {
        return Err("not_deletable: plugin skills are managed through the plugin manager".into());
    }
    let name = s["folder"].as_str().unwrap_or_default().to_string();
    let locations: Vec<&str> = s["locations"]
        .as_array()
        .map(|a| a.iter().filter_map(|v| v.as_str()).collect())
        .unwrap_or_default();
    let store = norm(&ctx.store());
    let mut checked: Vec<PathBuf> = vec![];
    for raw in paths {
        let bad = |why: &str| Err(format!("not_a_location: {raw} ({why})"));
        if !locations.contains(&raw.as_str()) {
            return bad("not a location of this skill");
        }
        let p = PathBuf::from(raw);
        let Some(parent) = p.parent() else {
            return bad("no parent folder");
        };
        if !is_scan_dir(ctx, parent) {
            return bad("not directly inside a scanned skills folder");
        }
        if norm(parent).starts_with(&store) {
            return bad("inside Freddai's library");
        }
        if !exists_any(&p) {
            return bad("does not exist");
        }
        if !checked.contains(&p) {
            checked.push(p);
        }
    }
    // Links first so a link into a folder that is moved is never left dangling by our own ordering.
    checked.sort_by_key(|p| !is_symlink(p));
    let trash = ctx.root.join("trash/skills");
    let (mut removed, mut moved) = (vec![], vec![]);
    for p in &checked {
        if is_symlink(p) {
            io(fs::remove_file(p), "remove", p)?;
            removed.push(p.to_string_lossy().into_owned());
        } else {
            io(fs::create_dir_all(&trash), "create", &trash)?;
            let base = format!("{}-{name}", utc_stamp());
            let mut dest = trash.join(&base);
            let mut n = 1;
            while exists_any(&dest) {
                n += 1;
                dest = trash.join(format!("{base}-{n}"));
            }
            move_dir(p, &dest)?;
            moved.push(json!({ "from": p, "to": dest }));
        }
    }
    // Claude `skillOverrides` / Codex `[[skills.config]]` entries that named this skill are left in
    // place: they are inert once the skill is gone and a same-named skill would still honour them.
    Ok(json!({ "removed": removed, "moved": moved }))
}

fn relink(ctx: &Ctx) -> Res<Value> {
    for scope in ["global", "project"] {
        if scope == "project" && ctx.project.is_none() {
            continue;
        }
        for n in managed_names(ctx, scope) {
            project(ctx, scope, &n)?;
        }
    }
    let notes = sync_all(ctx)?;
    let mut out = list(ctx)?;
    out["syncNotes"] = json!(notes);
    Ok(out)
}

// ------------------------------------------------------------ enable/disable
//
// Claude Code: `skillOverrides.<name> = "off"` in `<claude home>/settings.json`
// (https://code.claude.com/docs/en/skills). Codex: `[[skills.config]]` with
// `path` (absolute path of the SKILL.md) and `enabled = false` in
// `<codex home>/config.toml` of `~/.codex` and every Freddai Codex account (https://learn.chatgpt.com/docs/build-skills).
// OpenCode and Gemini CLI formats could not be confirmed, so they do not toggle.

struct CodexEntry {
    path: Option<String>,
    name: Option<String>,
    enabled: bool,
}

struct Toggles {
    claude_off: Vec<String>,
    /// One entry list per Codex home.
    codex: Vec<Vec<CodexEntry>>,
}

fn codex_entries(doc: &toml_edit::DocumentMut) -> Vec<CodexEntry> {
    let Some(arr) = doc
        .get("skills")
        .and_then(|s| s.get("config"))
        .and_then(|c| c.as_array_of_tables())
    else {
        return vec![];
    };
    arr.iter()
        .map(|t| CodexEntry {
            path: t.get("path").and_then(|v| v.as_str()).map(String::from),
            name: t.get("name").and_then(|v| v.as_str()).map(String::from),
            enabled: t.get("enabled").and_then(|v| v.as_bool()).unwrap_or(true),
        })
        .collect()
}

impl Toggles {
    fn load(ctx: &Ctx, errors: &mut Vec<String>) -> Toggles {
        let mut claude_off = vec![];
        for h in &ctx.claude_homes {
            match crate::agent_config::read_json(&h.join("settings.json")) {
                Ok(v) => {
                    if let Some(o) = v.get("skillOverrides").and_then(|o| o.as_object()) {
                        claude_off.extend(
                            o.iter()
                                .filter(|(_, x)| x.as_str() == Some("off"))
                                .map(|(k, _)| k.clone()),
                        );
                    }
                }
                Err(e) => errors.push(format!("config_read_failed: {e}")),
            }
        }
        let mut codex = vec![];
        for h in &ctx.codex_homes {
            match crate::agent_config::read_toml(&h.join("config.toml")) {
                Ok(d) => codex.push(codex_entries(&d)),
                Err(e) => errors.push(format!("config_read_failed: {e}")),
            }
        }
        Toggles { claude_off, codex }
    }
    fn claude_off(&self, name: &str) -> bool {
        self.claude_off.iter().any(|n| n == name)
    }
    /// Off if off in any Codex home; within one home the last matching entry wins, as in Codex.
    fn codex_off(&self, seen: Option<&Path>, canon: &Path, name: &str) -> bool {
        let candidates: Vec<String> = [
            seen.map(|p| p.join("SKILL.md")),
            Some(canon.join("SKILL.md")),
        ]
        .into_iter()
        .flatten()
        .map(|p| p.to_string_lossy().into_owned())
        .collect();
        self.codex.iter().any(|home| {
            home.iter()
                .rev()
                .find(|e| {
                    e.path.as_ref().is_some_and(|p| candidates.contains(p))
                        || e.name.as_deref() == Some(name)
                })
                .is_some_and(|e| !e.enabled)
        })
    }
}

fn set_enabled(ctx: &Ctx, id: &str, harness: &str, enabled: bool) -> Res<Value> {
    let skill = find_skill(ctx, id)?;
    let name = skill["name"].as_str().unwrap_or_default().to_string();
    if skill["source"]["kind"] == "plugin" {
        return Err(format!(
            "toggle_unsupported: plugin skills are managed through the plugin manager ({name})"
        ));
    }
    let wrap = |e: String| format!("config_write_failed: {e}");
    match harness {
        "claude" => {
            for h in &ctx.claude_homes {
                let path = h.join("settings.json");
                crate::agent_config::edit_json_file(&ctx.backups(), &path, |root| {
                    if enabled {
                        let emptied = match root
                            .get_mut("skillOverrides")
                            .and_then(|o| o.as_object_mut())
                        {
                            Some(o) => {
                                o.remove(&name);
                                o.is_empty()
                            }
                            None => false,
                        };
                        if emptied {
                            root.remove("skillOverrides");
                        }
                    } else {
                        let o = root.entry("skillOverrides").or_insert_with(|| json!({}));
                        o.as_object_mut()
                            .ok_or_else(|| {
                                format!(
                                    "{}: skillOverrides is not an object, not modified",
                                    path.display()
                                )
                            })?
                            .insert(name.clone(), json!("off"));
                    }
                    Ok(())
                })
                .map_err(wrap)?;
            }
        }
        "codex" => {
            let cell = &skill["harnesses"]["codex"];
            let seen = cell["path"].as_str().ok_or_else(|| {
                format!(
                    "toggle_unavailable: {name} is not visible to Codex ({})",
                    cell["status"]
                )
            })?;
            let skill_md = Path::new(seen)
                .join("SKILL.md")
                .to_string_lossy()
                .into_owned();
            for home in ctx.codex_homes.iter().filter(|h| h.is_dir()) {
                let path = home.join("config.toml");
                crate::agent_config::edit_toml_file(&ctx.backups(), &path, |doc| {
                    use toml_edit::{value, ArrayOfTables, Item, Table};
                    let has_array = doc.get("skills").and_then(|s| s.get("config")).is_some();
                    if enabled && !has_array {
                        return Ok(());
                    }
                    let skills = doc.entry("skills").or_insert_with(|| {
                        let mut t = Table::new();
                        t.set_implicit(true);
                        Item::Table(t)
                    });
                    let skills = skills.as_table_mut().ok_or_else(|| {
                        format!("{}: `skills` is not a table, not modified", path.display())
                    })?;
                    let config = skills
                        .entry("config")
                        .or_insert_with(|| Item::ArrayOfTables(ArrayOfTables::new()));
                    let arr = config.as_array_of_tables_mut().ok_or_else(|| {
                        format!(
                            "{}: `skills.config` is not an array of tables, not modified",
                            path.display()
                        )
                    })?;
                    let matches = |t: &Table| {
                        t.get("path").and_then(|v| v.as_str()) == Some(skill_md.as_str())
                    };
                    if enabled {
                        let mut i = 0;
                        while i < arr.len() {
                            if arr.get(i).is_some_and(matches) {
                                arr.remove(i);
                            } else {
                                i += 1;
                            }
                        }
                    } else if let Some(idx) =
                        (0..arr.len()).find(|&i| arr.get(i).is_some_and(matches))
                    {
                        if let Some(t) = arr.get_mut(idx) {
                            t.insert("enabled", value(false));
                        }
                    } else {
                        let mut t = Table::new();
                        t.insert("path", value(skill_md.as_str()));
                        t.insert("enabled", value(false));
                        arr.push(t);
                    }
                    Ok(())
                })
                .map_err(wrap)?;
            }
        }
        other => {
            return Err(format!(
                "toggle_unsupported: {other:?} has no confirmed per-skill config format"
            ))
        }
    }
    find_skill(ctx, id)
}

// -------------------------------------------------------------- entry points

/// Entry point used by the native shell. `root` is Freddai's app-data directory.
pub fn handle(root: &Path, req: Request) -> Res<Value> {
    handle_with_home(
        root,
        crate::platform::home_dir().ok_or("Cannot locate the home directory")?,
        req,
    )
}

pub fn handle_with_home(root: &Path, home: PathBuf, req: Request) -> Res<Value> {
    let project = match req.project.as_deref().filter(|p| !p.is_empty()) {
        Some(p) => {
            let p = PathBuf::from(p);
            if !p.is_dir() {
                return Err(format!("project: {} is not a folder", p.display()));
            }
            Some(p)
        }
        None => None,
    };
    let mut claude_homes = vec![home.join(".claude")];
    for h in &req.claude_homes {
        let p = PathBuf::from(h);
        if !h.is_empty() && !claude_homes.contains(&p) {
            claude_homes.push(p);
        }
    }
    // Homes come only from the arguments: never from the environment, so tests and callers inside a
    // Codex thread cannot redirect writes into a real config.
    let mut codex_homes = vec![home.join(".codex")];
    for h in &req.codex_homes {
        let p = PathBuf::from(h);
        if !h.is_empty() && !codex_homes.contains(&p) {
            codex_homes.push(p);
        }
    }
    let ctx = Ctx {
        root: root.to_path_buf(),
        home,
        claude_homes,
        project,
        codex_homes,
    };
    match req.action {
        Action::List => list(&ctx),
        Action::Create {
            name,
            description,
            body,
            scope,
        } => create(&ctx, &name, &description, &body, &scope),
        Action::Install {
            source,
            scope,
            skill,
            replace,
        } => install(&ctx, &source, &scope, skill.as_deref(), replace),
        Action::Update { id } => update(&ctx, &id),
        Action::Remove { id } => remove(&ctx, &id),
        Action::Adopt { id } => adopt(&ctx, &id),
        Action::Read { id } => read(&ctx, &id),
        Action::Save {
            id,
            description,
            body,
        } => save(&ctx, &id, &description, &body),
        Action::Relink => relink(&ctx),
        Action::SetEnabled {
            id,
            harness,
            enabled,
        } => set_enabled(&ctx, &id, &harness, enabled),
        Action::RemoveBrokenLink { path } => remove_broken_link(&ctx, &path),
        Action::SetAllEnabled { id, enabled } => set_all_enabled(&ctx, &id, enabled),
        Action::DeleteExternal { id, paths } => delete_external(&ctx, &id, &paths),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    struct Env {
        base: PathBuf,
        root: PathBuf,
        home: PathBuf,
        project: PathBuf,
    }
    impl Env {
        fn new() -> Env {
            let base = crate::platform::canonicalize(std::env::temp_dir())
                .unwrap()
                .join(format!("freddai-skills-{}", uuid::Uuid::new_v4().simple()));
            let (root, home, project) = (base.join("root"), base.join("home"), base.join("proj"));
            for d in [&root, &home, &project] {
                fs::create_dir_all(d).unwrap();
            }
            Env {
                base,
                root,
                home,
                project,
            }
        }
        fn run(&self, v: Value) -> Res<Value> {
            let mut v = v;
            v["project"] = json!(self.project);
            let req: Request = serde_json::from_value(v).map_err(|e| e.to_string())?;
            handle_with_home(&self.root, self.home.clone(), req)
        }
        fn run_global(&self, v: Value) -> Res<Value> {
            let req: Request = serde_json::from_value(v).map_err(|e| e.to_string())?;
            handle_with_home(&self.root, self.home.clone(), req)
        }
    }
    impl Drop for Env {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.base);
        }
    }

    fn skill_md(name: &str, desc: &str) -> String {
        format!(
            "---\nname: {name}\ndescription: {desc}\nallowed-tools: Read\n---\n\nBody of {name}\n"
        )
    }

    fn find<'a>(list: &'a Value, id: &str) -> &'a Value {
        list["skills"]
            .as_array()
            .unwrap()
            .iter()
            .find(|s| s["id"] == id)
            .unwrap_or_else(|| panic!("no skill {id}: {list}"))
    }

    #[test]
    fn create_writes_lock_and_absolute_symlinks_into_store() {
        let e = Env::new();
        let s = e.run_global(json!({"action":"create","name":"demo","description":"Use when testing","body":"Hello","scope":"global"})).unwrap();
        assert_eq!(s["id"], "global:demo");
        assert_eq!(s["managed"], true);
        let store = e.root.join("skills/demo");
        assert!(store.join("SKILL.md").is_file());
        let lock: Value = serde_json::from_str(
            &fs::read_to_string(e.root.join("skills/skills-lock.json")).unwrap(),
        )
        .unwrap();
        assert_eq!(lock["version"], 1);
        assert_eq!(lock["skills"]["demo"]["source"]["kind"], "local");
        assert!(lock["skills"]["demo"]["hash"].as_str().unwrap().len() == 64);
        for link in [
            e.home.join(".claude/skills/demo"),
            e.home.join(".agents/skills/demo"),
        ] {
            let t = fs::read_link(&link).unwrap();
            assert!(t.is_absolute(), "{link:?} not absolute");
            assert_eq!(
                crate::platform::canonicalize(&link).unwrap(),
                crate::platform::canonicalize(&store).unwrap()
            );
        }
        assert_eq!(s["harnesses"]["claude"]["status"], "linked");
        assert_eq!(s["harnesses"]["codex"]["status"], "linked");
        assert_eq!(s["harnesses"]["grok"]["status"], "unsupported");
        assert_eq!(s["harnesses"]["gemini"]["status"], "linked");
    }

    #[test]
    fn invalid_name_and_duplicate_rejected() {
        let e = Env::new();
        let err = e
            .run_global(
                json!({"action":"create","name":"Bad Name","description":"d","scope":"global"}),
            )
            .unwrap_err();
        assert!(err.starts_with("invalid_name"), "{err}");
        e.run_global(json!({"action":"create","name":"ok","description":"d","scope":"global"}))
            .unwrap();
        let err = e
            .run_global(json!({"action":"create","name":"ok","description":"d","scope":"global"}))
            .unwrap_err();
        assert_eq!(err, "skill_exists: ok");
    }

    #[test]
    fn real_dir_is_a_conflict_and_left_untouched() {
        let e = Env::new();
        let real = e.home.join(".claude/skills/clash");
        fs::create_dir_all(&real).unwrap();
        fs::write(real.join("SKILL.md"), skill_md("clash", "someone else's")).unwrap();
        let s = e
            .run_global(
                json!({"action":"create","name":"clash","description":"mine","scope":"global"}),
            )
            .unwrap();
        assert_eq!(s["harnesses"]["claude"]["status"], "conflict");
        assert!(!is_symlink(&real));
        assert!(fs::read_to_string(real.join("SKILL.md"))
            .unwrap()
            .contains("someone else's"));
        // Other harness projection still happened.
        assert!(is_symlink(&e.home.join(".agents/skills/clash")));
    }

    #[test]
    fn adopt_moves_and_leaves_symlink() {
        let e = Env::new();
        let real = e.home.join(".agents/skills/foo");
        fs::create_dir_all(&real).unwrap();
        fs::write(real.join("SKILL.md"), skill_md("foo", "Foreign skill")).unwrap();
        fs::write(real.join("extra.txt"), "x").unwrap();
        let l = e.run_global(json!({"action":"list"})).unwrap();
        let ext = l["skills"]
            .as_array()
            .unwrap()
            .iter()
            .find(|s| s["name"] == "foo")
            .unwrap();
        assert_eq!(ext["managed"], false);
        assert_eq!(ext["source"]["kind"], "external");
        assert!(ext["id"].as_str().unwrap().starts_with("external:"));
        assert_eq!(ext["harnesses"]["codex"]["status"], "native");
        assert_eq!(ext["harnesses"]["claude"]["status"], "hidden");
        let id = ext["id"].as_str().unwrap().to_string();
        let s = e.run_global(json!({"action":"adopt","id":id})).unwrap();
        assert_eq!(s["id"], "global:foo");
        assert_eq!(s["source"]["kind"], "adopted");
        assert!(e.root.join("skills/foo/extra.txt").is_file());
        assert!(is_symlink(&real));
        assert_eq!(
            crate::platform::canonicalize(&real).unwrap(),
            crate::platform::canonicalize(e.root.join("skills/foo")).unwrap()
        );
        assert!(is_symlink(&e.home.join(".claude/skills/foo")));
        assert_eq!(s["harnesses"]["claude"]["status"], "linked");
        assert_eq!(s["harnesses"]["codex"]["status"], "linked");
    }

    #[test]
    fn remove_only_deletes_our_symlinks() {
        let e = Env::new();
        e.run_global(json!({"action":"create","name":"gone","description":"d","scope":"global"}))
            .unwrap();
        // A symlink pointing elsewhere under another harness dir must survive.
        let elsewhere = e.base.join("elsewhere");
        fs::create_dir_all(&elsewhere).unwrap();
        fs::create_dir_all(e.home.join(".codex/skills")).unwrap();
        symlink(&elsewhere, &e.home.join(".codex/skills/gone")).unwrap();
        // A real dir with the same name in gemini must survive.
        let gem = e.home.join(".gemini/skills/gone");
        fs::create_dir_all(&gem).unwrap();
        let r = e
            .run_global(json!({"action":"remove","id":"global:gone"}))
            .unwrap();
        assert_eq!(r["removed"], true);
        assert!(!exists_any(&e.home.join(".claude/skills/gone")));
        assert!(!exists_any(&e.home.join(".agents/skills/gone")));
        assert!(!exists_any(&e.root.join("skills/gone")));
        assert!(is_symlink(&e.home.join(".codex/skills/gone")));
        assert!(gem.is_dir());
        let lock: Value = serde_json::from_str(
            &fs::read_to_string(e.root.join("skills/skills-lock.json")).unwrap(),
        )
        .unwrap();
        assert!(lock["skills"].get("gone").is_none());
    }

    #[test]
    fn frontmatterless_skill_gets_errors_entry() {
        let e = Env::new();
        let d = e.home.join(".gemini/skills/plain");
        fs::create_dir_all(&d).unwrap();
        fs::write(d.join("SKILL.md"), "just text, no frontmatter\n").unwrap();
        let l = e.run_global(json!({"action":"list"})).unwrap();
        let s = find(&l, &external_id(&crate::platform::canonicalize(&d).unwrap()));
        assert!(!s["errors"].as_array().unwrap().is_empty());
        assert!(!l["errors"].as_array().unwrap().is_empty());
        assert_eq!(s["harnesses"]["gemini"]["status"], "native");
    }

    #[test]
    fn project_scope_uses_relative_symlink() {
        let e = Env::new();
        let s = e
            .run(json!({"action":"create","name":"proj-skill","description":"d","scope":"project"}))
            .unwrap();
        assert_eq!(s["id"], "project:proj-skill");
        let link = e.project.join(".claude/skills/proj-skill");
        assert_eq!(
            fs::read_link(&link).unwrap(),
            PathBuf::from("../../.agents/skills/proj-skill")
        );
        assert!(e.project.join(".agents/skills/skills-lock.json").is_file());
        assert_eq!(s["harnesses"]["claude"]["status"], "linked");
        assert_eq!(s["harnesses"]["codex"]["status"], "native");
    }

    #[test]
    fn catalog_path_installs_once_in_the_requested_project() {
        let e = Env::new();
        let repo = e.base.join("repo");
        let sub = "skills/.curated/gh-fix-ci";
        let dir = repo.join(sub);
        fs::create_dir_all(&dir).unwrap();
        fs::write(dir.join("SKILL.md"), skill_md("gh-fix-ci", "fixture")).unwrap();
        let request = json!({"action":"install","source":repo,"scope":"project","skill":sub,"replace":false});
        let result = e.run(request.clone()).unwrap();
        assert_eq!(result["id"], "project:gh-fix-ci");
        assert_eq!(result["source"]["subdir"], sub);
        assert!(!e.root.join("skills/gh-fix-ci").exists());
        assert_eq!(e.run(request).unwrap_err(), "skill_exists: gh-fix-ci");
    }

    #[test]
    fn install_from_local_repo_finds_skills() {
        let e = Env::new();
        let repo = e.base.join("repo");
        for n in ["alpha", "beta"] {
            fs::create_dir_all(repo.join("skills").join(n)).unwrap();
            fs::write(
                repo.join("skills").join(n).join("SKILL.md"),
                skill_md(n, "d"),
            )
            .unwrap();
        }
        let r = e
            .run_global(json!({"action":"install","source":repo,"scope":"global"}))
            .unwrap();
        assert_eq!(r["candidates"].as_array().unwrap().len(), 2);
        let s = e
            .run_global(json!({"action":"install","source":repo,"scope":"global","skill":"beta"}))
            .unwrap();
        assert_eq!(s["id"], "global:beta");
        assert!(is_symlink(&e.home.join(".claude/skills/beta")));
        let err = e
            .run_global(json!({"action":"install","source":repo,"scope":"global","skill":"beta"}))
            .unwrap_err();
        assert_eq!(err, "skill_exists: beta");
        e.run_global(json!({"action":"install","source":repo,"scope":"global","skill":"beta","replace":true})).unwrap();
    }

    #[test]
    fn save_keeps_unknown_keys_and_read_returns_them() {
        let e = Env::new();
        let d = e.root.join("skills/keep");
        fs::create_dir_all(&d).unwrap();
        fs::write(d.join("SKILL.md"), skill_md("keep", "old")).unwrap();
        e.run_global(json!({"action":"relink"})).unwrap();
        let s = e.run_global(json!({"action":"save","id":"global:keep","description":"new: desc","body":"New body"})).unwrap();
        assert_eq!(s["description"], "new: desc");
        let r = e
            .run_global(json!({"action":"read","id":"global:keep"}))
            .unwrap();
        assert_eq!(r["frontmatter"]["allowed-tools"], "Read");
        assert_eq!(r["body"].as_str().unwrap().trim(), "New body");
        assert_eq!(r["files"][0], "SKILL.md");
        assert!(is_symlink(&e.home.join(".claude/skills/keep")));
    }

    #[test]
    fn budget_counts_visible_skills() {
        let e = Env::new();
        e.run_global(
            json!({"action":"create","name":"abc","description":"12345","scope":"global"}),
        )
        .unwrap();
        let l = e.run_global(json!({"action":"list"})).unwrap();
        assert_eq!(l["budget"]["perHarness"]["claude"], 8);
        assert_eq!(l["budget"]["perHarness"]["codex"], 8);
        assert_eq!(l["budget"]["caps"]["claude"], 8000);
    }

    #[test]
    fn toggle_claude_preserves_unknown_keys_and_enable_removes_entry() {
        let e = Env::new();
        e.run_global(json!({"action":"create","name":"tog","description":"d","scope":"global"}))
            .unwrap();
        let sp = e.home.join(".claude/settings.json");
        fs::write(
            &sp,
            "{\n  \"model\": \"opus\",\n  \"skillOverrides\": {\"other\": \"name-only\"}\n}\n",
        )
        .unwrap();
        let s = e
            .run_global(
                json!({"action":"setEnabled","id":"global:tog","harness":"claude","enabled":false}),
            )
            .unwrap();
        assert_eq!(s["harnesses"]["claude"]["enabled"], false);
        let v: Value = serde_json::from_str(&fs::read_to_string(&sp).unwrap()).unwrap();
        assert_eq!(v["model"], "opus");
        assert_eq!(v["skillOverrides"]["tog"], "off");
        assert_eq!(v["skillOverrides"]["other"], "name-only");
        assert_eq!(
            find(
                &e.run_global(json!({"action":"list"})).unwrap(),
                "global:tog"
            )["harnesses"]["claude"]["enabled"],
            false
        );
        let s = e
            .run_global(
                json!({"action":"setEnabled","id":"global:tog","harness":"claude","enabled":true}),
            )
            .unwrap();
        assert_eq!(s["harnesses"]["claude"]["enabled"], true);
        let v: Value = serde_json::from_str(&fs::read_to_string(&sp).unwrap()).unwrap();
        assert!(v["skillOverrides"].get("tog").is_none());
        assert_eq!(v["skillOverrides"]["other"], "name-only");
        assert!(
            e.root
                .join("agent-config-backups")
                .read_dir()
                .unwrap()
                .count()
                >= 2
        );
    }

    #[test]
    fn toggle_codex_writes_absolute_path_and_keeps_comments() {
        let e = Env::new();
        e.run_global(json!({"action":"create","name":"cx","description":"d","scope":"global"}))
            .unwrap();
        let cp = e.home.join(".codex/config.toml");
        fs::create_dir_all(cp.parent().unwrap()).unwrap();
        fs::write(&cp, "# my codex\nmodel = \"gpt\" # keep\n").unwrap();
        let s = e
            .run_global(
                json!({"action":"setEnabled","id":"global:cx","harness":"codex","enabled":false}),
            )
            .unwrap();
        assert_eq!(s["harnesses"]["codex"]["enabled"], false);
        let t = fs::read_to_string(&cp).unwrap();
        assert!(
            t.contains("# my codex") && t.contains("model = \"gpt\" # keep"),
            "{t}"
        );
        assert!(
            t.contains("[[skills.config]]") && t.contains("enabled = false"),
            "{t}"
        );
        assert!(
            t.contains(&format!(
                "path = \"{}\"",
                e.home.join(".agents/skills/cx/SKILL.md").display()
            )),
            "{t}"
        );
        let s = e
            .run_global(
                json!({"action":"setEnabled","id":"global:cx","harness":"codex","enabled":true}),
            )
            .unwrap();
        assert_eq!(s["harnesses"]["codex"]["enabled"], true);
        let t = fs::read_to_string(&cp).unwrap();
        assert!(
            !t.contains("skills.config") && !t.contains("enabled"),
            "{t}"
        );
        assert!(t.contains("# my codex"));
    }

    fn mk_skill(dir: &Path, name: &str) {
        fs::create_dir_all(dir).unwrap();
        fs::write(dir.join("SKILL.md"), skill_md(name, "d")).unwrap();
    }

    #[test]
    fn codex_toggle_writes_only_under_test_home_and_given_homes() {
        // Deliberately no env var is set: homes come only from the arguments.
        let e = Env::new();
        e.run_global(json!({"action":"create","name":"tw","description":"d","scope":"global"}))
            .unwrap();
        let (acct, other, missing) = (
            e.base.join("acct-codex"),
            e.base.join("not-passed"),
            e.base.join("missing-codex"),
        );
        fs::create_dir_all(&acct).unwrap();
        fs::create_dir_all(&other).unwrap();
        fs::create_dir_all(e.home.join(".codex")).unwrap();
        let args = |enabled: bool| json!({"action":"setEnabled","id":"global:tw","harness":"codex","enabled":enabled,"codexHomes":[acct, missing]});
        let s = e.run_global(args(false)).unwrap();
        assert_eq!(s["harnesses"]["codex"]["enabled"], false);
        for cfg in [e.home.join(".codex/config.toml"), acct.join("config.toml")] {
            assert!(
                fs::read_to_string(&cfg)
                    .unwrap()
                    .contains("enabled = false"),
                "{cfg:?}"
            );
        }
        assert!(!other.join("config.toml").exists());
        assert!(
            !missing.exists(),
            "a missing codex home must not be created"
        );
        // Off in any home counts as off: re-enable only in the account home by editing the default one away.
        fs::remove_file(e.home.join(".codex/config.toml")).unwrap();
        let l = e
            .run_global(json!({"action":"list","codexHomes":[acct]}))
            .unwrap();
        assert_eq!(
            find(&l, "global:tw")["harnesses"]["codex"]["enabled"],
            false
        );
        let s = e.run_global(args(true)).unwrap();
        assert_eq!(s["harnesses"]["codex"]["enabled"], true);
        assert!(!fs::read_to_string(acct.join("config.toml"))
            .unwrap()
            .contains("skills.config"));
        // Nothing outside the temp base was involved: every file written lives below it.
        assert!(fs::read_dir(&e.base)
            .unwrap()
            .flatten()
            .all(|d| d.path().starts_with(&e.base)));
    }

    #[test]
    fn account_homes_follow_the_launcher_rule() {
        let root = Path::new("/r");
        let accounts = json!([
            {"id":"c1","provider":"claude"},
            {"id":"c2","provider":"claude","config_home":"/custom/c2"},
            {"id":"c3","provider":"claude","config_home":"/home/u/.claude","claude_default_config":true},
            {"id":"x1","provider":"codex"},
            {"id":"x2","provider":"codex","config_home":"/custom/x2"},
            {"id":"o1","provider":"ollama","config_home":"/ignored"},
            {"id":"g1","provider":"gemini"},
        ]);
        let (claude, codex) = account_homes(root, &accounts);
        assert_eq!(
            claude,
            vec!["/r/accounts/c1", "/custom/c2", "/r/accounts/o1"]
        );
        assert_eq!(codex, vec!["/r/accounts/x1", "/custom/x2"]);
    }

    #[test]
    fn sync_links_store_and_agents_skills_and_is_idempotent() {
        let e = Env::new();
        let acct = e.base.join("acct");
        mk_skill(&e.root.join("skills/from-store"), "from-store");
        mk_skill(&e.home.join(".agents/skills/from-agents"), "from-agents");
        mk_skill(&e.home.join(".agents/skills/dup"), "dup");
        mk_skill(&e.root.join("skills/dup"), "dup");
        mk_skill(&e.base.join("elsewhere/linked"), "linked");
        symlink(
            &e.base.join("elsewhere/linked"),
            &e.home.join(".agents/skills/linked"),
        )
        .unwrap();
        mk_skill(&e.home.join(".agents/skills/.hidden"), "hidden");
        fs::create_dir_all(e.home.join(".agents/skills/not-a-skill")).unwrap();
        assert!(sync_skills_dir(&e.root, &e.home, &acct.join("skills"))
            .unwrap()
            .is_empty());
        let t = |n: &str| fs::read_link(acct.join("skills").join(n)).unwrap();
        assert_eq!(t("from-store"), e.root.join("skills/from-store"));
        assert_eq!(t("from-agents"), e.home.join(".agents/skills/from-agents"));
        assert_eq!(
            t("linked"),
            e.home.join(".agents/skills/linked"),
            "link to the entry itself, not its target"
        );
        assert_eq!(t("dup"), e.root.join("skills/dup"), "store wins");
        assert!(
            !exists_any(&acct.join("skills/.hidden"))
                && !exists_any(&acct.join("skills/not-a-skill"))
        );
        assert!(sync_skills_dir(&e.root, &e.home, &acct.join("skills"))
            .unwrap()
            .is_empty());
        assert_eq!(fs::read_dir(acct.join("skills")).unwrap().count(), 4);
    }

    #[test]
    fn sync_never_overwrites_real_dirs_or_foreign_links_and_cleans_owned_dangling() {
        let e = Env::new();
        let acct = e.base.join("acct");
        mk_skill(&e.root.join("skills/real"), "real");
        mk_skill(&e.root.join("skills/foreign"), "foreign");
        mk_skill(&e.root.join("skills/fresh"), "fresh");
        mk_skill(&acct.join("skills/real"), "real");
        mk_skill(&e.base.join("other"), "other");
        symlink(&e.base.join("other"), &acct.join("skills/foreign")).unwrap();
        symlink(&e.root.join("skills/gone"), &acct.join("skills/gone-store")).unwrap();
        symlink(
            &e.home.join(".agents/skills/gone"),
            &acct.join("skills/gone-agents"),
        )
        .unwrap();
        symlink(&e.base.join("nowhere"), &acct.join("skills/gone-foreign")).unwrap();
        let notes = sync_skills_dir(&e.root, &e.home, &acct.join("skills")).unwrap();
        assert_eq!(notes.len(), 3, "{notes:?}");
        assert!(notes
            .iter()
            .any(|n| n.starts_with("dangling link left in place") && n.contains("gone-foreign")));
        assert!(notes
            .iter()
            .any(|n| n.starts_with("skipped real: already present")));
        assert!(notes
            .iter()
            .any(|n| n.starts_with("skipped foreign: already present")));
        assert!(!is_symlink(&acct.join("skills/real")));
        assert_eq!(
            fs::read_link(acct.join("skills/foreign")).unwrap(),
            e.base.join("other")
        );
        assert_eq!(
            fs::read_link(acct.join("skills/fresh")).unwrap(),
            e.root.join("skills/fresh")
        );
        assert!(
            !exists_any(&acct.join("skills/gone-store"))
                && !exists_any(&acct.join("skills/gone-agents"))
        );
        assert!(
            is_symlink(&acct.join("skills/gone-foreign")),
            "foreign dangling link must stay"
        );
    }

    #[test]
    fn sync_skips_the_users_own_claude_folder() {
        let e = Env::new();
        mk_skill(&e.root.join("skills/s"), "s");
        let own = e.home.join(".claude");
        fs::create_dir_all(&own).unwrap();
        assert!(sync_for_provider(&e.root, &e.home, "claude", &own)
            .unwrap()
            .is_empty());
        assert!(!own.join("skills").exists());
        let via_link = e.base.join("alias");
        symlink(&own, &via_link).unwrap();
        sync_for_provider(&e.root, &e.home, "claude", &via_link).unwrap();
        assert!(!own.join("skills").exists());
    }

    #[test]
    fn account_links_show_as_visible_and_are_removed_with_the_store_skill() {
        let e = Env::new();
        let acct = e.base.join("acct");
        mk_skill(&e.home.join(".agents/skills/ext"), "ext");
        let run = |v: Value| {
            let mut v = v;
            v["claudeHomes"] = json!([acct]);
            e.run_global(v)
        };
        let s = run(json!({"action":"create","name":"mine","description":"d","scope":"global"}))
            .unwrap();
        assert_eq!(s["harnesses"]["claude"]["status"], "linked");
        assert_eq!(
            fs::read_link(acct.join("skills/mine")).unwrap(),
            e.root.join("skills/mine")
        );
        let l = run(json!({"action":"relink"})).unwrap();
        assert!(l["syncNotes"].as_array().unwrap().is_empty(), "{l}");
        let ext = l["skills"]
            .as_array()
            .unwrap()
            .iter()
            .find(|s| s["name"] == "ext")
            .unwrap();
        assert_eq!(ext["harnesses"]["claude"]["status"], "native", "{ext}");
        assert!(is_symlink(&acct.join("skills/ext")));
        run(json!({"action":"remove","id":"global:mine"})).unwrap();
        assert!(!exists_any(&acct.join("skills/mine")));
        assert!(
            is_symlink(&acct.join("skills/ext")),
            "unrelated links survive"
        );
    }

    #[test]
    fn antigravity_dir_gets_links_keeps_relative_ones_and_reports_foreign_dangling() {
        let e = Env::new();
        mk_skill(&e.root.join("skills/shared"), "shared");
        mk_skill(&e.home.join(".agents/skills/agents-one"), "agents-one");
        let ag = e.home.join(ANTIGRAVITY_SKILLS);
        fs::create_dir_all(&ag).unwrap();
        // Relative link to a real skill (resolved against the link's folder) stays untouched.
        mk_skill(&e.home.join(".gemini/config/real-local"), "real-local");
        symlink(Path::new("../real-local"), &ag.join("rel")).unwrap();
        // Relative dangling link into ~/.agents/skills is ours; one into nowhere is only reported.
        symlink(
            Path::new("../../../.agents/skills/vanished"),
            &ag.join("dangling-ours"),
        )
        .unwrap();
        symlink(Path::new("../nowhere"), &ag.join("dangling-foreign")).unwrap();
        let notes = sync_for_provider(&e.root, &e.home, "antigravity", &e.home).unwrap();
        assert_eq!(
            fs::read_link(ag.join("shared")).unwrap(),
            e.root.join("skills/shared")
        );
        assert_eq!(
            fs::read_link(ag.join("agents-one")).unwrap(),
            e.home.join(".agents/skills/agents-one")
        );
        assert_eq!(
            fs::read_link(ag.join("rel")).unwrap(),
            PathBuf::from("../real-local")
        );
        assert!(!exists_any(&ag.join("dangling-ours")));
        assert!(is_symlink(&ag.join("dangling-foreign")));
        assert_eq!(notes.len(), 1, "{notes:?}");
        assert!(notes[0].contains("dangling-foreign"), "{notes:?}");
        assert_eq!(
            sync_for_provider(&e.root, &e.home, "antigravity", &e.home)
                .unwrap()
                .len(),
            1
        );
        // Providers that read ~/.agents/skills themselves, and unknown ones, are untouched.
        for p in ["codex", "copilot", "gemini", "grok"] {
            assert!(sync_for_provider(&e.root, &e.home, p, &e.base.join("x"))
                .unwrap()
                .is_empty());
        }
        assert!(!e.base.join("x").exists());
        // The Skills page shows it visible to Antigravity (project dir is <project>/.agents/skills).
        let l = e.run_global(json!({"action":"list"})).unwrap();
        assert_eq!(
            find(&l, "global:shared")["harnesses"]["antigravity"]["status"],
            "linked"
        );
    }

    #[test]
    fn toggle_unconfirmed_harness_is_rejected_loudly() {
        let e = Env::new();
        e.run_global(json!({"action":"create","name":"zz","description":"d","scope":"global"}))
            .unwrap();
        let err = e
            .run_global(
                json!({"action":"setEnabled","id":"global:zz","harness":"gemini","enabled":false}),
            )
            .unwrap_err();
        assert!(err.starts_with("toggle_unsupported"), "{err}");
    }

    #[test]
    fn remove_broken_link_only_removes_dangling_links_in_scanned_dirs() {
        let e = Env::new();
        let claude = e.home.join(".claude/skills");
        fs::create_dir_all(&claude).unwrap();
        mk_skill(&e.base.join("live-target"), "live");
        symlink(&e.base.join("gone"), &claude.join("dead")).unwrap();
        symlink(&e.base.join("live-target"), &claude.join("live")).unwrap();
        mk_skill(&claude.join("realdir"), "realdir");
        fs::create_dir_all(e.base.join("elsewhere")).unwrap();
        symlink(&e.base.join("gone"), &e.base.join("elsewhere/dead")).unwrap();
        let l = e.run_global(json!({"action":"list"})).unwrap();
        let bl = l["brokenLinks"].as_array().unwrap();
        assert_eq!(bl.len(), 1, "{l}");
        assert_eq!(bl[0]["kind"], "broken_link");
        assert_eq!(bl[0]["name"], "dead");
        assert_eq!(
            bl[0]["target"],
            e.base.join("gone").to_string_lossy().as_ref()
        );
        let rm = |p: &Path| e.run_global(json!({"action":"removeBrokenLink","path":p}));
        for bad in [
            claude.join("live"),
            claude.join("realdir"),
            e.base.join("elsewhere/dead"),
            claude.join("missing"),
        ] {
            let err = rm(&bad).unwrap_err();
            assert!(err.starts_with("not_a_broken_link"), "{err}");
            assert!(err.contains(&bad.to_string_lossy().to_string()), "{err}");
        }
        assert!(is_symlink(&claude.join("live")) && claude.join("realdir").is_dir());
        assert!(is_symlink(&e.base.join("elsewhere/dead")));
        rm(&claude.join("dead")).unwrap();
        assert!(!exists_any(&claude.join("dead")));
        assert!(e.base.join("live-target/SKILL.md").is_file());
    }

    #[test]
    fn sync_replaces_a_dangling_link_that_blocks_a_managed_name() {
        let e = Env::new();
        let acct = e.base.join("acct");
        mk_skill(&e.root.join("skills/podcast"), "podcast");
        fs::create_dir_all(acct.join("skills")).unwrap();
        symlink(&e.base.join("renamed-away"), &acct.join("skills/podcast")).unwrap();
        let notes = sync_skills_dir(&e.root, &e.home, &acct.join("skills")).unwrap();
        assert!(notes.is_empty(), "{notes:?}");
        assert_eq!(
            fs::read_link(acct.join("skills/podcast")).unwrap(),
            e.root.join("skills/podcast")
        );
        // project() does the same for a dangling foreign link in a Claude home.
        mk_skill(&e.root.join("skills/other"), "other");
        let claude = e.home.join(".claude/skills");
        fs::create_dir_all(&claude).unwrap();
        symlink(&e.base.join("nowhere"), &claude.join("other")).unwrap();
        e.run_global(json!({"action":"relink"})).unwrap();
        assert_eq!(
            fs::read_link(claude.join("other")).unwrap(),
            e.root.join("skills/other")
        );
    }

    #[test]
    fn set_all_enabled_off_unlinks_and_survives_sync_and_relink() {
        let e = Env::new();
        let acct = e.base.join("acct");
        let run = |v: Value| {
            let mut v = v;
            v["claudeHomes"] = json!([acct]);
            e.run_global(v)
        };
        run(json!({"action":"create","name":"sw","description":"d","scope":"global"})).unwrap();
        let links = [
            e.home.join(".claude/skills/sw"),
            e.home.join(".agents/skills/sw"),
            acct.join("skills/sw"),
        ];
        assert!(links.iter().all(|l| is_symlink(l)));
        let s = run(json!({"action":"setAllEnabled","id":"global:sw","enabled":false})).unwrap();
        assert_eq!(s["enabled"], false);
        assert!(links.iter().all(|l| !exists_any(l)), "links must be gone");
        assert!(e.root.join("skills/sw/SKILL.md").is_file());
        let lock = fs::read_to_string(e.root.join("skills/skills-lock.json")).unwrap();
        assert!(lock.contains("\"disabled\": true"), "{lock}");
        let l = run(json!({"action":"relink"})).unwrap();
        assert!(
            links.iter().all(|l| !exists_any(l)),
            "relink must not bring them back"
        );
        assert_eq!(find(&l, "global:sw")["enabled"], false);
        sync_skills_dir(&e.root, &e.home, &acct.join("skills")).unwrap();
        assert!(!exists_any(&acct.join("skills/sw")));
        let s = run(json!({"action":"setAllEnabled","id":"global:sw","enabled":true})).unwrap();
        assert_eq!(s["enabled"], true);
        assert!(links.iter().all(|l| is_symlink(l)), "links restored");
        let lock = fs::read_to_string(e.root.join("skills/skills-lock.json")).unwrap();
        assert!(!lock.contains("disabled"), "{lock}");
    }

    #[test]
    fn delete_external_removes_links_trashes_folders_and_rejects_foreign_paths() {
        let e = Env::new();
        let real = e.home.join(".codex/skills/ext");
        mk_skill(&real, "ext");
        let claude = e.home.join(".claude/skills");
        fs::create_dir_all(&claude).unwrap();
        symlink(&real, &claude.join("ext")).unwrap();
        mk_skill(&e.root.join("skills/mine"), "mine");
        let l = e.run_global(json!({"action":"list"})).unwrap();
        let ext = l["skills"]
            .as_array()
            .unwrap()
            .iter()
            .find(|s| s["folder"] == "ext")
            .unwrap();
        assert_eq!(ext["foundOn"]["agents"], json!(["claude", "codex"]));
        let id = ext["id"].as_str().unwrap().to_string();
        let del = |paths: Vec<PathBuf>| {
            e.run_global(json!({"action":"deleteExternal","id":id,"paths":paths}))
        };
        for bad in [
            e.base.join("stranger"),
            e.root.join("skills/mine"),
            e.home.join(".codex/skills"),
        ] {
            let err = del(vec![bad.clone()]).unwrap_err();
            assert!(err.starts_with("not_a_location"), "{err}");
        }
        assert!(real.is_dir() && is_symlink(&claude.join("ext")));
        let r = del(vec![claude.join("ext"), real.clone()]).unwrap();
        assert_eq!(r["removed"].as_array().unwrap().len(), 1);
        assert!(!exists_any(&claude.join("ext")) && !exists_any(&real));
        let moved = r["moved"][0]["to"].as_str().unwrap();
        assert!(
            moved.contains("trash/skills/") && moved.ends_with("-ext"),
            "{moved}"
        );
        assert!(Path::new(moved).join("SKILL.md").is_file());
        // A link alone: the target must survive.
        mk_skill(&e.base.join("target"), "tgt");
        symlink(&e.base.join("target"), &claude.join("tgt")).unwrap();
        let l = e.run_global(json!({"action":"list"})).unwrap();
        let id2 = l["skills"]
            .as_array()
            .unwrap()
            .iter()
            .find(|s| s["folder"] == "tgt")
            .unwrap()["id"]
            .as_str()
            .unwrap()
            .to_string();
        e.run_global(json!({"action":"deleteExternal","id":id2,"paths":[claude.join("tgt")]}))
            .unwrap();
        assert!(!exists_any(&claude.join("tgt")));
        assert!(e.base.join("target/SKILL.md").is_file());
    }
}
