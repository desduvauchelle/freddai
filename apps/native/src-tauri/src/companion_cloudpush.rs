//! Mac → phone push through the user's PRIVATE CloudKit database. Contract: docs/cloudkit-push.md.
//! The Mac saves one small `FreddaiNotice` record (pair, kind, optional thread; nothing else) in the
//! `FreddaiNotices` zone; CloudKit subscriptions on the phone make Apple show the alert.
//! Every failure is returned to the caller; nothing is swallowed or rerouted.
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::{fs, io::Write, path::Path, sync::Mutex};

pub const DEFAULT_CONTAINER: &str = "iCloud.com.freddai.companion";
pub const ZONE_NAME: &str = "FreddaiNotices";
pub const RECORD_TYPE: &str = "FreddaiNotice";
/// Records older than this are deleted so the user's iCloud storage does not grow.
pub const RETENTION_SECS: u64 = 3600;
pub const NO_ENTITLEMENT: &str = "CloudKit not enabled in this build (no iCloud entitlement)";
const ENTITLEMENT_KEY: &str = "com.apple.developer.icloud-container-identifiers";

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Saved {
    Created,
    Exists,
}

pub trait CloudWriter {
    /// Entitled + iCloud signed in. Err text is user-facing.
    fn available(&self) -> Result<(), String>;
    fn ensure_zone(&self) -> Result<(), String>;
    /// Save with "fail if the server already has it" semantics (dedupe by record name).
    fn save_if_absent(
        &self,
        name: &str,
        pair: &str,
        kind: &str,
        thread: Option<&str>,
    ) -> Result<Saved, String>;
    fn delete(&self, names: &[String]) -> Result<(), String>;
}

pub fn container_id() -> String {
    std::env::var("FREDDAI_CLOUDKIT_CONTAINER")
        .ok()
        .filter(|v| !v.trim().is_empty())
        .unwrap_or_else(|| DEFAULT_CONTAINER.into())
}

/// Must match `MacNoticeWriter.recordName` in apps/native/cloud-push exactly.
pub fn record_name(pair: &str, kind: &str, thread: Option<&str>, event_id: &str) -> String {
    let digest =
        Sha256::digest(format!("{pair}|{kind}|{}|{event_id}", thread.unwrap_or("")).as_bytes());
    format!("notice-{}", &hex::encode(digest)[..32])
}

/// Pure entitlement check. `ids` is the process's own `icloud-container-identifiers` value (None = absent).
pub fn gate_check(ids: Option<&[String]>, container: &str) -> Result<(), String> {
    match ids {
        Some(list) if list.iter().any(|id| id == container) => Ok(()),
        _ => Err(NO_ENTITLEMENT.into()),
    }
}

// ---- retention -------------------------------------------------------------------------------

#[derive(Debug, Default, Clone, PartialEq, Serialize, Deserialize)]
struct Ledger {
    notices: Vec<LedgerEntry>,
}
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
struct LedgerEntry {
    name: String,
    created_at: u64,
}
static LEDGER_LOCK: Mutex<()> = Mutex::new(());

fn ledger_path(root: &Path) -> std::path::PathBuf {
    root.join("companion/cloud-notices.json")
}
fn read_ledger(root: &Path) -> Result<Ledger, String> {
    match fs::read_to_string(ledger_path(root)) {
        Ok(text) => serde_json::from_str(&text)
            .map_err(|e| format!("companion/cloud-notices.json is corrupt: {e}")),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(Ledger::default()),
        Err(e) => Err(format!("cannot read companion/cloud-notices.json: {e}")),
    }
}
fn write_ledger(root: &Path, ledger: &Ledger) -> Result<(), String> {
    let path = ledger_path(root);
    fs::create_dir_all(path.parent().unwrap()).map_err(|e| e.to_string())?;
    let tmp = path.with_extension("json.tmp");
    let mut file = fs::File::create(&tmp).map_err(|e| e.to_string())?;
    file.write_all(
        serde_json::to_string(ledger)
            .map_err(|e| e.to_string())?
            .as_bytes(),
    )
    .and_then(|_| file.sync_all())
    .map_err(|e| e.to_string())?;
    fs::rename(&tmp, &path).map_err(|e| e.to_string())
}

