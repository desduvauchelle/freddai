//! Reads one bucket-private Scout skill from disk for the host: `<root>/scout-v6/scout-skills/<bucketId>/<skillName>/SKILL.md`
//! plus any sibling files and folders. Mirrors the validation of the desktop shell's `scout_skills.rs`
//! (path segments, symlinks never followed, 2 MB text cap), which core cannot call.
use std::{
    fs,
    path::{Path, PathBuf},
};

type R<T> = Result<T, String>;
const MAX_TEXT: u64 = 2 * 1024 * 1024;
const MAX_FILES: usize = 500;

#[derive(Debug, Clone)]
pub struct SkillFiles {
    /// Absolute skill folder.
    pub dir: PathBuf,
    /// The text of SKILL.md.
    pub instructions: String,
    /// Absolute paths of every other regular file under the skill folder (sorted, symlinks skipped).
    pub files: Vec<String>,
}

/// One path segment (bucket id, skill name): no separators, no dots-only, no control chars.
pub(crate) fn check_segment(what: &str, s: &str) -> R<()> {
    if s.is_empty() {
        return Err(format!("{what} must not be empty"));
    }
    if s == "." || s == ".." {
        return Err(format!("{what} {s:?} is not allowed"));
    }
    if s.contains('/') || s.contains('\\') {
        return Err(format!("{what} {s:?} must not contain a path separator"));
    }
    if s.chars().any(|c| c.is_control()) {
        return Err(format!("{what} {s:?} contains a control character"));
    }
    if s.len() > 200 {
        return Err(format!("{what} is longer than 200 bytes"));
    }
    Ok(())
}

fn walk(dir: &Path, top: bool, out: &mut Vec<String>) -> R<()> {
    let mut entries: Vec<_> = fs::read_dir(dir)
        .map_err(|e| format!("{}: {e}", dir.display()))?
        .collect::<Result<Vec<_>, _>>()
        .map_err(|e| format!("{}: {e}", dir.display()))?;
    entries.sort_by_key(|e| e.file_name());
    for e in entries {
        let meta =
            fs::symlink_metadata(e.path()).map_err(|er| format!("{}: {er}", e.path().display()))?;
        if meta.file_type().is_symlink() {
            continue;
        }
        if meta.is_dir() {
            walk(&e.path(), false, out)?;
        } else if meta.is_file() {
            if top && e.file_name() == "SKILL.md" {
                continue;
            }
            if out.len() >= MAX_FILES {
                return Err(format!("{} has more than {MAX_FILES} files", dir.display()));
            }
            out.push(e.path().to_string_lossy().into_owned());
        }
    }
    Ok(())
}

