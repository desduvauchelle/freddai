//! Desktop actions for media referenced in a thread: save a copy into ~/Downloads and put the file on the clipboard.
//! There is no macOS share-sheet plugin in the app, so "share" is clipboard + Reveal in Finder (driven from the frontend).

use std::path::{Path, PathBuf};

fn source_file(path: &str) -> Result<PathBuf, String> {
    let p = Path::new(path);
    if !p.is_absolute() {
        return Err(format!("{path} is not an absolute path"));
    }
    let p = p
        .canonicalize()
        .map(freddai_core::platform::plain_path)
        .map_err(|e| format!("{path} is not readable: {e}"))?;
    if !p.is_file() {
        return Err(format!("{} is not a file", p.display()));
    }
    Ok(p)
}

/// First free `name.ext`, `name (1).ext`, `name (2).ext`... inside `dir`.
fn unique_destination(dir: &Path, file_name: &str) -> PathBuf {
    let first = dir.join(file_name);
    if !first.exists() {
        return first;
    }
    let (stem, ext) = match file_name.rsplit_once('.') {
        Some((s, e)) if !s.is_empty() => (s.to_string(), format!(".{e}")),
        _ => (file_name.to_string(), String::new()),
    };
    (1..10_000)
        .map(|n| dir.join(format!("{stem} ({n}){ext}")))
        .find(|p| !p.exists())
        .unwrap_or(first)
}

fn save_to(path: &str, dir: &Path) -> Result<String, String> {
    let source = source_file(path)?;
    std::fs::create_dir_all(dir).map_err(|e| format!("Could not open {}: {e}", dir.display()))?;
    let name = source
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or("download");
    let destination = unique_destination(dir, name);
    std::fs::copy(&source, &destination)
        .map_err(|e| format!("Could not copy to {}: {e}", destination.display()))?;
    Ok(destination.to_string_lossy().into_owned())
}

/// Copies the file into the user's Downloads folder (never overwriting) and returns the new absolute path.
#[tauri::command]
pub async fn save_media_to_downloads(path: String) -> Result<String, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let home = std::env::var_os("HOME")
            .map(PathBuf::from)
            .ok_or("HOME is not set, cannot find Downloads")?;
        save_to(&path, &home.join("Downloads"))
    })
    .await
    .map_err(|e| e.to_string())?
}

/// Puts the file (not its path text) on the macOS pasteboard so it can be pasted into Messages, Mail, Finder, etc.
#[tauri::command]
pub async fn copy_media_to_clipboard(path: String) -> Result<(), String> {
    #[cfg(target_os = "macos")]
    {
        tauri::async_runtime::spawn_blocking(move || {
            let source = source_file(&path)?;
            let out = std::process::Command::new("/usr/bin/osascript")
                .args([
                    "-e",
                    "on run argv",
                    "-e",
                    "set the clipboard to (POSIX file (item 1 of argv))",
                    "-e",
                    "end run",
                ])
                .arg(&source)
                .output()
                .map_err(|e| format!("Could not run osascript: {e}"))?;
            if out.status.success() {
                Ok(())
            } else {
                Err(format!(
                    "Could not copy the file: {}",
                    String::from_utf8_lossy(&out.stderr).trim()
                ))
            }
        })
        .await
        .map_err(|e| e.to_string())?
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = path;
        Err("Copying a file to the clipboard is only supported on macOS".into())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn saves_without_overwriting() {
        let root =
            std::env::temp_dir().join(format!("freddai-media-actions-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&root);
        std::fs::create_dir_all(&root).unwrap();
        let src = root.join("clip.mp4");
        std::fs::write(&src, b"abc").unwrap();
        let dir = root.join("Downloads");
        let a = save_to(src.to_str().unwrap(), &dir).unwrap();
        let b = save_to(src.to_str().unwrap(), &dir).unwrap();
        assert!(a.ends_with("clip.mp4") && b.ends_with("clip (1).mp4"));
        assert_eq!(std::fs::read(&b).unwrap(), b"abc");
        assert!(save_to("relative.mp4", &dir).is_err());
        assert!(save_to(root.join("missing.mp4").to_str().unwrap(), &dir).is_err());
        let _ = std::fs::remove_dir_all(&root);
    }
}

/// What is at a project's root path, so "Reveal in Finder" can say exactly why it cannot reveal.
/// Returns "directory", "not_directory" or "missing" (also for an unmounted volume / unreadable parent).
#[tauri::command]
pub async fn project_folder_status(path: String) -> Result<String, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let p = Path::new(&path);
        if !p.is_absolute() {
            return Err(format!("{path} is not an absolute path"));
        }
        Ok(match std::fs::metadata(p) {
            Ok(m) if m.is_dir() => "directory",
            Ok(_) => "not_directory",
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => "missing",
            Err(e) => return Err(format!("{path} is not reachable: {e}")),
        }
        .to_string())
    })
    .await
    .map_err(|e| e.to_string())?
}
