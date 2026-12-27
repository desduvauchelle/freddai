//! Review only. Never move files or read recordings, messages or transcript text.
use serde_json::{json, Value};
use std::{
    fs, io,
    os::unix::fs::MetadataExt,
    path::{Path, PathBuf},
    sync::Mutex,
    time::{SystemTime, UNIX_EPOCH},
};
const WEEK: u64 = 604800000;
static LOCK: Mutex<()> = Mutex::new(());
fn entries(p: &Path) -> io::Result<Vec<PathBuf>> {
    match fs::symlink_metadata(p) {
        Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(vec![]),
        Ok(m) if !m.is_dir() => return Ok(vec![]),
        other => {
            other?;
        }
    }
    fs::read_dir(p)?.map(|e| e.map(|x| x.path())).collect()
}
fn identity(p: &Path) -> io::Result<Option<String>> {
    let m = fs::symlink_metadata(p)?;
    if !m.is_file() || m.nlink() != 1 || m.len() == 0 || crate::platform::canonicalize(p)? != p {
        return Ok(None);
    }
    Ok(Some(format!(
        "{}-{}-{}-{}-{}",
        m.dev(),
        m.ino(),
        m.len(),
        m.mtime(),
        m.mtime_nsec()
    )))
}
pub fn register(root: &Path, p: &Path) -> io::Result<()> {
    let pref = root.join("recording-retention.json");
    if !pref.try_exists()? || serde_json::from_slice::<Value>(&fs::read(pref)?)?["enabled"] != true
    {
        return Ok(());
    }
    if let Some(id) = identity(p)? {
        let dir = root.join("recording-origins");
        fs::create_dir_all(&dir)?;
        fs::write(dir.join(id), p.as_os_str().as_encoded_bytes())?;
    }
    Ok(())
}
// Only explicitly configured diagnostic output directories are scanned.
// Inventory alone is never evidence of provenance or display.
fn sources(root: &Path) -> io::Result<Vec<PathBuf>> {
    let config = root.join("recording-sources.json");
    if !config.try_exists()? {
        return Ok(vec![]);
    }
    let dirs: Vec<PathBuf> = serde_json::from_slice(&fs::read(config)?)?;
    if dirs
        .iter()
        .any(|d| !d.is_absolute() || d.parent().is_none())
    {
        return Err(io::Error::other(
            "Expected absolute recording source directories",
        ));
    }
    Ok(dirs)
}
fn mp4(p: &Path) -> bool {
    p.extension()
        .and_then(|e| e.to_str())
        .is_some_and(|e| e.eq_ignore_ascii_case("mp4"))
}
fn diagnostic_files(dir: &Path, out: &mut Vec<(PathBuf, &'static str)>) -> io::Result<()> {
    for p in entries(dir)? {
        let m = fs::symlink_metadata(&p)?;
        if m.is_dir() {
            diagnostic_files(&p, out)?
        } else if m.is_file() && mp4(&p) {
            out.push((p, "Screen"))
        }
    }
    Ok(())
}
fn inventory(root: &Path) -> io::Result<Vec<(PathBuf, &'static str)>> {
    let mut out = vec![];
    for dir in sources(root)? {
        diagnostic_files(&dir, &mut out)?;
    }
    let calls = root.join("call-debug");
    let active = crate::call_debug::active(root).map(|s| s.dir);
    for d in entries(&calls)? {
        if !fs::symlink_metadata(&d)?.is_dir()
            || Some(&d) == active.as_ref()
            || !d.join("session.json").is_file()
        {
            continue;
        }
        let session: Value = serde_json::from_slice(&fs::read(d.join("session.json"))?)?;
        if !session["ended_ms"].is_u64() {
            continue;
        }
        for p in entries(&d.join("audio"))? {
            let n = p.file_name().unwrap_or_default().to_string_lossy();
            if n.starts_with("user-") && (n.ends_with(".wav") || n.ends_with(".m4a")) {
                out.push((p, "Voice"))
            } else if n.starts_with("reply-") && n.ends_with(".wav") {
                out.push((p, "Generated reply"))
            }
        }
    }
    out.sort_by(|a, b| a.0.cmp(&b.0));
    out.dedup();
    Ok(out)
}
pub fn request(root: &Path, input: &Value) -> Result<Value, String> {
    let _guard = LOCK.lock().map_err(|e| e.to_string())?;
    scan(
        root,
        input,
        SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map_err(|e| e.to_string())?
            .as_millis() as u64,
    )
    .map_err(|e| format!("Recording review failed: {e}"))
}
fn scan(root: &Path, input: &Value, now: u64) -> io::Result<Value> {
    let lock = fs::OpenOptions::new()
        .create(true)
        .truncate(false)
        .write(true)
        .open(root.join("recording-retention.lock"))?;
    lock.lock()?;
    let pref = root.join("recording-retention.json");
    let mut state: Value = if pref.try_exists()? {
        serde_json::from_slice(&fs::read(&pref)?)?
    } else {
        json!({"enabled":false,"shown":{},"keep":{}})
    };
    if !state["enabled"].is_boolean() || !state["shown"].is_object() || !state["keep"].is_object() {
        return Err(io::Error::other(
            "Invalid recording retention settings (enabled, shown or keep)",
        ));
    }
    let mut dirty = false;
    if let Some(on) = input["enabled"].as_bool() {
        state["enabled"] = json!(on);
        dirty = true;
    }
    let enabled = state["enabled"] == true;
    let mut items = vec![];
    // Media events must not enumerate all calls or send the inventory over the relay.
    if input["event"] == true && (enabled || input["keep"].is_string()) {
        let shown = input["shown"]
            .as_array()
            .and_then(|a| a.first())
            .and_then(Value::as_str);
        if let Some(path) = input["keep"].as_str().or(shown) {
            let p = Path::new(path);
            let allowed = p.starts_with(root.join("call-debug"))
                || (mp4(p) && sources(root)?.iter().any(|d| p.starts_with(d)));
            if allowed && p.try_exists()? {
                if let Some(id) = identity(p)? {
                    let receipt = root.join("recording-origins").join(&id);
                    if input["keep"].is_string()
                        || (receipt.try_exists()? && fs::read(receipt)? == path.as_bytes())
                    {
                        if input["keep"].is_string() {
                            state["keep"][&id] = json!(true);
                            dirty = true;
                        } else if enabled && state["shown"][&id].is_null() {
                            state["shown"][&id] = json!(now);
                            dirty = true;
                        }
                    }
                }
            }
        }
    } else if enabled {
        for (p, kind) in inventory(root)? {
            let Some(id) = identity(&p)? else { continue };
            let path = p.to_string_lossy();
            let origin = root.join("recording-origins").join(&id);
            let managed = origin.try_exists()? && fs::read(&origin)? == path.as_bytes();
            if input["keep"].as_str() == Some(&path) {
                state["keep"][&id] = json!(true);
                dirty = true
            }
            if !enabled || state["keep"][&id] == true {
                continue;
            }
            let shown = state["shown"][&id].as_u64();
            let due = managed && shown.is_some_and(|t| now.saturating_sub(t) >= WEEK);
            items.push(json!({"path":path,"bytes":fs::metadata(&p)?.len(),"kind":kind,"shown":shown,"due":due,"managed":managed}));
        }
    }

    if dirty {
        let tmp = root.join(format!(".retention-{}", uuid::Uuid::new_v4()));
        fs::write(&tmp, serde_json::to_vec(&state)?)?;
        fs::rename(tmp, pref)?;
    }
    Ok(json!({"enabled":enabled,"items":items}))
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn screen_review_separates_legacy_and_managed() {
        let root = std::env::temp_dir()
            .canonicalize()
            .unwrap()
            .join(uuid::Uuid::new_v4().to_string());
        let dir = root.join("screen");
        fs::create_dir_all(&dir).unwrap();
        fs::write(
            root.join("recording-sources.json"),
            serde_json::to_vec(&vec![&dir]).unwrap(),
        )
        .unwrap();
        let legacy = dir.join("legacy.mp4");
        let clip = dir.join("new.mp4");
        let export = root.join("saved.mp4");
        for p in [&legacy, &clip, &export] {
            fs::write(p, b"fixture").unwrap();
        }
        std::os::unix::fs::symlink(&export, dir.join("link.mp4")).unwrap();
        scan(&root, &json!({"enabled":true}), 0).unwrap();
        register(&root, &clip).unwrap();
        for p in [&clip, &legacy, &export] {
            scan(&root, &json!({"event":true,"shown":[p]}), 2).unwrap();
        }
        let before = scan(&root, &json!({}), WEEK + 1).unwrap();
        assert_eq!(before["items"][1]["due"], false);
        let after = scan(&root, &json!({}), WEEK + 2).unwrap();
        assert_eq!(after["items"].as_array().unwrap().len(), 2);
        assert_eq!(after["items"][0]["shown"], Value::Null);
        assert_eq!(after["items"][0]["due"], false);
        assert_eq!(after["items"][1]["due"], true);
        scan(&root, &json!({"event":true,"keep":clip}), WEEK + 3).unwrap();
        assert_eq!(
            scan(&root, &json!({}), WEEK + 4).unwrap()["items"]
                .as_array()
                .unwrap()
                .len(),
            1
        );
        assert!(clip.exists() && legacy.exists() && export.exists());
        fs::remove_dir_all(root).unwrap();
    }
    #[test]
    fn voice_review_lifecycle() {
        let root = std::env::temp_dir()
            .canonicalize()
            .unwrap()
            .join(uuid::Uuid::new_v4().to_string());
        let dir = root.join("call-debug/example/audio");
        fs::create_dir_all(&dir).unwrap();
        let voice = dir.join("user-001.wav");
        let reply = dir.join("reply-001.wav");
        let unknown = dir.join("user-002.m4a");
        let export = root.join("Downloads/user-001.wav");
        fs::create_dir_all(export.parent().unwrap()).unwrap();
        for p in [&voice, &reply, &unknown, &export] {
            fs::write(p, b"fixture").unwrap();
        }
        let session = dir.parent().unwrap().join("session.json");
        let events = dir.parent().unwrap().join("events.jsonl");
        fs::write(&events, b"transcript fixture").unwrap();
        fs::write(&session, b"{}").unwrap();
        assert_eq!(
            scan(&root, &json!({}), 0).unwrap(),
            json!({"enabled":false,"items":[]})
        );
        register(&root, &voice).unwrap();
        assert!(!root.join("recording-origins").exists());
        let display = |path: &Path| json!({"event":true,"shown":[path]});
        scan(&root, &display(&voice), 1).unwrap();
        assert!(!root.join("recording-retention.json").exists());
        scan(&root, &json!({"enabled":true}), 2).unwrap();
        for p in [&voice, &reply, &unknown] {
            register(&root, p).unwrap();
        }
        for p in [&voice, &reply, &export] {
            scan(&root, &display(p), 3).unwrap();
        }
        assert_eq!(
            scan(&root, &json!({}), WEEK + 3).unwrap()["items"],
            json!([])
        );
        fs::write(&session, br#"{"ended_ms":4}"#).unwrap();
        scan(&root, &display(&voice), WEEK + 1).unwrap();
        scan(&root, &json!({"event":true,"keep":reply}), WEEK + 1).unwrap();
        let before = scan(&root, &json!({}), WEEK + 2).unwrap();
        assert!(before["items"]
            .as_array()
            .unwrap()
            .iter()
            .all(|v| v["due"] == false));
        let after = scan(&root, &json!({}), WEEK + 3).unwrap();
        assert_eq!(after["items"].as_array().unwrap().len(), 2);
        assert_eq!(after["items"][0]["path"], json!(voice));
        assert_eq!(after["items"][0]["shown"], 3);
        assert_eq!(after["items"][0]["due"], true);
        assert_eq!(after["items"][1]["shown"], Value::Null);
        assert_eq!(after["items"][1]["due"], false);
        fs::write(&voice, b"replacement").unwrap();
        assert_eq!(
            scan(&root, &json!({}), WEEK * 2).unwrap()["items"][0]["due"],
            false
        );
        scan(&root, &json!({"enabled":false}), WEEK * 2).unwrap();
        scan(&root, &display(&unknown), WEEK * 2).unwrap();
        assert_eq!(
            scan(&root, &json!({}), WEEK * 3).unwrap(),
            json!({"enabled":false,"items":[]})
        );
        assert!(
            scan(&root, &json!({"enabled":true}), WEEK * 4).unwrap()["items"]
                .as_array()
                .unwrap()
                .iter()
                .all(|v| v["due"] == false)
        );
        for p in [&voice, &reply, &unknown, &events, &export, &session] {
            assert!(p.exists())
        }
        fs::remove_dir_all(root).unwrap();
    }
}
