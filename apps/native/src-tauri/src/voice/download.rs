//! Model files on disk and background downloads (one or several files per model; each file uses `.partial` + Range resume + sha256).

use super::{
    registry::{self, ModelDef, ModelFile},
    settings,
};
use serde::Serialize;
use sha2::{Digest, Sha256};
use std::{
    collections::HashMap,
    fs::{self, File, OpenOptions},
    io::{Read, Write},
    path::{Path, PathBuf},
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc, Mutex,
    },
};

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DownloadState {
    pub downloaded_bytes: u64,
    pub total_bytes: u64,
    pub error: Option<String>,
    #[serde(skip)]
    pub active: bool,
}

struct Entry {
    state: DownloadState,
    cancel: Arc<AtomicBool>,
}

static DOWNLOADS: Mutex<Option<HashMap<String, Entry>>> = Mutex::new(None);

fn with_map<R>(f: impl FnOnce(&mut HashMap<String, Entry>) -> R) -> R {
    let mut g = DOWNLOADS.lock().unwrap_or_else(|p| p.into_inner());
    f(g.get_or_insert_with(HashMap::new))
}

pub fn model_dir(root: &Path, id: &str) -> PathBuf {
    settings::voice_dir(root).join("models").join(id)
}
pub fn file_path(root: &Path, m: &ModelDef, f: &ModelFile) -> PathBuf {
    model_dir(root, m.id).join(f.name)
}
fn partial_path(root: &Path, m: &ModelDef, f: &ModelFile) -> PathBuf {
    model_dir(root, m.id).join(format!("{}.partial", f.name))
}

/// Installed = every file exists with its exact expected size. Each file is sha256-verified before it is
/// renamed from `.partial`, so a half-downloaded model (any file missing or short) is never installed.
pub fn is_installed(root: &Path, m: &ModelDef) -> bool {
    m.files.iter().all(|f| {
        fs::metadata(file_path(root, m, f))
            .map(|md| md.len() == f.size_bytes)
            .unwrap_or(false)
    })
}

/// Model folders on disk whose id is no longer in the registry (e.g. retired Whisper models): (id, bytes on disk).
pub fn leftover_models(root: &Path) -> Vec<(String, u64)> {
    let dir = settings::voice_dir(root).join("models");
    let Ok(entries) = fs::read_dir(&dir) else {
        return vec![];
    };
    let mut out: Vec<(String, u64)> = entries
        .flatten()
        .filter(|e| e.path().is_dir())
        .filter_map(|e| e.file_name().into_string().ok())
        .filter(|id| registry::find(id).is_none())
        .map(|id| {
            let bytes = dir_size(&dir.join(&id));
            (id, bytes)
        })
        .collect();
    out.sort();
    out
}

fn dir_size(dir: &Path) -> u64 {
    fs::read_dir(dir)
        .map(|rd| {
            rd.flatten()
                .map(|e| match e.metadata() {
                    Ok(md) if md.is_dir() => dir_size(&e.path()),
                    Ok(md) => md.len(),
                    Err(_) => 0,
                })
                .sum()
        })
        .unwrap_or(0)
}

pub fn download_state(id: &str) -> Option<DownloadState> {
    with_map(|m| m.get(id).map(|e| e.state.clone()))
}

pub fn start(root: &Path, id: &str) -> Result<(), String> {
    let m = registry::find(id).ok_or_else(|| format!("Unknown voice model \"{id}\""))?;
    if is_installed(root, m) {
        return Ok(());
    }
    let cancel = Arc::new(AtomicBool::new(false));
    let already = with_map(|map| {
        if map.get(id).map(|e| e.state.active).unwrap_or(false) {
            return true;
        }
        map.insert(
            id.to_string(),
            Entry {
                state: DownloadState {
                    downloaded_bytes: 0,
                    total_bytes: m.size_bytes(),
                    error: None,
                    active: true,
                },
                cancel: cancel.clone(),
            },
        );
        false
    });
    if already {
        return Ok(());
    }
    let root = root.to_path_buf();
    std::thread::Builder::new()
        .name(format!("voice-download-{id}"))
        .spawn(move || {
            let result = run(&root, m, &cancel);
            match result {
                Ok(true) => with_map(|map| {
                    map.remove(m.id);
                }),
                Ok(false) => with_map(|map| {
                    map.remove(m.id);
                }), // cancelled
                Err(error) => {
                    super::transcribe::log_event(
                        "voice.download.failed",
                        &format!("model={} error={}", m.id, error.replace(['\n', '\r'], " ")),
                    );
                    with_map(|map| {
                        if let Some(e) = map.get_mut(m.id) {
                            e.state.error = Some(error);
                            e.state.active = false;
                        }
                    });
                }
            }
        })
        .map_err(|e| format!("Could not start download thread: {e}"))?;
    Ok(())
}

