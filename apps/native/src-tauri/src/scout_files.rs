//! Scout data files, read and written by the desktop commands. All Scout state lives under `<root>/scout-v6/`
//! (`freddai_core::scout_auto::DATA_DIR`); flat `<root>/scout-*.json` files are stale and are never touched.
use freddai_core::scout_auto::DATA_DIR;
use serde_json::{json, Value};
use std::path::{Path, PathBuf};

/// Files the generic `scout_file_read` / `scout_file_write` commands may touch (read and write).
pub(crate) const SCOUT_FILE_NAMES: [&str; 5] = [
    "scout-inbox.json",
    "scout-buckets.json",
    "scout-checks.json",
    "scout-sources.json",
    "scout-source-prefs.json",
];
/// Readable but never writable from the UI (the host writes it).
const READ_ONLY_FILE_NAMES: [&str; 1] = ["scout-mail-preview.json"];

pub(crate) fn data_dir(root: &Path) -> PathBuf {
    root.join(DATA_DIR)
}

fn checked_file_name(name: &str) -> Result<&str, String> {
    if SCOUT_FILE_NAMES.contains(&name) {
        Ok(name)
    } else {
        Err(format!(
            "{name:?} is not a writable Scout data file (allowed: {})",
            SCOUT_FILE_NAMES.join(", ")
        ))
    }
}
fn checked_read_name(name: &str) -> Result<&str, String> {
    if SCOUT_FILE_NAMES.contains(&name) || READ_ONLY_FILE_NAMES.contains(&name) {
        Ok(name)
    } else {
        Err(format!(
            "{name:?} is not a readable Scout data file (allowed: {})",
            SCOUT_FILE_NAMES
                .iter()
                .chain(READ_ONLY_FILE_NAMES.iter())
                .copied()
                .collect::<Vec<_>>()
                .join(", ")
        ))
    }
}

/// `<root>/scout-v6/<name>` as `{path, exists, content}`; a missing file is `exists:false`, not an error.
fn read_data_file(root: &Path, name: &str) -> Result<Value, String> {
    let path = data_dir(root).join(name);
    let (exists, content) = match std::fs::read_to_string(&path) {
        Ok(c) => (true, Some(c)),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => (false, None),
        Err(e) => return Err(format!("{}: {e}", path.display())),
    };
    Ok(json!({"path": path.to_string_lossy(), "exists": exists, "content": content}))
}

pub(crate) fn inbox_read(root: &Path) -> Result<Value, String> {
    file_read(root, "scout-inbox.json")
}
pub(crate) fn sources_read(root: &Path) -> Result<Value, String> {
    file_read(root, "scout-sources.json")
}
pub(crate) fn sources_write(root: &Path, content: &str) -> Result<Value, String> {
    file_write(root, "scout-sources.json", content)
}

/// Atomically replaces `<root>/scout-v6/<name>` (temp file + rename). Content must be valid JSON.
fn write_json_file(root: &Path, name: &str, content: &str) -> Result<Value, String> {
    serde_json::from_str::<Value>(content)
        .map_err(|e| format!("{name} content is not valid JSON: {e}"))?;
    let dir = data_dir(root);
    let path = dir.join(name);
    // Same writer as the core's Scout state (temp file with mode 0600, fsync, rename).
    freddai_core::scout_auto::write_private_atomic(&path, content.as_bytes())?;
    Ok(json!({"path": path.to_string_lossy(), "bytes": content.len()}))
}

/// `{path, exists, content}` for an allow-listed Scout file.
pub(crate) fn file_read(root: &Path, name: &str) -> Result<Value, String> {
    read_data_file(root, checked_read_name(name)?)
}
/// Atomically replaces an allow-listed Scout file. Content must be valid JSON.
pub(crate) fn file_write(root: &Path, name: &str, content: &str) -> Result<Value, String> {
    let name = checked_file_name(name)?;
    // The inbox is also rewritten by `scout_sync_now`: core takes its lock and keeps items the UI's copy has not seen.
    // Core appends `scout-v6/` itself, so it gets the root.
    if name == "scout-inbox.json" {
        return freddai_core::scout_auto::write_inbox_from_ui(root, content);
    }
    // A bucket belongs to exactly one inbox: refuse (loudly, with the field path) a buckets file that says otherwise, whichever
    // surface (desktop, phone, satellite) wrote it.
    if name == "scout-buckets.json" {
        freddai_core::scout_auto::one_inbox::validate_buckets_write(root, content)?;
    }
    write_json_file(root, name, content)
}

