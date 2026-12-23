//! View cache: last-known screen content kept on disk so every client can paint instantly on relaunch.
//!
//! Compiled on every target (the crate already depends on aes-gcm, sha2, rand and hex everywhere, and
//! `freddai_core` is NOT available on iOS, so nothing here imports it except the non-Apple desktop adapter).
//!
//! * Bounded: 4 MiB per entry, 48 MiB and 400 entries per scope, least-recently-accessed eviction.
//! * Encrypted at rest: AES-256-GCM, random nonce per write, `scope_hash:key_hash` as associated data.
//!   The 256-bit key lives in the platform secret store (item `com.freddai.view-cache.key.v1`).
//! * Isolated: `view-cache/<scope_hash>/<key_hash>.bin`; names are truncated SHA-256 so no account,
//!   device or thread identifier appears on disk.
//! * Fully clearable: per entry, per scope, retain-list, or everything (which also deletes the key).
//!
//! Failures are never silent: every error is logged as `ev=view_cache.error op=... reason=...` and returned
//! typed; callers treat `Unavailable` and decryption failures as a cache miss. Scope, key and value
//! contents are never logged.

use aes_gcm::{
    aead::{Aead, AeadCore, KeyInit, OsRng, Payload},
    Aes256Gcm, Nonce,
};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::{
    collections::BTreeMap,
    fs,
    path::{Path, PathBuf},
    sync::{
        atomic::{AtomicU64, Ordering},
        Arc, Mutex, OnceLock,
    },
    time::{SystemTime, UNIX_EPOCH},
};
use tauri::Manager;

// ------------------------------------------------------------------ constants (one place)

/// Secret-store item holding the 256-bit cache key (hex).
pub(crate) const KEY_ITEM: &str = "com.freddai.view-cache.key.v1";
pub(crate) const DIR_NAME: &str = "view-cache";
pub(crate) const MAX_ENTRY_BYTES: usize = 4 * 1024 * 1024;
pub(crate) const MAX_SCOPE_BYTES: u64 = 48 * 1024 * 1024;
pub(crate) const MAX_SCOPE_ENTRIES: usize = 400;
/// Skip the access-time rewrite (a whole-index write) when the entry was touched this recently.
const TOUCH_MIN_INTERVAL_MS: u64 = 60_000;
const INDEX_FILE: &str = "index.json";
const NONCE_LEN: usize = 12;
const HASH_HEX_LEN: usize = 32;

// ------------------------------------------------------------------ errors

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum CacheError {
    /// The key cannot be read or created (e.g. device locked before first unlock). Treat as a miss.
    Unavailable {
        reason: String,
    },
    /// A single value exceeds the per-entry limit; nothing was written.
    TooLarge {
        bytes: usize,
        max: usize,
    },
    /// Empty scope or key.
    Invalid {
        reason: String,
    },
    Io {
        reason: String,
    },
}

impl std::fmt::Display for CacheError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            CacheError::Unavailable { reason } => write!(f, "view cache unavailable: {reason}"),
            CacheError::TooLarge { bytes, max } => {
                write!(f, "view cache entry too large: {bytes} > {max} bytes")
            }
            CacheError::Invalid { reason } => write!(f, "view cache invalid request: {reason}"),
            CacheError::Io { reason } => write!(f, "view cache io: {reason}"),
        }
    }
}

fn io_err(e: impl std::fmt::Display) -> CacheError {
    CacheError::Io {
        reason: e.to_string(),
    }
}

fn log_error(op: &str, err: &CacheError) {
    let (kind, reason) = match err {
        CacheError::Unavailable { reason } => ("unavailable", reason.clone()),
        CacheError::TooLarge { bytes, max } => ("too_large", format!("{bytes}>{max}")),
        CacheError::Invalid { reason } => ("invalid", reason.clone()),
        CacheError::Io { reason } => ("io", reason.clone()),
    };
    eprintln!(
        "ev=view_cache.error op={op} kind={kind} reason={:?}",
        reason.replace('\n', " ")
    );
}

// ------------------------------------------------------------------ key store abstraction

/// Where the 256-bit cache key lives. Platform adapters below; tests use an in-memory one.
pub(crate) trait KeyStore: Send + Sync {
    fn load(&self) -> Result<Option<Vec<u8>>, String>;
    fn store(&self, key: &[u8]) -> Result<(), String>;
    /// Idempotent.
    fn remove(&self) -> Result<(), String>;
}

/// macOS and iOS: generic-password Keychain item. Refuses in cargo test binaries (see AGENTS.md).
#[cfg(any(target_os = "macos", target_os = "ios"))]
struct KeychainKeyStore;

#[cfg(any(target_os = "macos", target_os = "ios"))]
impl KeychainKeyStore {
    fn guard() -> Result<(), String> {
        #[cfg(target_os = "macos")]
        if let Some(reason) = freddai_core::google::store::real_keychain_block_reason() {
            return Err(format!("Keychain access blocked: {reason}"));
        }
        Ok(())
    }
}

