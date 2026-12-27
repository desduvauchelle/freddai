//! Moving a project's folder: planning the move and migrating the Claude state keyed on the old path.
//!
//! Everything here takes explicit directories, so it never reads the real `~/.claude` unless the caller
//! passes it. Failures after the folder itself has moved are returned as warnings (never silently
//! dropped) so the caller can finish the remaining steps and show them to the user.
use std::{
    fs,
    path::{Path, PathBuf},
};

/// How a changed project path is applied.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Mode {
    /// The new folder already exists (the user moved or renamed it themselves): only the record changes.
    Repoint,
    /// The new folder does not exist: Freddai renames the old folder to it.
    Move,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Plan {
    pub mode: Mode,
    /// Canonical absolute path to store.
    pub new_path: String,
}

/// The directory name Claude Code uses under `<config home>/projects/` for a working directory:
/// every character that is not ASCII alphanumeric becomes `-`.
pub fn claude_project_key(path: &str) -> String {
    path.chars()
        .map(|c| if c.is_ascii_alphanumeric() { c } else { '-' })
        .collect()
}

fn strip_trailing_separators(s: &str) -> &str {
    let t = s.trim_end_matches(['/', '\\']);
    if t.is_empty() && !s.is_empty() {
        &s[..1]
    } else {
        t
    }
}

/// `path` re-rooted from `old` to `new` when it equals or lies under `old` (by path component, so a
/// sibling such as `old-other` never matches). `None` otherwise.
pub fn rebase(path: &str, old: &str, new: &str) -> Option<String> {
    let rest = Path::new(path).strip_prefix(old).ok()?;
    if rest.as_os_str().is_empty() {
        return Some(new.to_string());
    }
    Some(Path::new(new).join(rest).to_string_lossy().into_owned())
}

/// True when `a` and `b` name the same folder: equal once trimmed and stripped of trailing separators, or
/// both exist and canonicalize to the same path. This is the normalisation `plan` uses for "unchanged".
pub fn same_folder(a: &str, b: &str) -> bool {
    let (a, b) = (
        strip_trailing_separators(a.trim()),
        strip_trailing_separators(b.trim()),
    );
    if a == b {
        return true;
    }
    match (crate::platform::canonicalize(a), crate::platform::canonicalize(b)) {
        (Ok(x), Ok(y)) => x == y,
        _ => false,
    }
}

/// Decide what a save with a different folder means. `Ok(None)` = the path is unchanged (a trailing
/// slash or a different spelling of the same folder). Performs read-only filesystem checks only.
pub fn plan(old: &str, incoming: &str) -> Result<Option<Plan>, String> {
    let incoming = strip_trailing_separators(incoming.trim());
    if !Path::new(incoming).is_absolute() {
        return Err("Enter the full path of the folder.".into());
    }
    if incoming == strip_trailing_separators(old) {
        return Ok(None);
    }
    let old_dir = Path::new(old).is_dir();
    let new = Path::new(incoming);
    let plan = if new.exists() {
        let canonical = crate::platform::canonicalize(new).map_err(|e| e.to_string())?;
        if !canonical.is_dir() {
            return Err("Select a project folder".into());
        }
        let canonical = canonical.to_string_lossy().into_owned();
        if canonical == old || crate::platform::canonicalize(old).is_ok_and(|o| o.to_string_lossy() == canonical)
        {
            // Same folder on disk. On a case-insensitive disk a change of letter case in the final component
            // is still a real rename (the stored spelling changes).
            let typed = new.file_name().and_then(|n| n.to_str());
            let stored = Path::new(strip_trailing_separators(old))
                .file_name()
                .and_then(|n| n.to_str());
            if let (Some(typed), Some(stored), Some(parent)) = (
                typed,
                stored,
                new.parent().filter(|p| !p.as_os_str().is_empty()),
            ) {
                if typed != stored && typed.to_lowercase() == stored.to_lowercase() {
                    let parent = crate::platform::canonicalize(parent).map_err(|e| e.to_string())?;
                    return Ok(Some(Plan {
                        mode: Mode::Move,
                        new_path: parent.join(typed).to_string_lossy().into_owned(),
                    }));
                }
            }
            return Ok(None);
        }
        Plan {
            mode: Mode::Repoint,
            new_path: canonical,
        }
    } else {
        let parent = new.parent().filter(|p| !p.as_os_str().is_empty());
        let name = new.file_name();
        let (Some(parent), Some(name)) = (parent, name) else {
            return Err("Enter the full path of the folder.".into());
        };
        if !parent.is_dir() {
            return Err(if parent.exists() {
                format!("{} is not a folder.", parent.display())
            } else {
                format!("The parent folder {} does not exist.", parent.display())
            });
        }
        if !old_dir {
            return Err("That folder does not exist, and the current project folder is missing too, so there is nothing to move.".into());
        }
        let parent = crate::platform::canonicalize(parent).map_err(|e| e.to_string())?;
        Plan {
            mode: Mode::Move,
            new_path: parent.join(name).to_string_lossy().into_owned(),
        }
    };
    let old_canonical = crate::platform::canonicalize(old)
        .map(|p| p.to_string_lossy().into_owned())
        .unwrap_or_else(|_| old.to_string());
    for o in [old, old_canonical.as_str()] {
        if Path::new(&plan.new_path).starts_with(o) || Path::new(o).starts_with(&plan.new_path) {
            return Err(
                "The new folder can't be inside the project's current folder, or contain it."
                    .into(),
            );
        }
    }
    Ok(Some(plan))
}