#[cfg(test)]
mod tests {
    use super::*;
    fn tmp_root(tag: &str) -> PathBuf {
        let p = std::env::temp_dir().join(format!(
            "freddai-scout-files-{tag}-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        std::fs::create_dir_all(&p).unwrap();
        p
    }

    #[cfg(unix)]
    #[test]
    fn written_files_are_private_and_leave_no_temp_files() {
        use std::os::unix::fs::PermissionsExt;
        let root = tmp_root("private");
        sources_write(&root, "{\"projects\":[]}").unwrap();
        let path = data_dir(&root).join("scout-sources.json");
        assert_eq!(
            std::fs::metadata(&path).unwrap().permissions().mode() & 0o777,
            0o600
        );
        assert_eq!(std::fs::read_dir(data_dir(&root)).unwrap().count(), 1);
    }

    #[test]
    fn a_buckets_file_with_a_multi_inbox_bucket_is_rejected_with_the_field_path_and_not_written() {
        let root = tmp_root("one-inbox");
        let b = |ids: Value| json!({"id": "b", "name": "B", "enabled": true, "sourceIds": ids});
        let bad = json!({"version": 2, "buckets": [b(json!(["a"])), b(json!(["a"])), b(json!(["a"])), b(json!(["a", "b", "c"]))]});
        let e = file_write(&root, "scout-buckets.json", &bad.to_string()).unwrap_err();
        assert_eq!(
            e,
            "buckets[3].sourceIds: a bucket belongs to exactly one inbox (got 3)"
        );
        assert!(!data_dir(&root).join("scout-buckets.json").exists());
        let ok = json!({"version": 2, "buckets": [b(json!(["a"]))]});
        file_write(&root, "scout-buckets.json", &ok.to_string()).unwrap();
    }

    #[test]
    fn missing_files_read_as_not_existing() {
        let root = tmp_root("missing");
        let v = inbox_read(&root).unwrap();
        assert_eq!(v["exists"], false);
        assert!(v["content"].is_null());
        assert!(v["path"]
            .as_str()
            .unwrap()
            .replace('\\', "/")
            .contains(&format!("/{DATA_DIR}/scout-inbox.json")));
        assert_eq!(
            file_read(&root, "scout-mail-preview.json").unwrap()["exists"],
            false
        );
        std::fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn allow_list_rejects_other_names_and_read_only_write() {
        let root = tmp_root("allow");
        for bad in [
            "scout-rules.json",
            "state.json",
            "",
            "settings.json",
            "scout-skills",
        ] {
            assert!(file_read(&root, bad).is_err(), "{bad}");
            assert!(file_write(&root, bad, "{}").is_err(), "{bad}");
        }
        let err = file_write(&root, "scout-mail-preview.json", "{}").unwrap_err();
        assert!(err.contains("not a writable Scout data file"), "{err}");
        assert!(!data_dir(&root).join("scout-mail-preview.json").exists());
        assert!(file_write(&root, "scout-checks.json", "nope").is_err());
        std::fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn traversal_is_rejected() {
        let root = tmp_root("trav");
        std::fs::write(root.join("secret.json"), "{}").unwrap();
        for bad in [
            "../secret.json",
            "../scout-inbox.json",
            "scout-v6/../secret.json",
            "./scout-checks.json",
            "scout-checks.json/",
            "/etc/passwd",
            "..\\secret.json",
        ] {
            assert!(file_read(&root, bad).is_err(), "{bad}");
            assert!(file_write(&root, bad, "{}").is_err(), "{bad}");
        }
        assert_eq!(
            std::fs::read_to_string(root.join("secret.json")).unwrap(),
            "{}"
        );
        std::fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn round_trip_lands_in_scout_v6() {
        let root = tmp_root("rt");
        assert_eq!(
            sources_write(&root, "{\"version\":1}").unwrap()["bytes"],
            13
        );
        assert!(data_dir(&root).join("scout-sources.json").is_file());
        assert!(!root.join("scout-sources.json").exists());
        assert_eq!(
            sources_read(&root).unwrap()["content"],
            json!("{\"version\":1}")
        );
        file_write(&root, "scout-checks.json", "{\"version\":1,\"checks\":[]}").unwrap();
        assert!(data_dir(&root).join("scout-checks.json").is_file());
        assert_eq!(
            file_read(&root, "scout-checks.json").unwrap()["content"],
            json!("{\"version\":1,\"checks\":[]}")
        );
        assert!(!root.join("scout-checks.json").exists());
        // The read-only preview file is readable once the host has written it.
        std::fs::write(data_dir(&root).join("scout-mail-preview.json"), "{\"p\":1}").unwrap();
        assert_eq!(
            file_read(&root, "scout-mail-preview.json").unwrap()["content"],
            json!("{\"p\":1}")
        );
        std::fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn stale_root_level_files_are_neither_read_nor_modified() {
        let root = tmp_root("stale");
        std::fs::write(root.join("scout-inbox.json"), "{\"stale\":true}").unwrap();
        std::fs::write(root.join("scout-sources.json"), "{\"stale\":true}").unwrap();
        std::fs::create_dir_all(root.join("scout-skills/b1/s")).unwrap();
        std::fs::write(root.join("scout-skills/b1/s/SKILL.md"), "stale").unwrap();
        // Not read.
        assert_eq!(inbox_read(&root).unwrap()["exists"], false);
        assert_eq!(sources_read(&root).unwrap()["exists"], false);
        assert_eq!(
            crate::scout_skills::list(&root, "b1", "s").unwrap()["exists"],
            false
        );
        assert!(crate::scout_skills::read_text(&root, "b1", "s/SKILL.md").is_err());
        // Not modified.
        sources_write(&root, "{\"fresh\":true}").unwrap();
        crate::scout_skills::write_text(&root, "b1", "s/SKILL.md", "fresh").unwrap();
        assert_eq!(
            std::fs::read_to_string(root.join("scout-inbox.json")).unwrap(),
            "{\"stale\":true}"
        );
        assert_eq!(
            std::fs::read_to_string(root.join("scout-sources.json")).unwrap(),
            "{\"stale\":true}"
        );
        assert_eq!(
            std::fs::read_to_string(root.join("scout-skills/b1/s/SKILL.md")).unwrap(),
            "stale"
        );
        assert_eq!(
            std::fs::read_to_string(data_dir(&root).join("scout-skills/b1/s/SKILL.md")).unwrap(),
            "fresh"
        );
        std::fs::remove_dir_all(root).unwrap();
    }
}