#[cfg(any(target_os = "macos", target_os = "ios"))]
impl KeyStore for KeychainKeyStore {
    fn load(&self) -> Result<Option<Vec<u8>>, String> {
        Self::guard()?;
        match security_framework::passwords::get_generic_password(KEY_ITEM, "key") {
            Ok(bytes) => Ok(Some(bytes)),
            // errSecItemNotFound
            Err(e) if e.code() == -25300 => Ok(None),
            Err(e) => Err(format!("Keychain read failed ({})", e.code())),
        }
    }
    fn store(&self, key: &[u8]) -> Result<(), String> {
        Self::guard()?;
        security_framework::passwords::set_generic_password(KEY_ITEM, "key", key)
            .map_err(|e| format!("Keychain write failed ({})", e.code()))
    }
    fn remove(&self) -> Result<(), String> {
        Self::guard()?;
        match security_framework::passwords::delete_generic_password(KEY_ITEM, "key") {
            Ok(()) => Ok(()),
            Err(e) if e.code() == -25300 => Ok(()),
            Err(e) => Err(format!("Keychain delete failed ({})", e.code())),
        }
    }
}

/// Windows / Linux desktop: the existing `freddai_core` secret store (owner-only file).
#[cfg(not(any(target_os = "macos", target_os = "ios", target_os = "android")))]
struct CoreSecretKeyStore(Arc<dyn freddai_core::google::store::SecretStore>);

#[cfg(not(any(target_os = "macos", target_os = "ios", target_os = "android")))]
impl KeyStore for CoreSecretKeyStore {
    fn load(&self) -> Result<Option<Vec<u8>>, String> {
        match self.0.get(KEY_ITEM)? {
            Some(hex_key) => Ok(Some(hex::decode(hex_key).map_err(|e| e.to_string())?)),
            None => Ok(None),
        }
    }
    fn store(&self, key: &[u8]) -> Result<(), String> {
        self.0.set(KEY_ITEM, &hex::encode(key))
    }
    fn remove(&self) -> Result<(), String> {
        self.0.delete(KEY_ITEM)
    }
}

/// Android has no secret-store bridge for this yet: every call reports Unavailable (a miss).
#[cfg(target_os = "android")]
struct UnsupportedKeyStore;

#[cfg(target_os = "android")]
impl KeyStore for UnsupportedKeyStore {
    fn load(&self) -> Result<Option<Vec<u8>>, String> {
        Err("no secret store on this platform".into())
    }
    fn store(&self, _: &[u8]) -> Result<(), String> {
        Err("no secret store on this platform".into())
    }
    fn remove(&self) -> Result<(), String> {
        Err("no secret store on this platform".into())
    }
}

#[cfg_attr(test, allow(dead_code))]
fn platform_key_store(root: &Path) -> Arc<dyn KeyStore> {
    #[cfg(any(target_os = "macos", target_os = "ios"))]
    {
        let _ = root;
        Arc::new(KeychainKeyStore)
    }
    #[cfg(target_os = "android")]
    {
        let _ = root;
        Arc::new(UnsupportedKeyStore)
    }
    #[cfg(not(any(target_os = "macos", target_os = "ios", target_os = "android")))]
    {
        Arc::new(CoreSecretKeyStore(
            freddai_core::google::store::default_secret_store(root),
        ))
    }
}

// ------------------------------------------------------------------ index

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
struct IndexEntry {
    bytes: u64,
    last_access_ms: u64,
    written_ms: u64,
}

#[derive(Debug, Default, Serialize, Deserialize)]
struct Index {
    entries: BTreeMap<String, IndexEntry>,
}

#[derive(Debug, Clone, Copy, Serialize, PartialEq, Eq)]
pub struct Stats {
    pub entries: usize,
    pub bytes: u64,
}

fn hash(domain: &str, value: &str) -> String {
    let mut h = Sha256::new();
    h.update(domain.as_bytes());
    h.update([0u8]);
    h.update(value.as_bytes());
    hex::encode(h.finalize())[..HASH_HEX_LEN].to_string()
}

fn scope_hash(scope: &str) -> String {
    hash("freddai.view-cache.scope", scope)
}

fn key_hash(key: &str) -> String {
    hash("freddai.view-cache.key", key)
}

/// Strictly increasing millisecond clock so LRU order is total even for same-millisecond calls.
fn now_ms() -> u64 {
    static LAST: AtomicU64 = AtomicU64::new(0);
    let wall = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64;
    let mut prev = LAST.load(Ordering::SeqCst);
    loop {
        let next = wall.max(prev + 1);
        match LAST.compare_exchange(prev, next, Ordering::SeqCst, Ordering::SeqCst) {
            Ok(_) => return next,
            Err(actual) => prev = actual,
        }
    }
}

fn write_atomic(path: &Path, bytes: &[u8]) -> Result<(), CacheError> {
    let mut tmp = path.as_os_str().to_owned();
    tmp.push(".tmp");
    let tmp = PathBuf::from(tmp);
    let result = fs::write(&tmp, bytes).and_then(|_| fs::rename(&tmp, path));
    if let Err(e) = result {
        let _ = fs::remove_file(&tmp);
        return Err(io_err(e));
    }
    Ok(())
}

// ------------------------------------------------------------------ the cache

struct Inner {
    key: Option<[u8; 32]>,
    /// Scope hashes whose directory was reconciled against its index in this process.
    reconciled: std::collections::HashSet<String>,
}

pub(crate) struct ViewCache {
    dir: PathBuf,
    keys: Arc<dyn KeyStore>,
    /// Serialises every operation (file + index consistency) and caches the key in memory.
    inner: Mutex<Inner>,
    /// A read refreshes the entry's last-access time only when it is older than this.
    touch_min_ms: u64,
}