/// Rename the project folder. Nothing has been changed when this fails.
pub fn move_folder(old: &str, new: &str) -> Result<(), String> {
    fs::rename(old, new)
        .map_err(|e| format!("Couldn't move the folder ({e}). Nothing was changed."))
}

/// Move `<home>/projects/<key(old)>` to `<home>/projects/<key(new)>` for every home. When the destination
/// already exists, children that do not collide are moved over and colliding ones stay where they are.
/// Returns one warning sentence per failure or leftover collision.
pub fn migrate_session_dirs(homes: &[PathBuf], old: &str, new: &str) -> Vec<String> {
    let (old_key, new_key) = (claude_project_key(old), claude_project_key(new));
    let mut warnings = Vec::new();
    if old_key == new_key {
        return warnings;
    }
    for home in homes {
        let src = home.join("projects").join(&old_key);
        let dst = home.join("projects").join(&new_key);
        if !src.is_dir() {
            continue;
        }
        // On a case-insensitive disk a case-only rename makes both keys the same directory: rename it in place.
        let same_dir = dst.exists()
            && crate::platform::canonicalize(&src)
                .ok()
                .zip(crate::platform::canonicalize(&dst).ok())
                .is_some_and(|(a, b)| a == b);
        if same_dir || !dst.exists() {
            if let Err(e) = fs::rename(&src, &dst) {
                warnings.push(format!("Couldn't move the saved Claude conversations in {} ({e}). Past Claude sessions for this project may not resume.", src.display()));
            }
            continue;
        }
        let entries = match fs::read_dir(&src) {
            Ok(r) => r,
            Err(e) => {
                warnings.push(format!(
                    "Couldn't read the saved Claude conversations in {} ({e}).",
                    src.display()
                ));
                continue;
            }
        };
        let mut collided = 0usize;
        for entry in entries.flatten() {
            let target = dst.join(entry.file_name());
            if target.exists() {
                collided += 1;
            } else if let Err(e) = fs::rename(entry.path(), &target) {
                warnings.push(format!("Couldn't move {} ({e}).", entry.path().display()));
            }
        }
        if collided > 0 {
            warnings.push(format!("{collided} saved Claude conversation file(s) in {} could not be merged because the new location already has files with the same name; they were left in place.", src.display()));
        }
        let _ = fs::remove_dir(&src); // only succeeds when empty
    }
    warnings
}