pub fn cancel(root: &Path, id: &str) -> Result<(), String> {
    let m = registry::find(id).ok_or_else(|| format!("Unknown voice model \"{id}\""))?;
    let was_active = with_map(|map| match map.get(id) {
        Some(e) if e.state.active => {
            e.cancel.store(true, Ordering::SeqCst);
            true
        }
        Some(_) => {
            map.remove(id);
            false
        }
        None => false,
    });
    if !was_active {
        for f in m.files {
            let _ = fs::remove_file(partial_path(root, m, f));
        }
    }
    // An active thread deletes its own partial on observing the flag.
    Ok(())
}

pub fn delete(root: &Path, id: &str) -> Result<(), String> {
    let Some(m) = registry::find(id) else {
        // Retired model: no longer in the registry, but its folder may still be on disk.
        if leftover_models(root).iter().any(|(l, _)| l == id) {
            return remove_dir(&model_dir(root, id), id);
        }
        return Err(format!("Unknown voice model \"{id}\""));
    };
    cancel(root, id)?;
    remove_dir(&model_dir(root, m.id), m.name)
}

fn remove_dir(dir: &Path, label: &str) -> Result<(), String> {
    match fs::remove_dir_all(dir) {
        Ok(()) => Ok(()),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(e) => Err(format!("Could not delete {label}: {e}")),
    }
}

fn set_progress(id: &str, downloaded: u64) {
    with_map(|map| {
        if let Some(e) = map.get_mut(id) {
            e.state.downloaded_bytes = downloaded;
        }
    });
}

/// Ok(true) = installed, Ok(false) = cancelled. Files are fetched one after another; a file that is already
/// complete (right size) is skipped, so a retry resumes from the first missing/short file.
fn run(root: &Path, m: &'static ModelDef, cancel: &AtomicBool) -> Result<bool, String> {
    let dir = model_dir(root, m.id);
    fs::create_dir_all(&dir).map_err(|e| format!("Could not create model folder: {e}"))?;
    let started = std::time::Instant::now();
    let mut done_bytes: u64 = 0;
    for f in m.files {
        let final_path = file_path(root, m, f);
        if fs::metadata(&final_path)
            .map(|md| md.len() == f.size_bytes)
            .unwrap_or(false)
        {
            done_bytes += f.size_bytes;
            set_progress(m.id, done_bytes);
            continue;
        }
        if !download_file(root, m, f, done_bytes, cancel)? {
            return Ok(false);
        }
        done_bytes += f.size_bytes;
        set_progress(m.id, done_bytes);
    }
    if !is_installed(root, m) {
        return Err(format!(
            "{} download finished but some files are missing; try again",
            m.name
        ));
    }
    super::transcribe::log_event(
        "voice.download.complete",
        &format!(
            "model={} files={} bytes={} elapsed_ms={}",
            m.id,
            m.files.len(),
            m.size_bytes(),
            started.elapsed().as_millis()
        ),
    );
    if let Err(e) = settings::modify(root, |s| {
        if s.active_model.is_none() {
            s.active_model = Some(m.id.to_string());
        }
        Ok(())
    }) {
        super::transcribe::log_event(
            "voice.download.settings_failed",
            &format!("model={} error={}", m.id, e),
        );
    }
    Ok(true)
}

/// One file: `.partial` + Range resume, exact size, sha256, then atomic rename. Ok(false) = cancelled.
fn download_file(
    root: &Path,
    m: &'static ModelDef,
    f: &'static ModelFile,
    base: u64,
    cancel: &AtomicBool,
) -> Result<bool, String> {
    let partial = partial_path(root, m, f);
    let mut have = fs::metadata(&partial).map(|md| md.len()).unwrap_or(0);
    if have > f.size_bytes {
        let _ = fs::remove_file(&partial);
        have = 0;
    }
    if have < f.size_bytes {
        let client = reqwest::blocking::Client::builder()
            .connect_timeout(std::time::Duration::from_secs(20))
            .timeout(None)
            .build()
            .map_err(|e| format!("HTTP client error: {e}"))?;
        let mut req = client.get(f.url);
        if have > 0 {
            req = req.header(reqwest::header::RANGE, format!("bytes={have}-"));
        }
        let mut resp = req
            .send()
            .map_err(|e| format!("Download request failed for {}: {e}", f.name))?;
        let status = resp.status();
        let mut file = if status == reqwest::StatusCode::PARTIAL_CONTENT && have > 0 {
            OpenOptions::new().append(true).open(&partial)
        } else if status.is_success() {
            have = 0; // server ignored Range: start over
            File::create(&partial)
        } else {
            return Err(format!("Download failed: HTTP {status} from {}", f.url));
        }
        .map_err(|e| format!("Could not open partial file: {e}"))?;
        let mut buf = vec![0u8; 256 * 1024];
        let mut downloaded = have;
        set_progress(m.id, base + downloaded);
        loop {
            if cancel.load(Ordering::SeqCst) {
                drop(file);
                let _ = fs::remove_file(&partial);
                return Ok(false);
            }
            let n = resp
                .read(&mut buf)
                .map_err(|e| format!("Download interrupted ({}): {e}", f.name))?;
            if n == 0 {
                break;
            }
            file.write_all(&buf[..n])
                .map_err(|e| format!("Could not write model file: {e}"))?;
            downloaded += n as u64;
            set_progress(m.id, base + downloaded);
        }
        file.flush().map_err(|e| e.to_string())?;
    }
    let size = fs::metadata(&partial).map(|md| md.len()).unwrap_or(0);
    if size != f.size_bytes {
        return Err(format!(
            "Download incomplete ({}): got {size} of {} bytes — try again to resume",
            f.name, f.size_bytes
        ));
    }
    let Some(digest) = sha256_file(&partial, cancel)? else {
        let _ = fs::remove_file(&partial);
        return Ok(false);
    };
    if digest != f.sha256 {
        let _ = fs::remove_file(&partial);
        return Err(format!(
            "Checksum mismatch for {} (expected {}, got {digest}); partial file discarded",
            f.name, f.sha256
        ));
    }
    fs::rename(&partial, file_path(root, m, f))
        .map_err(|e| format!("Could not install {}: {e}", f.name))?;
    Ok(true)
}