impl ViewCache {
    pub(crate) fn new(root: &Path, keys: Arc<dyn KeyStore>) -> Self {
        ViewCache {
            dir: root.join(DIR_NAME),
            keys,
            inner: Mutex::new(Inner {
                key: None,
                reconciled: Default::default(),
            }),
            touch_min_ms: TOUCH_MIN_INTERVAL_MS,
        }
    }

    fn guard(&self) -> std::sync::MutexGuard<'_, Inner> {
        self.inner.lock().unwrap_or_else(|e| e.into_inner())
    }

    fn unavailable(reason: impl std::fmt::Display) -> CacheError {
        CacheError::Unavailable {
            reason: reason.to_string(),
        }
    }

    /// Reads (and with `create`, generates) the key. A corrupt stored key is replaced when `create`.
    fn cipher(&self, inner: &mut Inner, create: bool) -> Result<Option<Aes256Gcm>, CacheError> {
        if inner.key.is_none() {
            let stored = self.keys.load().map_err(Self::unavailable)?;
            let parsed = stored.and_then(|b| <[u8; 32]>::try_from(b.as_slice()).ok());
            inner.key = match parsed {
                Some(k) => Some(k),
                None if create => {
                    let k: [u8; 32] = Aes256Gcm::generate_key(OsRng).into();
                    self.keys.store(&k).map_err(Self::unavailable)?;
                    Some(k)
                }
                None => None,
            };
        }
        Ok(inner
            .key
            .as_ref()
            .map(|k| Aes256Gcm::new_from_slice(k).expect("32-byte key")))
    }

    fn scope_dir(&self, scope: &str) -> PathBuf {
        self.dir.join(scope_hash(scope))
    }

    /// Loads the scope index. The first load per scope per process (`reconcile`) also reconciles the
    /// directory: unindexed `.bin` files (a crash between blob and index write) and stray `.tmp` files are
    /// deleted, and entries whose file is gone are dropped.
    fn load_index(dir: &Path, reconcile: bool) -> Index {
        if let Ok(text) = fs::read_to_string(dir.join(INDEX_FILE)) {
            if let Ok(mut index) = serde_json::from_str::<Index>(&text) {
                let before = index.entries.len();
                index
                    .entries
                    .retain(|k, _| dir.join(format!("{k}.bin")).is_file());
                if reconcile {
                    let mut removed = 0usize;
                    if let Ok(read) = fs::read_dir(dir) {
                        for item in read.flatten() {
                            if !item.file_type().map(|t| t.is_file()).unwrap_or(false) {
                                continue;
                            }
                            let name = item.file_name().to_string_lossy().to_string();
                            let orphan = name.ends_with(".tmp")
                                || name
                                    .strip_suffix(".bin")
                                    .is_some_and(|stem| !index.entries.contains_key(stem));
                            if orphan && fs::remove_file(item.path()).is_ok() {
                                removed += 1;
                            }
                        }
                    }
                    let dropped = before - index.entries.len();
                    if removed + dropped > 0 {
                        eprintln!(
                            "ev=view_cache.reconcile orphans_removed={removed} entries_dropped={dropped}"
                        );
                    }
                    if dropped > 0 {
                        let _ = Self::save_index(dir, &index);
                    }
                }
                return index;
            }
        }
        // Missing or corrupt index: rebuild from the files so bounds still hold.
        let mut index = Index::default();
        if let Ok(read) = fs::read_dir(dir) {
            for item in read.flatten() {
                let path = item.path();
                let name = item.file_name().to_string_lossy().to_string();
                if name.ends_with(".tmp") {
                    let _ = fs::remove_file(&path);
                } else if let Some(stem) = name.strip_suffix(".bin") {
                    let meta = item.metadata().ok();
                    let ms = meta
                        .as_ref()
                        .and_then(|m| m.modified().ok())
                        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
                        .map(|d| d.as_millis() as u64)
                        .unwrap_or(0);
                    index.entries.insert(
                        stem.to_string(),
                        IndexEntry {
                            bytes: meta.map(|m| m.len()).unwrap_or(0),
                            last_access_ms: ms,
                            written_ms: ms,
                        },
                    );
                }
            }
        }
        index
    }

    /// `load_index`, reconciling the first time this process sees the scope.
    fn index_for(inner: &mut Inner, sh: &str, dir: &Path) -> Index {
        let first = inner.reconciled.insert(sh.to_string());
        Self::load_index(dir, first)
    }

    fn save_index(dir: &Path, index: &Index) -> Result<(), CacheError> {
        let bytes = serde_json::to_vec(index).map_err(io_err)?;
        write_atomic(&dir.join(INDEX_FILE), &bytes)
    }

    fn aad(scope_h: &str, key_h: &str) -> Vec<u8> {
        format!("{scope_h}:{key_h}").into_bytes()
    }

    pub(crate) fn get(&self, scope: &str, key: &str) -> Result<Option<String>, CacheError> {
        check(scope, key)?;
        let mut inner = self.guard();
        let Some(cipher) = self.cipher(&mut inner, false)? else {
            return Ok(None);
        };
        let (sh, kh) = (scope_hash(scope), key_hash(key));
        let dir = self.dir.join(&sh);
        let path = dir.join(format!("{kh}.bin"));
        let blob = match fs::read(&path) {
            Ok(b) => b,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(None),
            Err(e) => return Err(io_err(e)),
        };
        let plain = if blob.len() > NONCE_LEN {
            let (nonce, ct) = blob.split_at(NONCE_LEN);
            cipher
                .decrypt(
                    Nonce::from_slice(nonce),
                    Payload {
                        msg: ct,
                        aad: &Self::aad(&sh, &kh),
                    },
                )
                .ok()
                .and_then(|p| String::from_utf8(p).ok())
        } else {
            None
        };
        let Some(plain) = plain else {
            // Key rotated or file corrupt: drop the entry and report a miss.
            eprintln!("ev=view_cache.drop reason=decrypt_failed scope_hash={sh}");
            let _ = fs::remove_file(&path);
            let mut index = Self::index_for(&mut inner, &sh, &dir);
            index.entries.remove(&kh);
            let _ = Self::save_index(&dir, &index);
            return Ok(None);
        };
        // Best effort: a failed access-time write must not turn a hit into an error.
        let mut index = Self::index_for(&mut inner, &sh, &dir);
        if let Some(entry) = index.entries.get_mut(&kh) {
            let now = now_ms();
            if now.saturating_sub(entry.last_access_ms) >= self.touch_min_ms {
                entry.last_access_ms = now;
                if let Err(e) = Self::save_index(&dir, &index) {
                    log_error("touch", &e);
                }
            }
        }
        Ok(Some(plain))
    }

    pub(crate) fn put(&self, scope: &str, key: &str, value: &str) -> Result<(), CacheError> {
        check(scope, key)?;
        if value.len() > MAX_ENTRY_BYTES {
            return Err(CacheError::TooLarge {
                bytes: value.len(),
                max: MAX_ENTRY_BYTES,
            });
        }
        let mut inner = self.guard();
        let cipher = self
            .cipher(&mut inner, true)?
            .ok_or_else(|| Self::unavailable("no key"))?;
        let (sh, kh) = (scope_hash(scope), key_hash(key));
        let dir = self.dir.join(&sh);
        fs::create_dir_all(&dir).map_err(io_err)?;
        protect_dir(&self.dir);
        let nonce = Aes256Gcm::generate_nonce(&mut OsRng);
        let ct = cipher
            .encrypt(
                &nonce,
                Payload {
                    msg: value.as_bytes(),
                    aad: &Self::aad(&sh, &kh),
                },
            )
            .map_err(|_| io_err("encrypt failed"))?;
        let mut blob = Vec::with_capacity(NONCE_LEN + ct.len());
        blob.extend_from_slice(&nonce);
        blob.extend_from_slice(&ct);
        // Load (and on first sight reconcile) the index BEFORE the blob exists, so it is not an orphan.
        let mut index = Self::index_for(&mut inner, &sh, &dir);
        write_atomic(&dir.join(format!("{kh}.bin")), &blob)?;
        let now = now_ms();
        index.entries.insert(
            kh,
            IndexEntry {
                bytes: blob.len() as u64,
                last_access_ms: now,
                written_ms: now,
            },
        );
        let before = index.entries.len();
        let mut total: u64 = index.entries.values().map(|e| e.bytes).sum();
        let mut evicted_bytes = 0u64;
        let mut evicted = 0usize;
        while index.entries.len() > MAX_SCOPE_ENTRIES || total > MAX_SCOPE_BYTES {
            let Some(oldest) = index
                .entries
                .iter()
                .min_by_key(|(_, e)| e.last_access_ms)
                .map(|(k, _)| k.clone())
            else {
                break;
            };
            if let Some(e) = index.entries.remove(&oldest) {
                total -= e.bytes;
                evicted_bytes += e.bytes;
                evicted += 1;
            }
            let _ = fs::remove_file(dir.join(format!("{oldest}.bin")));
        }
        if evicted > 0 {
            eprintln!(
                "ev=view_cache.evict scope_hash={sh} entries={evicted} bytes={evicted_bytes} before={before}"
            );
        }
        Self::save_index(&dir, &index)
    }

    pub(crate) fn remove(&self, scope: &str, key: &str) -> Result<(), CacheError> {
        check(scope, key)?;
        let mut inner = self.guard();
        let (sh, kh) = (scope_hash(scope), key_hash(key));
        let dir = self.dir.join(&sh);
        if !dir.is_dir() {
            return Ok(());
        }
        match fs::remove_file(dir.join(format!("{kh}.bin"))) {
            Ok(()) => {}
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
            Err(e) => return Err(io_err(e)),
        }
        let mut index = Self::index_for(&mut inner, &sh, &dir);
        index.entries.remove(&kh);
        Self::save_index(&dir, &index)
    }

    pub(crate) fn clear_scope(&self, scope: &str) -> Result<(), CacheError> {
        check_scope(scope)?;
        let mut inner = self.guard();
        inner.reconciled.remove(&scope_hash(scope));
        remove_dir(&self.scope_dir(scope))
    }

    /// Deletes every scope and the cache key.
    pub(crate) fn clear_all(&self) -> Result<(), CacheError> {
        let mut inner = self.guard();
        remove_dir(&self.dir)?;
        inner.key = None;
        inner.reconciled.clear();
        self.keys.remove().map_err(Self::unavailable)
    }

    /// Deletes every scope directory not in `keep`.
    pub(crate) fn retain_scopes(&self, keep: &[String]) -> Result<(), CacheError> {
        let mut inner = self.guard();
        inner.reconciled.clear();
        let keep: std::collections::HashSet<String> = keep.iter().map(|s| scope_hash(s)).collect();
        let read = match fs::read_dir(&self.dir) {
            Ok(r) => r,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(()),
            Err(e) => return Err(io_err(e)),
        };
        for item in read.flatten() {
            let name = item.file_name().to_string_lossy().to_string();
            if keep.contains(&name) {
                continue;
            }
            let path = item.path();
            if path.is_dir() {
                remove_dir(&path)?;
            } else {
                let _ = fs::remove_file(&path);
            }
        }
        Ok(())
    }

    pub(crate) fn stats(&self, scope: &str) -> Result<Stats, CacheError> {
        check_scope(scope)?;
        let mut inner = self.guard();
        let dir = self.scope_dir(scope);
        if !dir.is_dir() {
            return Ok(Stats {
                entries: 0,
                bytes: 0,
            });
        }
        let index = Self::index_for(&mut inner, &scope_hash(scope), &dir);
        Ok(Stats {
            entries: index.entries.len(),
            bytes: index.entries.values().map(|e| e.bytes).sum(),
        })
    }
}