/// Remember `created` and delete records older than an hour. Best effort: failures are logged loudly
/// (`companion.cloudpush.prune_failed`) and never reach the send result. Records stay in the ledger until
/// their delete succeeds, so they are retried on the next post.
pub fn track_and_prune(root: &Path, cloud: &dyn CloudWriter, created: &[String], now: u64) {
    let _guard = LEDGER_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let mut ledger = match read_ledger(root) {
        Ok(l) => l,
        Err(error) => {
            eprintln!("companion.cloudpush.prune_failed error={error:?}");
            Ledger::default()
        }
    };
    for name in created {
        if !ledger.notices.iter().any(|n| &n.name == name) {
            ledger.notices.push(LedgerEntry {
                name: name.clone(),
                created_at: now,
            });
        }
    }
    let expired: Vec<String> = ledger
        .notices
        .iter()
        .filter(|n| now.saturating_sub(n.created_at) > RETENTION_SECS)
        .map(|n| n.name.clone())
        .collect();
    if !expired.is_empty() {
        match cloud.delete(&expired) {
            Ok(()) => ledger.notices.retain(|n| !expired.contains(&n.name)),
            Err(error) => eprintln!(
                "companion.cloudpush.prune_failed count={} error={error:?}",
                expired.len()
            ),
        }
    }
    if let Err(error) = write_ledger(root, &ledger) {
        eprintln!("companion.cloudpush.prune_failed ledger_write error={error:?}");
    }
}

// ---- real CloudKit ---------------------------------------------------------------------------

#[cfg(target_os = "macos")]
pub use real::shared;

#[cfg(target_os = "macos")]
mod real {
    use super::*;
    use block2::RcBlock;
    use objc2::{
        AnyThread,
        rc::Retained,
        runtime::{AnyObject, ProtocolObject},
    };
    use objc2_cloud_kit::{
        CKContainer, CKDatabase, CKErrorDomain, CKModifyRecordsOperation,
        CKPartialErrorsByItemIDKey, CKRecord, CKRecordID, CKRecordSavePolicy, CKRecordValue,
        CKRecordZone, CKRecordZoneID,
    };
    use objc2_foundation::{NSArray, NSDictionary, NSError, NSString};
    use std::{
        ffi::c_void,
        sync::{mpsc, OnceLock},
        time::Duration,
    };

    const TIMEOUT: Duration = Duration::from_secs(10);
    const CK_SERVER_RECORD_CHANGED: isize = 14;
    const CK_ZONE_NOT_FOUND: isize = 26;
    const CK_PARTIAL_FAILURE: isize = 2;
    const CK_UNKNOWN_ITEM: isize = 11;

    #[link(name = "Security", kind = "framework")]
    extern "C" {
        fn SecTaskCreateFromSelf(allocator: *const c_void) -> *mut c_void;
        fn SecTaskCopyValueForEntitlement(
            task: *mut c_void,
            entitlement: *const c_void,
            error: *mut *mut c_void,
        ) -> *mut c_void;
    }
    #[link(name = "CoreFoundation", kind = "framework")]
    extern "C" {
        fn CFRelease(cf: *const c_void);
    }

    /// The process's own `icloud-container-identifiers` entitlement. Never touches CloudKit.
    fn own_container_entitlement() -> Option<Vec<String>> {
        unsafe {
            let task = SecTaskCreateFromSelf(std::ptr::null());
            if task.is_null() {
                return None;
            }
            let key = NSString::from_str(ENTITLEMENT_KEY);
            let value = SecTaskCopyValueForEntitlement(
                task,
                &*key as *const NSString as *const c_void,
                std::ptr::null_mut(),
            );
            CFRelease(task);
            // CF objects are toll-free bridged; the Copy rule gives us +1, which Retained now owns.
            let value: Retained<AnyObject> = Retained::from_raw(value as *mut AnyObject)?;
            if let Some(array) = value.downcast_ref::<NSArray<AnyObject>>() {
                let mut out = vec![];
                for i in 0..array.count() {
                    if let Some(s) = array.objectAtIndex(i).downcast_ref::<NSString>() {
                        out.push(s.to_string());
                    }
                }
                return Some(out);
            }
            value
                .downcast_ref::<NSString>()
                .map(|s| vec![s.to_string()])
        }
    }