/// None when cancelled mid-hash.
fn sha256_file(path: &Path, cancel: &AtomicBool) -> Result<Option<String>, String> {
    let mut f =
        File::open(path).map_err(|e| format!("Could not read model for verification: {e}"))?;
    let mut h = Sha256::new();
    let mut buf = vec![0u8; 1024 * 1024];
    loop {
        if cancel.load(Ordering::SeqCst) {
            return Ok(None);
        }
        let n = f
            .read(&mut buf)
            .map_err(|e| format!("Verification read failed: {e}"))?;
        if n == 0 {
            break;
        }
        h.update(&buf[..n]);
    }
    Ok(Some(hex::encode(h.finalize())))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn installed_requires_exact_size_and_unknown_id_errors() {
        let root = settings::test_root("dl");
        let m = registry::find("whisper-turbo-q5").unwrap();
        let path = file_path(&root, m, &m.files[0]);
        assert!(!is_installed(&root, m));
        fs::create_dir_all(model_dir(&root, m.id)).unwrap();
        fs::write(&path, b"short").unwrap();
        assert!(!is_installed(&root, m));
        assert!(start(&root, "nope").is_err());
        assert!(delete(&root, "nope").is_err());
        assert!(delete(&root, "whisper-turbo-q5").is_ok());
        assert!(!path.exists());
    }

    /// Writes a file of exactly `size` bytes without allocating it all (sparse).
    fn write_sized(path: &Path, size: u64) {
        let f = File::create(path).unwrap();
        f.set_len(size).unwrap();
    }

    #[test]
    fn multi_file_model_is_installed_only_when_every_file_is_complete() {
        let root = settings::test_root("multi");
        let m = registry::find("parakeet-v3").unwrap();
        assert!(m.files.len() > 1);
        fs::create_dir_all(model_dir(&root, m.id)).unwrap();
        assert!(!is_installed(&root, m));
        // All but the last file complete: still not installed.
        for f in &m.files[..m.files.len() - 1] {
            write_sized(&file_path(&root, m, f), f.size_bytes);
            assert!(!is_installed(&root, m), "installed after only {}", f.name);
        }
        // Last file present but one byte short (an interrupted write): still not installed.
        let last = m.files.last().unwrap();
        write_sized(&file_path(&root, m, last), last.size_bytes - 1);
        assert!(!is_installed(&root, m));
        // A `.partial` of the right size is not the real file.
        fs::remove_file(file_path(&root, m, last)).unwrap();
        write_sized(&partial_path(&root, m, last), last.size_bytes);
        assert!(!is_installed(&root, m));
        // Complete set.
        write_sized(&file_path(&root, m, last), last.size_bytes);
        assert!(is_installed(&root, m));
        // Delete removes every file.
        delete(&root, m.id).unwrap();
        assert!(!is_installed(&root, m));
        assert!(!model_dir(&root, m.id).exists());
    }

    #[test]
    fn retired_model_folders_are_listed_and_removable() {
        let root = settings::test_root("leftover");
        assert!(leftover_models(&root).is_empty());
        let old = model_dir(&root, "whisper-base");
        fs::create_dir_all(&old).unwrap();
        fs::write(old.join("ggml-base.bin"), vec![0u8; 1234]).unwrap();
        fs::create_dir_all(model_dir(&root, "parakeet-v3")).unwrap();
        assert_eq!(
            leftover_models(&root),
            vec![("whisper-base".to_string(), 1234)]
        );
        // Path traversal is not a leftover and is not deletable.
        assert!(delete(&root, "../..").is_err());
        assert!(delete(&root, "").is_err());
        delete(&root, "whisper-base").unwrap();
        assert!(leftover_models(&root).is_empty());
        assert!(!old.exists());
    }

    #[test]
    fn sha256_helper_matches_known_digest() {
        let root = settings::test_root("sha");
        let p = root.join("f");
        fs::write(&p, b"abc").unwrap();
        let d = sha256_file(&p, &AtomicBool::new(false)).unwrap().unwrap();
        assert_eq!(
            d,
            "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"
        );
    }
}