fn check_scope(scope: &str) -> Result<(), CacheError> {
    if scope.is_empty() {
        return Err(CacheError::Invalid {
            reason: "empty scope".into(),
        });
    }
    Ok(())
}

fn check(scope: &str, key: &str) -> Result<(), CacheError> {
    check_scope(scope)?;
    if key.is_empty() {
        return Err(CacheError::Invalid {
            reason: "empty key".into(),
        });
    }
    Ok(())
}

fn remove_dir(dir: &Path) -> Result<(), CacheError> {
    match fs::remove_dir_all(dir) {
        Ok(()) => Ok(()),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(e) => Err(io_err(e)),
    }
}

/// iOS: keep the cache out of iCloud/iTunes backups (`com.apple.MobileBackup` = 1). Best effort.
/// File protection class: not settable from Rust without objc bindings (see report); iOS app files
/// default to CompleteUntilFirstUserAuthentication and the contents are AEAD-encrypted regardless.
fn protect_dir(dir: &Path) {
    #[cfg(target_os = "ios")]
    {
        use std::os::unix::ffi::OsStrExt;
        let Ok(path) = std::ffi::CString::new(dir.as_os_str().as_bytes()) else {
            return;
        };
        let name = b"com.apple.MobileBackup\0";
        let value = [1u8];
        // SAFETY: valid NUL-terminated strings and a 1-byte buffer; result only logged.
        let rc = unsafe {
            libc::setxattr(
                path.as_ptr(),
                name.as_ptr().cast(),
                value.as_ptr().cast(),
                1,
                0,
                0,
            )
        };
        if rc != 0 {
            eprintln!("ev=view_cache.error op=backup_exclude kind=io reason=\"setxattr failed\"");
        }
    }
    #[cfg(not(target_os = "ios"))]
    let _ = dir;
}