/// Rename the top-level `projects.<old>` key to `<new>` in each `.claude.json` that has it (and no `<new>`).
/// Files that are missing, are not valid JSON, or lack the key are left byte-identical.
pub fn migrate_claude_json(files: &[PathBuf], old: &str, new: &str) -> Vec<String> {
    let mut warnings = Vec::new();
    for file in files {
        let Ok(text) = fs::read_to_string(file) else {
            continue;
        };
        let Ok(mut value) = serde_json::from_str::<serde_json::Value>(&text) else {
            continue;
        };
        let Some(projects) = value.get_mut("projects").and_then(|p| p.as_object_mut()) else {
            continue;
        };
        if !projects.contains_key(old) || projects.contains_key(new) {
            continue;
        }
        // Rebuild in order so the renamed project keeps its position.
        let rebuilt: serde_json::Map<String, serde_json::Value> = std::mem::take(projects)
            .into_iter()
            .map(|(k, v)| (if k == old { new.to_string() } else { k }, v))
            .collect();
        *projects = rebuilt;
        if let Err(e) = write_atomic(file, &value, text.ends_with('\n')) {
            warnings.push(format!("Couldn't update {} ({e}). Claude may not recognise this project's settings at its new location.", file.display()));
        }
    }
    warnings
}

fn write_atomic(file: &Path, value: &serde_json::Value, newline: bool) -> Result<(), String> {
    let mut out = serde_json::to_string_pretty(value).map_err(|e| e.to_string())?;
    if newline {
        out.push('\n');
    }
    let dir = file.parent().ok_or("no parent folder")?;
    let tmp = dir.join(format!(
        ".{}.freddai-move-{}",
        file.file_name()
            .and_then(|n| n.to_str())
            .unwrap_or("claude.json"),
        uuid::Uuid::new_v4()
    ));
    let result = (|| -> std::io::Result<()> {
        use std::io::Write;
        let meta = fs::metadata(file).ok();
        let mut opts = fs::OpenOptions::new();
        opts.write(true).create_new(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::{OpenOptionsExt, PermissionsExt};
            opts.mode(
                meta.as_ref()
                    .map(|m| m.permissions().mode() & 0o7777)
                    .unwrap_or(0o600),
            );
        }
        let mut f = opts.open(&tmp)?;
        f.write_all(out.as_bytes())?;
        f.sync_all()?;
        drop(f);
        if let Some(meta) = meta {
            // Exact permissions regardless of the process umask.
            fs::set_permissions(&tmp, meta.permissions())?;
        }
        fs::rename(&tmp, file)
    })();
    if result.is_err() {
        let _ = fs::remove_file(&tmp);
    }
    result.map_err(|e| e.to_string())
}

