//! Files pasted into a composer (screenshots, copied image files) arrive as bytes from the webview. They are
//! written to a private temp directory and then staged through the ordinary path-based `stage_attachments`
//! import, so the host (including older ones) needs no new command. The temp directory is always removed.
use base64::Engine;
use serde::Deserialize;
use std::{
    fs,
    path::PathBuf,
    sync::atomic::{AtomicU64, Ordering},
};

pub const MAX_FILES: usize = 20;
pub const MAX_FILE_BYTES: usize = 25 * 1024 * 1024;
pub const MAX_TOTAL_BYTES: usize = 100 * 1024 * 1024;
const MAX_NAME_CHARS: usize = 120;

#[derive(Debug, Deserialize)]
pub struct PastedFile {
    pub name: String,
    #[serde(rename = "dataBase64", alias = "data_base64")]
    pub data_base64: String,
}

/// Plain basename: no separators, no control characters, never "." / "..", never empty, bounded length.
pub fn sanitize_name(raw: &str, index: usize) -> String {
    let base = raw.rsplit(['/', '\\']).next().unwrap_or("");
    let cleaned: String = base.chars().filter(|c| !c.is_control()).collect();
    let cleaned = cleaned.trim().trim_end_matches('.').trim();
    if cleaned.is_empty() || cleaned.chars().all(|c| c == '.') {
        return format!("pasted-file-{}", index + 1);
    }
    if cleaned.chars().count() <= MAX_NAME_CHARS {
        return cleaned.to_string();
    }
    // Keep a short extension when shortening.
    let ext = cleaned
        .rfind('.')
        .map(|i| &cleaned[i..])
        .filter(|e| e.chars().count() <= 12)
        .unwrap_or("");
    let stem_len = MAX_NAME_CHARS - ext.chars().count();
    let stem: String = cleaned.chars().take(stem_len).collect();
    format!("{stem}{ext}")
}

fn megabytes(bytes: usize) -> String {
    format!("{:.1} MB", bytes as f64 / (1024.0 * 1024.0))
}

/// Decode and validate every file; errors name the file and the rule that failed.
pub fn decode_all(files: &[PastedFile]) -> Result<Vec<(String, Vec<u8>)>, String> {
    if files.is_empty() {
        return Err("No pasted files to attach".into());
    }
    if files.len() > MAX_FILES {
        return Err(format!(
            "Attach at most {MAX_FILES} files per message (pasted {})",
            files.len()
        ));
    }
    let engine = base64::engine::general_purpose::STANDARD;
    let (mut out, mut total) = (Vec::with_capacity(files.len()), 0usize);
    for (i, file) in files.iter().enumerate() {
        let name = sanitize_name(&file.name, i);
        // Bound memory before decoding: decoded size is at most 3/4 of the encoded length.
        let approx = file.data_base64.len() / 4 * 3;
        if approx > MAX_FILE_BYTES + 3 {
            return Err(format!(
                "\"{name}\" is about {}, over the {} per-file limit",
                megabytes(approx),
                megabytes(MAX_FILE_BYTES)
            ));
        }
        let bytes = engine
            .decode(file.data_base64.trim())
            .map_err(|e| format!("\"{name}\" is not valid base64 data: {e}"))?;
        if bytes.is_empty() {
            return Err(format!("\"{name}\" is empty"));
        }
        if bytes.len() > MAX_FILE_BYTES {
            return Err(format!(
                "\"{name}\" is {}, over the {} per-file limit",
                megabytes(bytes.len()),
                megabytes(MAX_FILE_BYTES)
            ));
        }
        total += bytes.len();
        if total > MAX_TOTAL_BYTES {
            return Err(format!(
                "Pasted files total {} by \"{name}\", over the {} limit",
                megabytes(total),
                megabytes(MAX_TOTAL_BYTES)
            ));
        }
        out.push((name, bytes));
    }
    Ok(out)
}

/// Private temp directory removed on drop, so every exit path (including errors and panics) cleans up.
pub struct TempFiles {
    root: PathBuf,
    pub paths: Vec<String>,
}

impl Drop for TempFiles {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.root);
    }
}

static COUNTER: AtomicU64 = AtomicU64::new(0);

fn private_dir(parent: &std::path::Path, name: &str) -> Result<PathBuf, String> {
    let dir = parent.join(name);
    fs::create_dir_all(&dir)
        .map_err(|e| format!("Could not create a temp folder for pasted files: {e}"))?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(&dir, fs::Permissions::from_mode(0o700)).map_err(|e| e.to_string())?;
    }
    Ok(dir)
}