// ------------------------------------------------------------------ Tauri glue

static CACHE: OnceLock<Arc<ViewCache>> = OnceLock::new();

fn cache_for(app: &tauri::AppHandle) -> Result<Arc<ViewCache>, CacheError> {
    if let Some(c) = CACHE.get() {
        return Ok(c.clone());
    }
    #[cfg(not(any(target_os = "ios", target_os = "android")))]
    let override_root = std::env::var_os("FREDDAI_ROOT")
        .filter(|d| !d.is_empty())
        .map(PathBuf::from);
    #[cfg(any(target_os = "ios", target_os = "android"))]
    let override_root: Option<PathBuf> = None;
    let root = match override_root {
        Some(r) => r,
        None => app.path().app_data_dir().map_err(io_err)?,
    };
    let cache = Arc::new(ViewCache::new(&root, platform_key_store(&root)));
    Ok(CACHE.get_or_init(|| cache).clone())
}

async fn run<T: Send + 'static>(
    app: tauri::AppHandle,
    op: &'static str,
    work: impl FnOnce(&ViewCache) -> Result<T, CacheError> + Send + 'static,
) -> Result<T, CacheError> {
    let result = tauri::async_runtime::spawn_blocking(move || {
        let cache = cache_for(&app)?;
        work(&cache)
    })
    .await
    .map_err(io_err)
    .and_then(|r| r);
    if let Err(e) = &result {
        log_error(op, e);
    }
    result
}

#[tauri::command]
pub(crate) async fn view_cache_get(
    app: tauri::AppHandle,
    scope: String,
    key: String,
) -> Result<Option<String>, CacheError> {
    run(app, "get", move |c| c.get(&scope, &key)).await
}

#[tauri::command]
pub(crate) async fn view_cache_put(
    app: tauri::AppHandle,
    scope: String,
    key: String,
    value: String,
) -> Result<(), CacheError> {
    run(app, "put", move |c| c.put(&scope, &key, &value)).await
}

#[tauri::command]
pub(crate) async fn view_cache_remove(
    app: tauri::AppHandle,
    scope: String,
    key: String,
) -> Result<(), CacheError> {
    run(app, "remove", move |c| c.remove(&scope, &key)).await
}

#[tauri::command]
pub(crate) async fn view_cache_clear_scope(
    app: tauri::AppHandle,
    scope: String,
) -> Result<(), CacheError> {
    run(app, "clear_scope", move |c| c.clear_scope(&scope)).await
}

#[tauri::command]
pub(crate) async fn view_cache_clear_all(app: tauri::AppHandle) -> Result<(), CacheError> {
    run(app, "clear_all", |c| c.clear_all()).await
}

#[tauri::command]
pub(crate) async fn view_cache_retain_scopes(
    app: tauri::AppHandle,
    keep: Vec<String>,
) -> Result<(), CacheError> {
    run(app, "retain_scopes", move |c| c.retain_scopes(&keep)).await
}