    #[derive(Debug)]
    struct CkError {
        domain: String,
        code: isize,
        text: String,
        /// Codes of per-item errors inside a partial failure.
        partial: Vec<isize>,
    }
    impl CkError {
        fn from(error: &NSError) -> Self {
            let mut partial = vec![];
            unsafe {
                if let Some(dict) = error
                    .userInfo()
                    .objectForKey(CKPartialErrorsByItemIDKey)
                    .and_then(|v| v.downcast::<NSDictionary<AnyObject, AnyObject>>().ok())
                {
                    let values = dict.allValues();
                    for i in 0..values.count() {
                        if let Some(e) = values.objectAtIndex(i).downcast_ref::<NSError>() {
                            partial.push(e.code());
                        }
                    }
                }
            }
            Self {
                domain: error.domain().to_string(),
                code: error.code(),
                text: error.localizedDescription().to_string(),
                partial,
            }
        }
        fn is_cloudkit(&self) -> bool {
            self.domain == unsafe { CKErrorDomain }.to_string()
        }
        fn describe(&self) -> String {
            format!(
                "CloudKit error {} ({}): {}",
                self.code, self.domain, self.text
            )
        }
    }

    type Reply<T> = Result<T, CkError>;
    fn wait<T>(rx: &mpsc::Receiver<Reply<T>>, what: &str) -> Result<T, String> {
        match rx.recv_timeout(TIMEOUT) {
            Ok(Ok(v)) => Ok(v),
            Ok(Err(e)) => Err(format!("{what}: {}", e.describe())),
            Err(_) => Err(format!("{what}: CloudKit did not answer within 10 s")),
        }
    }

    pub struct CloudKitWriter {
        container: String,
        gate: OnceLock<Result<(), String>>,
        zone_ready: Mutex<bool>,
    }