/// Writes each file into its own numbered subdirectory of a fresh private directory under `base`.
pub fn write_in(base: &std::path::Path, files: &[(String, Vec<u8>)]) -> Result<TempFiles, String> {
    let stamp = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    let unique = COUNTER.fetch_add(1, Ordering::Relaxed);
    let root = private_dir(
        base,
        &format!("freddai-pasted-{}-{stamp}-{unique}", std::process::id()),
    )?;
    let mut temp = TempFiles {
        root,
        paths: Vec::with_capacity(files.len()),
    };
    for (i, (name, bytes)) in files.iter().enumerate() {
        let dir = private_dir(&temp.root, &i.to_string())?;
        let path = dir.join(name);
        fs::write(&path, bytes)
            .map_err(|e| format!("Could not write pasted file \"{name}\": {e}"))?;
        temp.paths.push(path.to_string_lossy().into_owned());
    }
    Ok(temp)
}

/// Decode, validate and write to the system temp directory (blocking; call from spawn_blocking).
pub fn prepare(files: Vec<PastedFile>) -> Result<TempFiles, String> {
    let decoded = decode_all(&files)?;
    write_in(&std::env::temp_dir(), &decoded)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn file(name: &str, bytes: &[u8]) -> PastedFile {
        PastedFile {
            name: name.into(),
            data_base64: base64::engine::general_purpose::STANDARD.encode(bytes),
        }
    }

    #[test]
    fn names_become_plain_basenames() {
        assert_eq!(sanitize_name("../../etc/passwd", 0), "passwd");
        assert_eq!(sanitize_name("C:\\dir\\shot.png", 0), "shot.png");
        assert_eq!(sanitize_name("..", 2), "pasted-file-3");
        assert_eq!(sanitize_name("", 0), "pasted-file-1");
        assert_eq!(sanitize_name("a/", 0), "pasted-file-1");
        assert_eq!(sanitize_name("Pasted image 2.png", 0), "Pasted image 2.png");
        assert_eq!(sanitize_name("bad\0name\n.png", 0), "badname.png");
    }

    #[test]
    fn long_names_are_bounded_and_keep_the_extension() {
        let long = format!("{}.png", "é".repeat(500));
        let name = sanitize_name(&long, 0);
        assert_eq!(name.chars().count(), MAX_NAME_CHARS);
        assert!(name.ends_with(".png"));
    }

    #[test]
    fn limits_name_the_file_and_the_rule() {
        let many: Vec<_> = (0..21).map(|i| file(&format!("{i}.png"), b"x")).collect();
        assert!(decode_all(&many).unwrap_err().contains("at most 20"));
        let big = file("huge.png", &vec![1u8; MAX_FILE_BYTES + 1]);
        let err = decode_all(&[big]).unwrap_err();
        assert!(
            err.contains("huge.png") && err.contains("per-file"),
            "{err}"
        );
        assert!(decode_all(&[file("e.png", b"")])
            .unwrap_err()
            .contains("e.png"));
        let bad = PastedFile {
            name: "x.png".into(),
            data_base64: "!!!".into(),
        };
        assert!(decode_all(&[bad]).unwrap_err().contains("base64"));
        assert!(decode_all(&[]).is_err());
    }

    #[test]
    fn total_limit_is_enforced() {
        let chunk = vec![1u8; MAX_FILE_BYTES];
        let files: Vec<_> = (0..5).map(|i| file(&format!("f{i}.bin"), &chunk)).collect();
        let err = decode_all(&files).unwrap_err();
        assert!(err.contains("f4.bin") && err.contains("limit"), "{err}");
    }

    #[test]
    fn equal_names_do_not_collide_and_cleanup_removes_everything() {
        let base = std::env::temp_dir().join(format!("pasted-test-{}", std::process::id()));
        fs::create_dir_all(&base).unwrap();
        let files = decode_all(&[file("image.png", b"one"), file("image.png", b"two")]).unwrap();
        let temp = write_in(&base, &files).unwrap();
        assert_eq!(temp.paths.len(), 2);
        assert_ne!(temp.paths[0], temp.paths[1]);
        assert_eq!(fs::read(&temp.paths[0]).unwrap(), b"one");
        assert_eq!(fs::read(&temp.paths[1]).unwrap(), b"two");
        let root = temp.root.clone();
        assert!(root.exists());
        drop(temp);
        assert!(!root.exists());
        let _ = fs::remove_dir_all(&base);
    }
}