#[tauri::command]
pub(crate) async fn view_cache_stats(
    app: tauri::AppHandle,
    scope: String,
) -> Result<Stats, CacheError> {
    run(app, "stats", move |c| c.stats(&scope)).await
}

// ------------------------------------------------------------------ tests

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::AtomicBool;

    #[derive(Default)]
    struct MemKeys {
        key: Mutex<Option<Vec<u8>>>,
        fail: AtomicBool,
    }
    impl KeyStore for MemKeys {
        fn load(&self) -> Result<Option<Vec<u8>>, String> {
            if self.fail.load(Ordering::SeqCst) {
                return Err("device locked".into());
            }
            Ok(self.key.lock().unwrap().clone())
        }
        fn store(&self, key: &[u8]) -> Result<(), String> {
            if self.fail.load(Ordering::SeqCst) {
                return Err("device locked".into());
            }
            *self.key.lock().unwrap() = Some(key.to_vec());
            Ok(())
        }
        fn remove(&self) -> Result<(), String> {
            *self.key.lock().unwrap() = None;
            Ok(())
        }
    }

    fn temp_root(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "freddai-view-cache-test-{name}-{}-{}",
            std::process::id(),
            now_ms()
        ));
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    fn make(name: &str) -> (ViewCache, Arc<MemKeys>, PathBuf) {
        let root = temp_root(name);
        let keys = Arc::new(MemKeys::default());
        let mut cache = ViewCache::new(&root, keys.clone());
        cache.touch_min_ms = 0; // LRU tests need every read to refresh recency
        (cache, keys, root)
    }

    fn all_files(dir: &Path) -> Vec<PathBuf> {
        let mut out = vec![];
        if let Ok(read) = fs::read_dir(dir) {
            for e in read.flatten() {
                let p = e.path();
                if p.is_dir() {
                    out.extend(all_files(&p));
                } else {
                    out.push(p);
                }
            }
        }
        out
    }

    #[test]
    fn round_trip_and_miss() {
        let (c, _, _) = make("rt");
        assert_eq!(c.get("s", "k").unwrap(), None);
        c.put("s", "k", "hello \u{1F600}").unwrap();
        assert_eq!(c.get("s", "k").unwrap().as_deref(), Some("hello \u{1F600}"));
        c.put("s", "k", "second").unwrap();
        assert_eq!(c.get("s", "k").unwrap().as_deref(), Some("second"));
        c.remove("s", "k").unwrap();
        assert_eq!(c.get("s", "k").unwrap(), None);
        assert!(matches!(c.get("", "k"), Err(CacheError::Invalid { .. })));
        assert!(matches!(
            c.put("s", "", "x"),
            Err(CacheError::Invalid { .. })
        ));
    }

    #[test]
    fn scopes_are_isolated() {
        let (c, _, _) = make("iso");
        c.put("acct-a", "list", "A").unwrap();
        c.put("acct-b", "list", "B").unwrap();
        assert_eq!(c.get("acct-a", "list").unwrap().as_deref(), Some("A"));
        assert_eq!(c.get("acct-b", "list").unwrap().as_deref(), Some("B"));
        c.clear_scope("acct-a").unwrap();
        assert_eq!(c.get("acct-a", "list").unwrap(), None);
        assert_eq!(c.get("acct-b", "list").unwrap().as_deref(), Some("B"));
    }

    #[test]
    fn disk_holds_only_ciphertext_and_hashed_names() {
        let (c, _, root) = make("cipher");
        let secret = "TOP-SECRET-PLAINTEXT-123";
        c.put("scope-name-xyz", "thread:key-abc", secret).unwrap();
        let files = all_files(&root);
        assert!(files
            .iter()
            .any(|f| f.extension().is_some_and(|e| e == "bin")));
        for f in files {
            let path = f.to_string_lossy().to_string();
            assert!(!path.contains("scope-name-xyz") && !path.contains("key-abc"));
            let data = fs::read(&f).unwrap();
            for needle in [secret, "scope-name-xyz", "key-abc"] {
                assert!(
                    !data.windows(needle.len()).any(|w| w == needle.as_bytes()),
                    "{} leaks {needle}",
                    f.display()
                );
            }
        }
    }

    #[test]
    fn wrong_key_is_a_miss_and_entry_is_deleted() {
        let (c, keys, root) = make("wrongkey");
        c.put("s", "k", "v").unwrap();
        assert_eq!(
            all_files(&root)
                .iter()
                .filter(|f| f.extension().is_some_and(|e| e == "bin"))
                .count(),
            1
        );
        // Rotate the key behind the cache's back, and use a fresh instance so nothing is cached in memory.
        *keys.key.lock().unwrap() = Some(vec![7u8; 32]);
        let c2 = ViewCache::new(&root, keys.clone());
        assert_eq!(c2.get("s", "k").unwrap(), None);
        assert_eq!(
            all_files(&root)
                .iter()
                .filter(|f| f.extension().is_some_and(|e| e == "bin"))
                .count(),
            0
        );
        assert_eq!(c2.stats("s").unwrap().entries, 0);
    }

    #[test]
    fn swapped_file_fails_authentication() {
        // Associated data binds ciphertext to its scope and key: copying a blob elsewhere is a miss.
        let (c, _, root) = make("aad");
        c.put("s", "a", "value-a").unwrap();
        let src = root
            .join(DIR_NAME)
            .join(scope_hash("s"))
            .join(format!("{}.bin", key_hash("a")));
        let dst = root
            .join(DIR_NAME)
            .join(scope_hash("s"))
            .join(format!("{}.bin", key_hash("b")));
        fs::copy(&src, &dst).unwrap();
        assert_eq!(c.get("s", "b").unwrap(), None);
        assert_eq!(c.get("s", "a").unwrap().as_deref(), Some("value-a"));
    }

    #[test]
    fn per_entry_limit_rejects_without_writing() {
        let (c, _, root) = make("limit");
        let big = "x".repeat(MAX_ENTRY_BYTES + 1);
        assert!(matches!(
            c.put("s", "k", &big),
            Err(CacheError::TooLarge { .. })
        ));
        assert!(all_files(&root).is_empty());
        c.put("s", "k", &"x".repeat(MAX_ENTRY_BYTES)).unwrap();
        assert!(c.get("s", "k").unwrap().is_some());
    }

    #[test]
    fn evicts_least_recently_accessed_by_entry_count() {
        let (c, _, _) = make("lru-count");
        for i in 0..MAX_SCOPE_ENTRIES {
            c.put("s", &format!("k{i}"), "v").unwrap();
        }
        // Refresh k0 so k1 is now the oldest.
        assert!(c.get("s", "k0").unwrap().is_some());
        c.put("s", "new", "v").unwrap();
        assert_eq!(c.stats("s").unwrap().entries, MAX_SCOPE_ENTRIES);
        assert!(c.get("s", "k0").unwrap().is_some());
        assert_eq!(c.get("s", "k1").unwrap(), None);
        assert!(c.get("s", "new").unwrap().is_some());
    }

    #[test]
    fn evicts_by_bytes_with_recency() {
        let (c, _, _) = make("lru-bytes");
        let chunk = "y".repeat(MAX_ENTRY_BYTES - 64);
        // 12 chunks of ~4 MiB = the 48 MiB bound; the 13th must evict.
        for i in 0..12 {
            c.put("s", &format!("k{i}"), &chunk).unwrap();
        }
        let before = c.stats("s").unwrap();
        assert!(before.bytes <= MAX_SCOPE_BYTES);
        assert!(c.get("s", "k0").unwrap().is_some()); // refresh k0
        c.put("s", "k12", &chunk).unwrap();
        let after = c.stats("s").unwrap();
        assert!(after.bytes <= MAX_SCOPE_BYTES);
        assert!(after.entries < 13);
        assert!(c.get("s", "k0").unwrap().is_some());
        assert_eq!(c.get("s", "k1").unwrap(), None);
        assert!(c.get("s", "k12").unwrap().is_some());
    }

    #[test]
    fn clear_all_removes_files_and_key() {
        let (c, keys, root) = make("clear-all");
        c.put("a", "k", "v").unwrap();
        c.put("b", "k", "v").unwrap();
        assert!(keys.key.lock().unwrap().is_some());
        c.clear_all().unwrap();
        assert!(all_files(&root).is_empty());
        assert!(!root.join(DIR_NAME).exists());
        assert!(keys.key.lock().unwrap().is_none());
        assert_eq!(c.get("a", "k").unwrap(), None);
        // Usable again with a brand new key.
        c.put("a", "k", "v2").unwrap();
        assert_eq!(c.get("a", "k").unwrap().as_deref(), Some("v2"));
    }

    #[test]
    fn retain_scopes_deletes_the_rest() {
        let (c, _, _) = make("retain");
        for s in ["a", "b", "c"] {
            c.put(s, "k", s).unwrap();
        }
        c.retain_scopes(&["a".to_string(), "c".to_string()])
            .unwrap();
        assert!(c.get("a", "k").unwrap().is_some());
        assert_eq!(c.get("b", "k").unwrap(), None);
        assert!(c.get("c", "k").unwrap().is_some());
        c.retain_scopes(&[]).unwrap();
        assert_eq!(c.get("a", "k").unwrap(), None);
    }

    #[test]
    fn unavailable_key_store_is_a_typed_error() {
        let (c, keys, root) = make("unavail");
        keys.fail.store(true, Ordering::SeqCst);
        assert!(matches!(
            c.get("s", "k"),
            Err(CacheError::Unavailable { .. })
        ));
        assert!(matches!(
            c.put("s", "k", "v"),
            Err(CacheError::Unavailable { .. })
        ));
        assert!(
            all_files(&root).is_empty(),
            "nothing may be written without a key"
        );
        keys.fail.store(false, Ordering::SeqCst);
        c.put("s", "k", "v").unwrap();
        assert!(c.get("s", "k").unwrap().is_some());
    }

    #[test]
    fn failed_write_leaves_no_partial_file() {
        let (c, _, root) = make("atomic");
        c.put("s", "k", "v").unwrap();
        let dir = root.join(DIR_NAME).join(scope_hash("s"));
        let target = dir.join(format!("{}.bin", key_hash("blocked")));
        fs::create_dir(&target).unwrap(); // rename onto a directory fails
        assert!(c.put("s", "blocked", "v").is_err());
        assert!(!all_files(&root)
            .iter()
            .any(|f| f.to_string_lossy().ends_with(".tmp")));
        assert_eq!(c.get("s", "k").unwrap().as_deref(), Some("v"));
    }

    #[test]
    fn corrupt_index_is_rebuilt() {
        let (c, _, root) = make("index");
        c.put("s", "k", "v").unwrap();
        let idx = root.join(DIR_NAME).join(scope_hash("s")).join(INDEX_FILE);
        fs::write(&idx, b"{not json").unwrap();
        assert_eq!(c.stats("s").unwrap().entries, 1);
        assert_eq!(c.get("s", "k").unwrap().as_deref(), Some("v"));
    }

    fn scope_dir_of(root: &Path, scope: &str) -> PathBuf {
        root.join(DIR_NAME).join(scope_hash(scope))
    }

    fn read_index(dir: &Path) -> Index {
        serde_json::from_str(&fs::read_to_string(dir.join(INDEX_FILE)).unwrap()).unwrap()
    }

    #[test]
    fn reconcile_removes_orphans_and_drops_missing_once_per_process() {
        let (c, keys, root) = make("reconcile");
        c.put("s", "k", "v").unwrap();
        c.put("s", "gone", "v").unwrap();
        let dir = scope_dir_of(&root, "s");
        let orphan = dir.join("deadbeefdeadbeefdeadbeefdeadbeef.bin");
        let stray = dir.join(format!("{}.bin.tmp", key_hash("k")));
        fs::write(&orphan, b"orphan").unwrap();
        fs::write(&stray, b"tmp").unwrap();
        fs::remove_file(dir.join(format!("{}.bin", key_hash("gone")))).unwrap();

        // Fresh instance = new process: first touch of the scope reconciles.
        let c2 = ViewCache::new(&root, keys.clone());
        assert_eq!(c2.stats("s").unwrap().entries, 1);
        assert!(!orphan.exists() && !stray.exists());
        assert_eq!(read_index(&dir).entries.len(), 1);
        assert_eq!(c2.get("s", "k").unwrap().as_deref(), Some("v"));

        // Once per scope per process: a later orphan is not scanned for on normal reads.
        let later = dir.join("cafebabecafebabecafebabecafebabe.bin");
        fs::write(&later, b"x").unwrap();
        assert_eq!(c2.stats("s").unwrap().entries, 1);
        assert!(later.exists());
    }

    #[test]
    fn get_skips_index_write_when_recently_accessed() {
        let (mut c, _, root) = make("touch-skip");
        c.touch_min_ms = TOUCH_MIN_INTERVAL_MS;
        c.put("s", "k", "v").unwrap();
        let dir = scope_dir_of(&root, "s");
        let kh = key_hash("k");
        let put_access = read_index(&dir).entries[&kh].last_access_ms;
        assert_eq!(c.get("s", "k").unwrap().as_deref(), Some("v"));
        assert_eq!(read_index(&dir).entries[&kh].last_access_ms, put_access);
        // An old entry does get refreshed.
        let mut idx = read_index(&dir);
        idx.entries.get_mut(&kh).unwrap().last_access_ms = 1;
        fs::write(dir.join(INDEX_FILE), serde_json::to_vec(&idx).unwrap()).unwrap();
        assert_eq!(c.get("s", "k").unwrap().as_deref(), Some("v"));
        assert!(read_index(&dir).entries[&kh].last_access_ms > put_access - 1);
    }

    #[test]
    fn failed_touch_write_still_returns_the_value() {
        let (mut c, _, root) = make("touch-fail");
        c.touch_min_ms = TOUCH_MIN_INTERVAL_MS;
        c.put("s", "k", "v").unwrap();
        let dir = scope_dir_of(&root, "s");
        let kh = key_hash("k");
        let mut idx = read_index(&dir);
        idx.entries.get_mut(&kh).unwrap().last_access_ms = 1; // stale: a touch is due
        fs::write(dir.join(INDEX_FILE), serde_json::to_vec(&idx).unwrap()).unwrap();
        // Same seam as the failed-atomic-write test: a directory in the way makes the index write fail.
        fs::create_dir(dir.join(format!("{INDEX_FILE}.tmp"))).unwrap();
        assert_eq!(c.get("s", "k").unwrap().as_deref(), Some("v"));
        assert_eq!(
            read_index(&dir).entries[&kh].last_access_ms,
            1,
            "index must be unchanged"
        );
    }

    #[test]
    fn put_into_existing_scope_keeps_its_blob_on_first_touch() {
        let (c, keys, root) = make("reconcile-put2");
        c.put("s", "a", "1").unwrap();
        let c2 = ViewCache::new(&root, keys.clone());
        c2.put("s", "b", "2").unwrap(); // first touch of the scope in this "process" is a put
        assert_eq!(c2.get("s", "b").unwrap().as_deref(), Some("2"));
        assert_eq!(c2.get("s", "a").unwrap().as_deref(), Some("1"));
    }

    #[cfg(not(any(target_os = "ios", target_os = "android")))]
    #[test]
    fn core_secret_store_adapter_round_trips_in_memory() {
        // Windows/Linux production adapter, exercised against the in-memory store (never the Keychain).
        #[cfg(not(target_os = "macos"))]
        {
            let store = Arc::new(freddai_core::google::store::MemorySecretStore::new());
            let adapter = CoreSecretKeyStore(store.clone());
            assert!(adapter.load().unwrap().is_none());
            adapter.store(&[9u8; 32]).unwrap();
            assert_eq!(adapter.load().unwrap(), Some(vec![9u8; 32]));
            adapter.remove().unwrap();
            assert!(adapter.load().unwrap().is_none());
        }
        // The module's key item name must stay stable (existing caches depend on it).
        assert_eq!(KEY_ITEM, "com.freddai.view-cache.key.v1");
    }
}
