//! Desktop notification preferences. Stored in `<root>/notifications/settings.json` so the long-lived host
//! process can read them later too. Field names are camelCase to match the TS contract in
//! packages/app/src/desktop/notifications/notifications.ts.
use serde::{Deserialize, Serialize};
use std::{
    fs,
    path::{Path, PathBuf},
};

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum NotificationDuration {
    Short,
    Normal,
    Long,
    Sticky,
}
impl Default for NotificationDuration {
    fn default() -> Self {
        Self::Normal
    }
}

/// How notifications are shown on this Mac.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum NotificationPresentation {
    Native,
    Toast,
}
impl Default for NotificationPresentation {
    fn default() -> Self {
        Self::Native
    }
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct NotificationSettings {
    pub pairing_request: bool,
    pub device_changes: bool,
    pub needs_approval: bool,
    pub thread_done: bool,
    pub thread_failed: bool,
    /// Scout: a Baby monitor bucket proposed actions that need approval.
    pub scout_approval_waiting: bool,
    /// Scout: a bucket step failed.
    pub scout_action_failed: bool,
    /// Scout: an inflow sync or a source failed.
    pub scout_inflow_failed: bool,
    /// Scout: a connected email account needs reconnecting.
    pub scout_source_disconnected: bool,
    /// Scout: Automatic buckets handled mail (off by default).
    pub scout_auto_handled: bool,
    /// Scout: a bucket's "Notify me" step told the owner about an email (on by default).
    pub scout_bucket_notify: bool,
    pub duration: NotificationDuration,
    /// `native` (macOS Notification Center, default) or in-app `toast`. Old files with `nativeWhenBackground` are ignored.
    pub presentation: NotificationPresentation,
    /// Push to paired phones through the relay (docs/companion-push.md).
    pub phone_push: bool,
    /// Per-kind phone push toggles, independent of the desktop ones. `None` = never set: the UI resolves it to the
    /// desktop value for that kind (migration), so upgrading changes nothing.
    pub phone_needs_approval: Option<bool>,
    pub phone_thread_done: Option<bool>,
    pub phone_thread_failed: Option<bool>,
}
impl Default for NotificationSettings {
    fn default() -> Self {
        Self {
            pairing_request: true,
            device_changes: true,
            needs_approval: true,
            thread_done: true,
            thread_failed: true,
            scout_approval_waiting: true,
            scout_action_failed: true,
            scout_inflow_failed: true,
            scout_source_disconnected: true,
            scout_auto_handled: false,
            scout_bucket_notify: true,
            duration: NotificationDuration::Normal,
            presentation: NotificationPresentation::Native,
            phone_push: true,
            phone_needs_approval: None,
            phone_thread_done: None,
            phone_thread_failed: None,
        }
    }
}

fn dir(root: &Path) -> PathBuf {
    root.join("notifications")
}

pub fn load_settings(root: &Path) -> Result<NotificationSettings, String> {
    match fs::read(dir(root).join("settings.json")) {
        Ok(b) => serde_json::from_slice(&b)
            .map_err(|e| format!("Cannot read notification settings: {e}")),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(NotificationSettings::default()),
        Err(e) => Err(e.to_string()),
    }
}
pub fn save_settings(root: &Path, s: &NotificationSettings) -> Result<(), String> {
    fs::create_dir_all(dir(root)).map_err(|e| e.to_string())?;
    let tmp = dir(root).join(format!("settings.tmp-{}", std::process::id()));
    fs::write(&tmp, serde_json::to_vec(s).map_err(|e| e.to_string())?)
        .map_err(|e| e.to_string())?;
    fs::rename(tmp, dir(root).join("settings.json")).map_err(|e| e.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp_root(name: &str) -> PathBuf {
        let p =
            std::env::temp_dir().join(format!("freddai-notif-test-{}-{name}", std::process::id()));
        let _ = fs::remove_dir_all(&p);
        fs::create_dir_all(&p).unwrap();
        p
    }

    #[test]
    fn defaults_when_missing() {
        let root = temp_root("defaults");
        let s = load_settings(&root).unwrap();
        assert_eq!(s, NotificationSettings::default());
        assert!(
            s.pairing_request
                && s.device_changes
                && s.needs_approval
                && s.thread_done
                && s.thread_failed
                && s.phone_push
        );
        assert_eq!(s.presentation, NotificationPresentation::Native);
        assert_eq!(s.duration, NotificationDuration::Normal);
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn roundtrip() {
        let root = temp_root("roundtrip");
        let s = NotificationSettings {
            thread_done: false,
            duration: NotificationDuration::Sticky,
            ..Default::default()
        };
        save_settings(&root, &s).unwrap();
        assert_eq!(load_settings(&root).unwrap(), s);
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn serde_shape() {
        let v = serde_json::to_value(NotificationSettings::default()).unwrap();
        for k in [
            "pairingRequest",
            "deviceChanges",
            "needsApproval",
            "threadDone",
            "threadFailed",
            "phonePush",
        ] {
            assert_eq!(v[k], true, "{k}");
        }
        assert_eq!(v["duration"], "normal");
        assert_eq!(v["presentation"], "native");
        let t: NotificationSettings = serde_json::from_str(r#"{"presentation":"toast"}"#).unwrap();
        assert_eq!(t.presentation, NotificationPresentation::Toast);
        let p: NotificationSettings = serde_json::from_str(r#"{"duration":"sticky"}"#).unwrap();
        assert_eq!(
            p,
            NotificationSettings {
                duration: NotificationDuration::Sticky,
                ..Default::default()
            }
        );
        let off: NotificationSettings = serde_json::from_str(r#"{"phonePush":false}"#).unwrap();
        assert!(!off.phone_push && off.thread_done);
        assert_eq!(off.phone_thread_done, None);
        let per: NotificationSettings =
            serde_json::from_str(r#"{"phoneThreadDone":false}"#).unwrap();
        assert_eq!(per.phone_thread_done, Some(false));
    }

    #[test]
    fn legacy_native_when_background_key_loads_as_native() {
        let s: NotificationSettings =
            serde_json::from_str(r#"{"nativeWhenBackground":true,"phonePush":true}"#).unwrap();
        assert_eq!(s.presentation, NotificationPresentation::Native);
        assert!(s.phone_push);
    }

    #[test]
    fn old_settings_file_loads_with_scout_defaults() {
        let old = r#"{"pairingRequest":true,"deviceChanges":true,"needsApproval":false,"threadDone":false,"threadFailed":true,"duration":"long","presentation":"toast","phonePush":true}"#;
        let s: NotificationSettings = serde_json::from_str(old).unwrap();
        assert!(!s.needs_approval && !s.thread_done && s.thread_failed);
        assert_eq!(s.duration, NotificationDuration::Long);
        assert_eq!(s.presentation, NotificationPresentation::Toast);
        assert!(
            s.scout_approval_waiting
                && s.scout_action_failed
                && s.scout_inflow_failed
                && s.scout_source_disconnected
        );
        assert!(!s.scout_auto_handled);
        assert!(s.scout_bucket_notify);
        let v = serde_json::to_value(&s).unwrap();
        assert_eq!(v["scoutAutoHandled"], false);
        assert_eq!(v["scoutBucketNotify"], true);
        assert_eq!(v["scoutApprovalWaiting"], true);
    }
}