    /// Process-wide writer (caches the entitlement gate and the zone).
    pub fn shared() -> &'static CloudKitWriter {
        static W: OnceLock<CloudKitWriter> = OnceLock::new();
        W.get_or_init(|| CloudKitWriter {
            container: container_id(),
            gate: OnceLock::new(),
            zone_ready: Mutex::new(false),
        })
    }

    impl CloudKitWriter {
        /// SAFETY GATE: `CKContainer containerWithIdentifier:` raises an ObjC exception (process crash)
        /// when the process lacks the iCloud entitlement for the container. Never reach CloudKit without it.
        fn gate(&self) -> Result<(), String> {
            self.gate
                .get_or_init(|| gate_check(own_container_entitlement().as_deref(), &self.container))
                .clone()
        }
        fn database(&self) -> Result<Retained<CKDatabase>, String> {
            self.gate()?;
            unsafe {
                let container =
                    CKContainer::containerWithIdentifier(&NSString::from_str(&self.container));
                Ok(container.privateCloudDatabase())
            }
        }
        fn zone_id() -> Retained<CKRecordZoneID> {
            unsafe {
                CKRecordZoneID::initWithZoneName_ownerName(
                    CKRecordZoneID::alloc(),
                    &NSString::from_str(ZONE_NAME),
                    &NSString::from_str("__defaultOwner__"),
                )
            }
        }
        fn record_id(name: &str) -> Retained<CKRecordID> {
            unsafe {
                CKRecordID::initWithRecordName_zoneID(
                    CKRecordID::alloc(),
                    &NSString::from_str(name),
                    &Self::zone_id(),
                )
            }
        }
    }

    impl CloudWriter for CloudKitWriter {
        fn available(&self) -> Result<(), String> {
            self.gate()?;
            let container = unsafe {
                CKContainer::containerWithIdentifier(&NSString::from_str(&self.container))
            };
            let (tx, rx) = mpsc::channel::<Reply<isize>>();
            let block = RcBlock::new(
                move |status: objc2_cloud_kit::CKAccountStatus, error: *mut NSError| {
                    let reply = match unsafe { error.as_ref() } {
                        Some(e) => Err(CkError::from(e)),
                        None => Ok(status.0),
                    };
                    let _ = tx.send(reply);
                },
            );
            unsafe { container.accountStatusWithCompletionHandler(&block) };
            match wait(&rx, "iCloud account status")? {
                1 => Ok(()),
                2 => Err("iCloud account is restricted on this Mac".into()),
                3 => Err("iCloud is not signed in on this Mac".into()),
                4 => Err("iCloud is temporarily unavailable on this Mac".into()),
                other => Err(format!(
                    "iCloud account status could not be determined ({other})"
                )),
            }
        }

        fn ensure_zone(&self) -> Result<(), String> {
            let mut ready = self.zone_ready.lock().unwrap_or_else(|e| e.into_inner());
            if *ready {
                return Ok(());
            }
            let db = self.database()?;
            let zone = unsafe {
                CKRecordZone::initWithZoneName(
                    CKRecordZone::alloc(),
                    &NSString::from_str(ZONE_NAME),
                )
            };
            let (tx, rx) = mpsc::channel::<Reply<()>>();
            let block = RcBlock::new(move |_zone: *mut CKRecordZone, error: *mut NSError| {
                let reply = match unsafe { error.as_ref() } {
                    Some(e) => Err(CkError::from(e)),
                    None => Ok(()),
                };
                let _ = tx.send(reply);
            });
            unsafe { db.saveRecordZone_completionHandler(&zone, &block) };
            wait(&rx, "create FreddaiNotices zone")?;
            *ready = true;
            Ok(())
        }

        fn save_if_absent(
            &self,
            name: &str,
            pair: &str,
            kind: &str,
            thread: Option<&str>,
        ) -> Result<Saved, String> {
            let db = self.database()?;
            let record = unsafe {
                CKRecord::initWithRecordType_recordID(
                    CKRecord::alloc(),
                    &NSString::from_str(RECORD_TYPE),
                    &Self::record_id(name),
                )
            };
            let set = |key: &str, value: &str| unsafe {
                let value = NSString::from_str(value);
                record.setObject_forKey(
                    Some(ProtocolObject::<dyn CKRecordValue>::from_ref(&*value)),
                    &NSString::from_str(key),
                );
            };
            set("pair", pair);
            set("kind", kind);
            if let Some(thread) = thread {
                set("thread", thread);
            }
            let op = unsafe {
                CKModifyRecordsOperation::initWithRecordsToSave_recordIDsToDelete(
                    CKModifyRecordsOperation::alloc(),
                    Some(&NSArray::from_retained_slice(&[record])),
                    None,
                )
            };
            unsafe { op.setSavePolicy(CKRecordSavePolicy::IfServerRecordUnchanged) };
            let (tx, rx) = mpsc::channel::<Reply<Saved>>();
            let block = RcBlock::new(
                move |_saved: *mut NSArray<CKRecord>,
                      _deleted: *mut NSArray<CKRecordID>,
                      error: *mut NSError| {
                    let reply = match unsafe { error.as_ref() } {
                        None => Ok(Saved::Created),
                        Some(e) => {
                            let e = CkError::from(e);
                            let exists = e.is_cloudkit()
                                && (e.code == CK_SERVER_RECORD_CHANGED
                                    || (e.code == CK_PARTIAL_FAILURE
                                        && !e.partial.is_empty()
                                        && e.partial
                                            .iter()
                                            .all(|c| *c == CK_SERVER_RECORD_CHANGED)));
                            if exists {
                                Ok(Saved::Exists)
                            } else {
                                Err(e)
                            }
                        }
                    };
                    let _ = tx.send(reply);
                },
            );
            unsafe {
                op.setModifyRecordsCompletionBlock(Some(&block));
                db.addOperation(&op);
            }
            let result = wait(&rx, "save FreddaiNotice");
            if let Err(e) = &result {
                // The zone may have been deleted behind our back: recreate it on the next post.
                if e.contains(&format!("error {CK_ZONE_NOT_FOUND} ")) {
                    *self.zone_ready.lock().unwrap_or_else(|e| e.into_inner()) = false;
                }
            }
            result
        }

        fn delete(&self, names: &[String]) -> Result<(), String> {
            if names.is_empty() {
                return Ok(());
            }
            let db = self.database()?;
            let ids: Vec<Retained<CKRecordID>> = names.iter().map(|n| Self::record_id(n)).collect();
            let op = unsafe {
                CKModifyRecordsOperation::initWithRecordsToSave_recordIDsToDelete(
                    CKModifyRecordsOperation::alloc(),
                    None,
                    Some(&NSArray::from_retained_slice(&ids)),
                )
            };
            let (tx, rx) = mpsc::channel::<Reply<()>>();
            let block = RcBlock::new(
                move |_saved: *mut NSArray<CKRecord>,
                      _deleted: *mut NSArray<CKRecordID>,
                      error: *mut NSError| {
                    let reply = match unsafe { error.as_ref() } {
                        None => Ok(()),
                        Some(e) => {
                            let e = CkError::from(e);
                            // Already gone (the phone or the user removed it) counts as deleted.
                            let gone = e.is_cloudkit()
                                && (e.code == CK_UNKNOWN_ITEM
                                    || (e.code == CK_PARTIAL_FAILURE
                                        && !e.partial.is_empty()
                                        && e.partial.iter().all(|c| *c == CK_UNKNOWN_ITEM)));
                            if gone {
                                Ok(())
                            } else {
                                Err(e)
                            }
                        }
                    };
                    let _ = tx.send(reply);
                },
            );
            unsafe {
                op.setModifyRecordsCompletionBlock(Some(&block));
                db.addOperation(&op);
            }
            wait(&rx, "delete FreddaiNotice records")
        }
    }
}

