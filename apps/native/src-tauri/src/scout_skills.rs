//! Bucket-private skills: `<root>/scout-v6/scout-skills/<bucketId>/<skillName>/SKILL.md` plus any files and folders.
//! They are never projected to harnesses; only the bucket that owns them uses them when it runs.
//! Every path argument is relative to the bucket folder (`<skillName>/sub/file.pdf`) and strictly validated.
use base64::{engine::general_purpose::STANDARD, Engine};
use serde_json::{json, Value};
use std::fs;
use std::path::{Path, PathBuf};
use std::time::UNIX_EPOCH;

type R<T> = Result<T, String>;
const MAX_TEXT: u64 = 2 * 1024 * 1024;
const MAX_BYTES: u64 = 64 * 1024 * 1024;

/// One path segment (bucket id, skill name, file name): no separators, no dots-only, no control chars.
fn check_segment(what: &str, s: &str) -> R<()> {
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
/// A relative path inside a bucket folder: `/`-separated, no empty, `.` or `..` segments, not absolute.
pub(crate) fn check_rel(path: &str) -> R<Vec<&str>> {
    if path.is_empty() {
        return Err("path must not be empty".into());
    }
    if path.starts_with('/') || path.starts_with('\\') || path.chars().nth(1) == Some(':') {
        return Err(format!(
            "path {path:?} must be relative to the bucket's skill folder"
        ));
    }
    if path.contains('\\') {
        return Err(format!("path {path:?} must use / separators"));
    }
    let parts: Vec<&str> = path.split('/').collect();
    for p in &parts {
        check_segment(&format!("path segment in {path:?}"), p)?;
    }
    Ok(parts)
}
pub(crate) fn skills_root(root: &Path) -> PathBuf {
    root.join(freddai_core::scout_auto::DATA_DIR)
        .join("scout-skills")
}
pub(crate) fn bucket_dir(root: &Path, bucket_id: &str) -> R<PathBuf> {
    check_segment("bucketId", bucket_id)?;
    Ok(skills_root(root).join(bucket_id))
}
/// The absolute location for `rel` inside the bucket folder. Refuses `..`, absolute paths and any symlink that leaves the folder.
pub(crate) fn resolve(root: &Path, bucket_id: &str, rel: &str) -> R<PathBuf> {
    let parts = check_rel(rel)?;
    let base = bucket_dir(root, bucket_id)?;
    let mut p = base.clone();
    for part in parts {
        p.push(part);
    }
    // Symlink escape: canonicalize the deepest existing ancestor and require it to stay under the (canonical) bucket folder.
    let mut anc = p.as_path();
    while !anc.exists() {
        anc = anc
            .parent()
            .ok_or_else(|| format!("{rel:?} has no existing parent"))?;
    }
    if let Ok(base_c) = freddai_core::platform::canonicalize(&base) {
        let anc_c = freddai_core::platform::canonicalize(anc).map_err(|e| format!("{}: {e}", anc.display()))?;
        if !anc_c.starts_with(&base_c) {
            return Err(format!(
                "path {rel:?} resolves outside the bucket's skill folder"
            ));
        }
    } // else: the bucket folder does not exist yet, so nothing below it can be a symlink
    Ok(p)
}
fn mtime_ms(m: &fs::Metadata) -> u64 {
    m.modified()
        .ok()
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

fn walk(dir: &Path, rel: &str, out: &mut Vec<Value>) -> R<()> {
    let mut names: Vec<_> = fs::read_dir(dir)
        .map_err(|e| format!("{}: {e}", dir.display()))?
        .collect::<Result<Vec<_>, _>>()
        .map_err(|e| format!("{}: {e}", dir.display()))?;
    names.sort_by_key(|e| e.file_name());
    for e in names {
        let name = e.file_name().to_string_lossy().into_owned();
        let meta =
            fs::symlink_metadata(e.path()).map_err(|er| format!("{}: {er}", e.path().display()))?;
        if meta.file_type().is_symlink() {
            continue;
        }
        let path = format!("{rel}/{name}");
        let is_dir = meta.is_dir();
        out.push(json!({"path": path, "name": name, "kind": if is_dir { "dir" } else { "file" }, "size": if is_dir { 0 } else { meta.len() }, "mtime": mtime_ms(&meta)}));
        if is_dir {
            walk(&e.path(), &path, out)?;
        }
    }
    Ok(())
}
/// `{dir, exists, entries:[{path,name,kind,size,mtime}]}`; paths are relative to the bucket folder and start with the skill name.
pub(crate) fn list(root: &Path, bucket_id: &str, skill: &str) -> R<Value> {
    check_segment("skill", skill)?;
    let dir = resolve(root, bucket_id, skill)?;
    if !dir.exists() {
        return Ok(json!({"dir": dir.to_string_lossy(), "exists": false, "entries": []}));
    }
    let mut entries = vec![];
    walk(&dir, skill, &mut entries)?;
    Ok(json!({"dir": dir.to_string_lossy(), "exists": true, "entries": entries}))
}
pub(crate) fn read_text(root: &Path, bucket_id: &str, path: &str) -> R<String> {
    let p = resolve(root, bucket_id, path)?;
    let meta = fs::metadata(&p).map_err(|e| format!("{}: {e}", p.display()))?;
    if !meta.is_file() {
        return Err(format!("{path:?} is not a file"));
    }
    if meta.len() > MAX_TEXT {
        return Err(format!(
            "{path:?} is {} bytes; text reads are limited to {MAX_TEXT}",
            meta.len()
        ));
    }
    let bytes = fs::read(&p).map_err(|e| format!("{}: {e}", p.display()))?;
    String::from_utf8(bytes).map_err(|_| format!("{path:?} is not valid UTF-8 text"))
}
fn write_atomic(p: &Path, bytes: &[u8]) -> R<()> {
    if let Some(parent) = p.parent() {
        fs::create_dir_all(parent).map_err(|e| format!("{}: {e}", parent.display()))?;
    }
    if p.is_dir() {
        return Err(format!("{} is a folder", p.display()));
    }
    let tmp = p.with_file_name(format!(
        ".{}.{}.tmp",
        p.file_name().and_then(|n| n.to_str()).unwrap_or("f"),
        std::process::id()
    ));
    fs::write(&tmp, bytes).map_err(|e| format!("{}: {e}", tmp.display()))?;
    fs::rename(&tmp, p).map_err(|e| {
        let _ = fs::remove_file(&tmp);
        format!("{}: {e}", p.display())
    })
}
pub(crate) fn write_text(root: &Path, bucket_id: &str, path: &str, content: &str) -> R<Value> {
    let p = resolve(root, bucket_id, path)?;
    write_atomic(&p, content.as_bytes())?;
    Ok(json!({"path": path, "bytes": content.len()}))
}
fn payload(data_base64: Option<&str>, source_path: Option<&str>) -> R<Vec<u8>> {
    match (data_base64, source_path) {
        (Some(b), None) => STANDARD
            .decode(b)
            .map_err(|e| format!("dataBase64 is not valid base64: {e}")),
        (None, Some(s)) => {
            let sp = Path::new(s);
            if !sp.is_absolute() {
                return Err(format!("sourcePath {s:?} must be absolute"));
            }
            let meta = fs::metadata(sp).map_err(|e| format!("{s}: {e}"))?;
            if !meta.is_file() {
                return Err(format!("sourcePath {s:?} is not a file"));
            }
            if meta.len() > MAX_BYTES {
                return Err(format!(
                    "{s} is {} bytes; uploads are limited to {MAX_BYTES}",
                    meta.len()
                ));
            }
            fs::read(sp).map_err(|e| format!("{s}: {e}"))
        }
        _ => Err("give exactly one of dataBase64 or sourcePath".into()),
    }
}
/// Creates a new file; fails when it already exists (use `replace`).
pub(crate) fn upload(
    root: &Path,
    bucket_id: &str,
    path: &str,
    data_base64: Option<&str>,
    source_path: Option<&str>,
) -> R<Value> {
    let p = resolve(root, bucket_id, path)?;
    if p.exists() {
        return Err(format!(
            "{path:?} already exists; use replace to overwrite it"
        ));
    }
    let bytes = payload(data_base64, source_path)?;
    if bytes.len() as u64 > MAX_BYTES {
        return Err(format!(
            "upload is {} bytes; limited to {MAX_BYTES}",
            bytes.len()
        ));
    }
    write_atomic(&p, &bytes)?;
    Ok(json!({"path": path, "bytes": bytes.len()}))
}
/// Overwrites an existing file; fails when it does not exist.
pub(crate) fn replace(
    root: &Path,
    bucket_id: &str,
    path: &str,
    data_base64: Option<&str>,
    source_path: Option<&str>,
) -> R<Value> {
    let p = resolve(root, bucket_id, path)?;
    if !p.is_file() {
        return Err(format!("{path:?} does not exist; use upload to create it"));
    }
    let bytes = payload(data_base64, source_path)?;
    if bytes.len() as u64 > MAX_BYTES {
        return Err(format!(
            "upload is {} bytes; limited to {MAX_BYTES}",
            bytes.len()
        ));
    }
    write_atomic(&p, &bytes)?;
    Ok(json!({"path": path, "bytes": bytes.len()}))
}
pub(crate) fn delete(root: &Path, bucket_id: &str, path: &str) -> R<Value> {
    let p = resolve(root, bucket_id, path)?;
    let meta = fs::symlink_metadata(&p).map_err(|e| format!("{path:?}: {e}"))?;
    if meta.is_dir() {
        fs::remove_dir_all(&p)
    } else {
        fs::remove_file(&p)
    }
    .map_err(|e| format!("{}: {e}", p.display()))?;
    Ok(json!({"path": path}))
}
pub(crate) fn mkdir(root: &Path, bucket_id: &str, path: &str) -> R<Value> {
    let p = resolve(root, bucket_id, path)?;
    fs::create_dir_all(&p).map_err(|e| format!("{}: {e}", p.display()))?;
    Ok(json!({"path": path}))
}
/// Base64 of the file, for the PDF preview.
pub(crate) fn read_bytes(root: &Path, bucket_id: &str, path: &str) -> R<Value> {
    let p = resolve(root, bucket_id, path)?;
    let meta = fs::metadata(&p).map_err(|e| format!("{}: {e}", p.display()))?;
    if !meta.is_file() {
        return Err(format!("{path:?} is not a file"));
    }
    if meta.len() > MAX_BYTES {
        return Err(format!(
            "{path:?} is {} bytes; reads are limited to {MAX_BYTES}",
            meta.len()
        ));
    }
    let bytes = fs::read(&p).map_err(|e| format!("{}: {e}", p.display()))?;
    Ok(json!({"path": path, "size": bytes.len(), "dataBase64": STANDARD.encode(bytes)}))
}
fn copy_dir(from: &Path, to: &Path) -> R<()> {
    fs::create_dir_all(to).map_err(|e| format!("{}: {e}", to.display()))?;
    for e in fs::read_dir(from).map_err(|e| format!("{}: {e}", from.display()))? {
        let e = e.map_err(|e| format!("{}: {e}", from.display()))?;
        let meta =
            fs::symlink_metadata(e.path()).map_err(|er| format!("{}: {er}", e.path().display()))?;
        let dest = to.join(e.file_name());
        if meta.file_type().is_symlink() {
            continue;
        }
        if meta.is_dir() {
            copy_dir(&e.path(), &dest)?;
        } else {
            fs::copy(e.path(), &dest).map_err(|er| format!("{}: {er}", e.path().display()))?;
        }
    }
    Ok(())
}
/// Copies the shared skill `<root>/skills/<name>/` into this bucket as a private skill of the same name. Returns the skill name.
pub(crate) fn create_from_shared(root: &Path, bucket_id: &str, shared_name: &str) -> R<Value> {
    check_segment("sharedSkillName", shared_name)?;
    let src = root.join("skills").join(shared_name);
    if !src.join("SKILL.md").is_file() {
        return Err(format!(
            "shared skill {shared_name:?} not found (expected {}/SKILL.md)",
            src.display()
        ));
    }
    let dest = resolve(root, bucket_id, shared_name)?;
    if dest.exists() {
        return Err(format!(
            "this bucket already has a skill named {shared_name:?}"
        ));
    }
    copy_dir(&src, &dest)?;
    Ok(json!({"skill": shared_name}))
}

#[cfg(test)]
mod tests {
    use super::*;
    fn tmp(tag: &str) -> PathBuf {
        let p = std::env::temp_dir().join(format!(
            "scout-skills-{tag}-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        fs::create_dir_all(&p).unwrap();
        p
    }
    #[test]
    fn rejects_bad_paths() {
        let root = tmp("bad");
        for bad in [
            "",
            "..",
            "../x",
            "a/../b",
            "a/./b",
            "/etc/passwd",
            "a//b",
            "a\\b",
            "C:/x",
            "a/\0b",
            "a/",
        ] {
            assert!(resolve(&root, "b1", bad).is_err(), "{bad:?}");
        }
        for bad in ["", "..", "a/b", ".", "a\\b"] {
            assert!(bucket_dir(&root, bad).is_err(), "{bad:?}");
        }
        assert!(resolve(&root, "b1", "skill/SKILL.md")
            .unwrap()
            .starts_with(skills_root(&root).join("b1")));
    }
    #[cfg(unix)]
    #[test]
    fn refuses_symlink_escape() {
        let root = tmp("link");
        let outside = tmp("outside");
        fs::create_dir_all(skills_root(&root).join("b1")).unwrap();
        std::os::unix::fs::symlink(&outside, skills_root(&root).join("b1/evil")).unwrap();
        assert!(write_text(&root, "b1", "evil/x.txt", "no")
            .unwrap_err()
            .contains("outside"));
        assert!(!outside.join("x.txt").exists());
    }
    #[test]
    fn crud_round_trip_and_shared_copy() {
        let root = tmp("crud");
        write_text(&root, "b1", "s/SKILL.md", "# hi").unwrap();
        mkdir(&root, "b1", "s/docs").unwrap();
        upload(
            &root,
            "b1",
            "s/docs/a.pdf",
            Some(&STANDARD.encode(b"%PDF")),
            None,
        )
        .unwrap();
        assert!(upload(
            &root,
            "b1",
            "s/docs/a.pdf",
            Some(&STANDARD.encode(b"x")),
            None
        )
        .unwrap_err()
        .contains("already exists"));
        assert!(replace(&root, "b1", "s/docs/none.pdf", Some("eA=="), None).is_err());
        replace(
            &root,
            "b1",
            "s/docs/a.pdf",
            Some(&STANDARD.encode(b"%PDF2")),
            None,
        )
        .unwrap();
        assert_eq!(read_bytes(&root, "b1", "s/docs/a.pdf").unwrap()["size"], 5);
        assert_eq!(read_text(&root, "b1", "s/SKILL.md").unwrap(), "# hi");
        let l = list(&root, "b1", "s").unwrap();
        let paths: Vec<&str> = l["entries"]
            .as_array()
            .unwrap()
            .iter()
            .map(|e| e["path"].as_str().unwrap())
            .collect();
        assert_eq!(paths, ["s/SKILL.md", "s/docs", "s/docs/a.pdf"]);
        assert!(upload(&root, "b1", "s/x", Some("a"), Some("/tmp/y")).is_err());
        delete(&root, "b1", "s/docs").unwrap();
        assert!(!skills_root(&root).join("b1/s/docs").exists());
        assert!(create_from_shared(&root, "b1", "nope").is_err());
        fs::create_dir_all(root.join("skills/shared/refs")).unwrap();
        fs::write(root.join("skills/shared/SKILL.md"), "shared").unwrap();
        fs::write(root.join("skills/shared/refs/r.txt"), "r").unwrap();
        create_from_shared(&root, "b2", "shared").unwrap();
        assert_eq!(read_text(&root, "b2", "shared/refs/r.txt").unwrap(), "r");
        assert!(create_from_shared(&root, "b2", "shared")
            .unwrap_err()
            .contains("already has"));
        assert!(create_from_shared(&root, "b2", "../x").is_err());
    }
}