pub fn read_skill(root: &Path, bucket_id: &str, skill: &str) -> R<SkillFiles> {
    check_segment("bucketId", bucket_id)?;
    check_segment("skill", skill)?;
    let bucket_dir = root.join("scout-v6/scout-skills").join(bucket_id);
    let dir = bucket_dir.join(skill);
    let md = dir.join("SKILL.md");
    let missing = || {
        format!(
            "Skill \"{skill}\" has no SKILL.md (expected at {})",
            md.display()
        )
    };
    let dir_meta = fs::symlink_metadata(&dir).map_err(|_| missing())?;
    if dir_meta.file_type().is_symlink() || !dir_meta.is_dir() {
        return Err(missing());
    }
    // The skill folder must really live under the bucket folder.
    let (base_c, dir_c) = (
        crate::platform::canonicalize(&bucket_dir).map_err(|e| format!("{}: {e}", bucket_dir.display()))?,
        crate::platform::canonicalize(&dir).map_err(|e| format!("{}: {e}", dir.display()))?,
    );
    if !dir_c.starts_with(&base_c) {
        return Err(format!(
            "Skill \"{skill}\" resolves outside the bucket's skill folder"
        ));
    }
    let meta = fs::symlink_metadata(&md).map_err(|_| missing())?;
    if meta.file_type().is_symlink() || !meta.is_file() {
        return Err(missing());
    }
    if meta.len() > MAX_TEXT {
        return Err(format!(
            "{} is {} bytes; skill instructions are limited to {MAX_TEXT}",
            md.display(),
            meta.len()
        ));
    }
    let bytes = fs::read(&md).map_err(|e| format!("{}: {e}", md.display()))?;
    let instructions = String::from_utf8(bytes)
        .map_err(|_| format!("{} is not valid UTF-8 text", md.display()))?;
    let mut files = vec![];
    walk(&dir, true, &mut files)?;
    Ok(SkillFiles {
        dir,
        instructions,
        files,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn tmp() -> PathBuf {
        static N: std::sync::atomic::AtomicUsize = std::sync::atomic::AtomicUsize::new(0);
        let p = std::env::temp_dir().join(format!(
            "scout-skill-files-{}-{}",
            std::process::id(),
            N.fetch_add(1, std::sync::atomic::Ordering::SeqCst)
        ));
        let _ = fs::remove_dir_all(&p);
        fs::create_dir_all(&p).unwrap();
        p
    }

    #[test]
    fn reads_instructions_and_lists_other_files_with_absolute_paths() {
        let root = tmp();
        let d = root.join("scout-v6/scout-skills/b1/tone");
        fs::create_dir_all(d.join("ref")).unwrap();
        fs::write(d.join("SKILL.md"), "Be brief.").unwrap();
        fs::write(d.join("voice.txt"), "x").unwrap();
        fs::write(d.join("ref/a.md"), "y").unwrap();
        let s = read_skill(&root, "b1", "tone").unwrap();
        assert_eq!(s.instructions, "Be brief.");
        assert_eq!(
            s.files,
            vec![
                d.join("ref/a.md").to_string_lossy().into_owned(),
                d.join("voice.txt").to_string_lossy().into_owned()
            ]
        );
        assert!(s.files.iter().all(|f| Path::new(f).is_absolute()));
    }

    #[test]
    fn missing_skill_md_names_the_path() {
        let root = tmp();
        fs::create_dir_all(root.join("scout-v6/scout-skills/b1/tone")).unwrap();
        let e = read_skill(&root, "b1", "tone").unwrap_err();
        assert!(
            e.contains("no SKILL.md") && e.contains("scout-v6/scout-skills/b1/tone/SKILL.md"),
            "{e}"
        );
        let e = read_skill(&root, "b1", "nothing").unwrap_err();
        assert!(e.contains("nothing/SKILL.md"), "{e}");
    }

    #[test]
    fn rejects_bad_segments() {
        let root = tmp();
        for bad in ["", "..", "a/b", "a\\b", "a\nb"] {
            assert!(read_skill(&root, "b1", bad).is_err(), "{bad:?}");
            assert!(read_skill(&root, bad, "tone").is_err(), "{bad:?}");
        }
    }

    #[cfg(unix)]
    #[test]
    fn symlinks_are_skipped_and_never_followed() {
        let root = tmp();
        let outside = tmp();
        fs::write(outside.join("secret.txt"), "s").unwrap();
        fs::write(outside.join("SKILL.md"), "evil").unwrap();
        let d = root.join("scout-v6/scout-skills/b1/tone");
        fs::create_dir_all(&d).unwrap();
        fs::write(d.join("SKILL.md"), "ok").unwrap();
        std::os::unix::fs::symlink(outside.join("secret.txt"), d.join("link.txt")).unwrap();
        std::os::unix::fs::symlink(&outside, d.join("linkdir")).unwrap();
        let s = read_skill(&root, "b1", "tone").unwrap();
        assert!(s.files.is_empty(), "{:?}", s.files);
        // A symlinked SKILL.md or skill folder is refused.
        fs::remove_file(d.join("SKILL.md")).unwrap();
        std::os::unix::fs::symlink(outside.join("SKILL.md"), d.join("SKILL.md")).unwrap();
        assert!(read_skill(&root, "b1", "tone")
            .unwrap_err()
            .contains("no SKILL.md"));
        std::os::unix::fs::symlink(&outside, root.join("scout-v6/scout-skills/b1/escape")).unwrap();
        assert!(read_skill(&root, "b1", "escape").is_err());
    }

    #[test]
    fn caps_instructions_at_two_megabytes() {
        let root = tmp();
        let d = root.join("scout-v6/scout-skills/b1/big");
        fs::create_dir_all(&d).unwrap();
        fs::write(d.join("SKILL.md"), vec![b'a'; (MAX_TEXT + 1) as usize]).unwrap();
        assert!(read_skill(&root, "b1", "big")
            .unwrap_err()
            .contains("limited to"));
    }
}