#[cfg(test)]
pub mod testing {
    use super::*;
    use std::{cell::RefCell, collections::HashSet};

    /// In-memory CloudWriter used by companion_push tests.
    #[derive(Default)]
    pub struct FakeCloud {
        pub unavailable: Option<String>,
        pub fail_save: Option<String>,
        pub fail_delete: Option<String>,
        pub saved: RefCell<Vec<(String, String, String, Option<String>)>>,
        pub deleted: RefCell<Vec<String>>,
        pub zone_calls: RefCell<u32>,
        pub names: RefCell<HashSet<String>>,
    }
    impl CloudWriter for FakeCloud {
        fn available(&self) -> Result<(), String> {
            self.unavailable.clone().map_or(Ok(()), Err)
        }
        fn ensure_zone(&self) -> Result<(), String> {
            *self.zone_calls.borrow_mut() += 1;
            Ok(())
        }
        fn save_if_absent(
            &self,
            name: &str,
            pair: &str,
            kind: &str,
            thread: Option<&str>,
        ) -> Result<Saved, String> {
            if let Some(e) = &self.fail_save {
                return Err(e.clone());
            }
            if !self.names.borrow_mut().insert(name.to_string()) {
                return Ok(Saved::Exists);
            }
            self.saved.borrow_mut().push((
                name.into(),
                pair.into(),
                kind.into(),
                thread.map(str::to_owned),
            ));
            Ok(Saved::Created)
        }
        fn delete(&self, names: &[String]) -> Result<(), String> {
            if let Some(e) = &self.fail_delete {
                return Err(e.clone());
            }
            self.deleted.borrow_mut().extend(names.iter().cloned());
            Ok(())
        }
    }
}