/// Best effort `git worktree repair` in `repo`, passing the linked worktree folders so their `.git`
/// files point back at the moved repository. A no-op when `repo` has no `.git`.
pub fn repair_worktrees(repo: &str, linked: &[String]) -> Result<(), String> {
    if !Path::new(repo).join(".git").exists() {
        return Ok(());
    }
    let out = crate::platform::quiet_command("git")
        .current_dir(repo)
        .args(["worktree", "repair"])
        .args(linked)
        .output()
        .map_err(|e| e.to_string())?;
    if out.status.success() {
        Ok(())
    } else {
        Err(String::from_utf8_lossy(&out.stderr).trim().to_string())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn tmp() -> PathBuf {
        let d = crate::platform::canonicalize(std::env::temp_dir())
            .unwrap()
            .join(format!("project-move-{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(&d).unwrap();
        d
    }

    #[test]
    fn key_encoding_replaces_non_alphanumerics() {
        assert_eq!(
            claude_project_key("/Users/a b/my_proj.x"),
            "-Users-a-b-my-proj-x"
        );
    }

    #[test]
    fn rebase_is_component_wise() {
        assert_eq!(rebase("/a/b", "/a/b", "/c").as_deref(), Some("/c"));
        assert_eq!(
            rebase("/a/b/sub/x", "/a/b", "/c").as_deref(),
            Some("/c/sub/x")
        );
        assert_eq!(rebase("/a/b-other", "/a/b", "/c"), None);
        assert_eq!(rebase("/a/b-other/x", "/a/b", "/c"), None);
    }

    #[test]
    fn plan_modes_and_noops() {
        let t = tmp();
        let (a, b) = (t.join("a"), t.join("b"));
        fs::create_dir_all(&a).unwrap();
        let a_s = a.to_str().unwrap();
        assert_eq!(plan(a_s, a_s).unwrap(), None);
        assert_eq!(plan(a_s, &format!("{a_s}/")).unwrap(), None);
        assert_eq!(plan(a_s, &format!("  {a_s}/  ")).unwrap(), None);
        assert!(plan(a_s, "relative/path")
            .unwrap_err()
            .contains("full path"));
        let moved = plan(a_s, b.to_str().unwrap()).unwrap().unwrap();
        assert_eq!(
            moved,
            Plan {
                mode: Mode::Move,
                new_path: b.to_str().unwrap().into()
            }
        );
        fs::create_dir_all(&b).unwrap();
        assert_eq!(
            plan(a_s, b.to_str().unwrap()).unwrap().unwrap().mode,
            Mode::Repoint
        );
        let missing_parent = t.join("nope").join("c");
        assert!(plan(a_s, missing_parent.to_str().unwrap())
            .unwrap_err()
            .contains("does not exist"));
        let inside = a.join("inner");
        assert!(plan(a_s, inside.to_str().unwrap())
            .unwrap_err()
            .contains("inside"));
        assert!(plan(b.to_str().unwrap(), t.to_str().unwrap())
            .unwrap_err()
            .contains("inside"));
        let _ = fs::remove_dir_all(t);
    }

    #[test]
    fn plan_reports_missing_old_folder() {
        let t = tmp();
        let gone = t.join("gone");
        let target = t.join("target");
        let err = plan(gone.to_str().unwrap(), target.to_str().unwrap()).unwrap_err();
        assert!(err.contains("nothing to move"), "{err}");
        let _ = fs::remove_dir_all(t);
    }

    #[test]
    fn session_dirs_move_and_merge() {
        let t = tmp();
        let home = t.join("home");
        let (old, new) = ("/work/old", "/work/new");
        let src = home.join("projects").join(claude_project_key(old));
        fs::create_dir_all(&src).unwrap();
        fs::write(src.join("x.jsonl"), "x").unwrap();
        assert!(migrate_session_dirs(&[home.clone()], old, new).is_empty());
        let dst = home.join("projects").join(claude_project_key(new));
        assert_eq!(fs::read_to_string(dst.join("x.jsonl")).unwrap(), "x");
        assert!(!src.exists());

        // Merge: both sides keep their files, collisions stay put and are reported.
        fs::create_dir_all(&src).unwrap();
        fs::write(src.join("y.jsonl"), "y").unwrap();
        fs::write(src.join("x.jsonl"), "old-x").unwrap();
        let warnings = migrate_session_dirs(&[home.clone()], old, new);
        assert_eq!(warnings.len(), 1, "{warnings:?}");
        assert_eq!(fs::read_to_string(dst.join("x.jsonl")).unwrap(), "x");
        assert_eq!(fs::read_to_string(dst.join("y.jsonl")).unwrap(), "y");
        assert_eq!(fs::read_to_string(src.join("x.jsonl")).unwrap(), "old-x");
        let _ = fs::remove_dir_all(t);
    }

    #[test]
    fn claude_json_key_is_renamed_and_invalid_json_untouched() {
        let t = tmp();
        let good = t.join("good.json");
        let bad = t.join("bad.json");
        let other = t.join("other.json");
        let taken = t.join("taken.json");
        fs::write(&good, r#"{"a":1,"projects":{"/old":{"k":1},"/z":{}}}"#).unwrap();
        fs::write(&bad, "{not json /old").unwrap();
        let other_text = "{ \"projects\" : { \"/else\": {} } }";
        fs::write(&other, other_text).unwrap();
        let taken_text = r#"{"projects":{"/old":{},"/new":{"keep":true}}}"#;
        fs::write(&taken, taken_text).unwrap();
        let w = migrate_claude_json(
            &[
                good.clone(),
                bad.clone(),
                other.clone(),
                taken.clone(),
                t.join("missing.json"),
            ],
            "/old",
            "/new",
        );
        assert!(w.is_empty(), "{w:?}");
        let v: serde_json::Value =
            serde_json::from_str(&fs::read_to_string(&good).unwrap()).unwrap();
        assert_eq!(v["projects"]["/new"]["k"], 1);
        assert!(v["projects"].get("/old").is_none());
        assert_eq!(v["a"], 1);
        assert_eq!(fs::read_to_string(&bad).unwrap(), "{not json /old");
        assert_eq!(fs::read_to_string(&other).unwrap(), other_text);
        assert_eq!(fs::read_to_string(&taken).unwrap(), taken_text);
        let _ = fs::remove_dir_all(t);
    }
}