#[cfg(test)]
mod tests {
    use super::{testing::FakeCloud, *};

    #[test]
    fn record_name_matches_swift_formula() {
        // Computed with MacNoticeWriter.recordName(pair:"p1", kind:.threadDone, thread:"t1", eventID:"e1").
        assert_eq!(
            record_name("p1", "threadDone", Some("t1"), "e1"),
            "notice-cbce97bd49c391d832e55a2ab2506457"
        );
        // Absent thread hashes as the empty string.
        assert_ne!(
            record_name("p1", "threadDone", None, "e1"),
            record_name("p1", "threadDone", Some("t1"), "e1")
        );
        assert_eq!(
            record_name("p1", "threadDone", None, "e1"),
            record_name("p1", "threadDone", Some(""), "e1")
        );
    }

    #[test]
    fn gate_requires_the_container_in_the_entitlement() {
        let c = "iCloud.com.freddai.companion";
        assert_eq!(gate_check(None, c), Err(NO_ENTITLEMENT.into()));
        assert_eq!(gate_check(Some(&[]), c), Err(NO_ENTITLEMENT.into()));
        assert_eq!(
            gate_check(Some(&["iCloud.other".into()]), c),
            Err(NO_ENTITLEMENT.into())
        );
        assert_eq!(
            gate_check(Some(&["iCloud.other".into(), c.into()]), c),
            Ok(())
        );
    }

    /// The test binary has no iCloud entitlement: the real writer must refuse without calling CloudKit.
    #[cfg(target_os = "macos")]
    #[test]
    fn real_writer_refuses_when_the_process_has_no_entitlement() {
        let w = shared();
        assert_eq!(w.available(), Err(NO_ENTITLEMENT.into()));
        assert_eq!(w.ensure_zone(), Err(NO_ENTITLEMENT.into()));
        assert_eq!(
            w.save_if_absent("n", "p", "threadDone", None),
            Err(NO_ENTITLEMENT.into())
        );
        assert_eq!(w.delete(&["n".into()]), Err(NO_ENTITLEMENT.into()));
    }

    fn root() -> std::path::PathBuf {
        std::env::temp_dir().join(format!(
            "fr-cloudpush-{}",
            &crate::companion_crypto::random()[..12]
        ))
    }

    #[test]
    fn retention_prunes_records_older_than_one_hour_and_keeps_fresh_ones() {
        let root = root();
        let cloud = FakeCloud::default();
        track_and_prune(&root, &cloud, &["old".into()], 1_000);
        assert!(cloud.deleted.borrow().is_empty());
        // 1 h later exactly: not yet expired.
        track_and_prune(&root, &cloud, &["mid".into()], 1_000 + RETENTION_SECS);
        assert!(cloud.deleted.borrow().is_empty());
        track_and_prune(&root, &cloud, &["new".into()], 1_000 + RETENTION_SECS + 1);
        assert_eq!(*cloud.deleted.borrow(), vec!["old".to_string()]);
        let ledger = read_ledger(&root).unwrap();
        assert_eq!(
            ledger
                .notices
                .iter()
                .map(|n| n.name.as_str())
                .collect::<Vec<_>>(),
            vec!["mid", "new"]
        );
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn failed_prune_keeps_the_entry_for_retry_and_does_not_panic() {
        let root = root();
        let cloud = FakeCloud {
            fail_delete: Some("offline".into()),
            ..Default::default()
        };
        track_and_prune(&root, &cloud, &["old".into()], 1);
        track_and_prune(&root, &cloud, &[], 1 + RETENTION_SECS + 5);
        assert_eq!(read_ledger(&root).unwrap().notices.len(), 1);
        let ok = FakeCloud::default();
        track_and_prune(&root, &ok, &[], 1 + RETENTION_SECS + 6);
        assert_eq!(*ok.deleted.borrow(), vec!["old".to_string()]);
        assert!(read_ledger(&root).unwrap().notices.is_empty());
        fs::remove_dir_all(root).unwrap();
    }
}
