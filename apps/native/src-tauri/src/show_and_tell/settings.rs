//! `<app_data>/show-and-tell/settings.json`: the global shortcut and an on/off switch.

use serde::{Deserialize, Serialize};
use std::{
    fs,
    path::{Path, PathBuf},
};

pub const DEFAULT_SHORTCUT: &str = "CommandOrControl+Shift+R";

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct ShowAndTellSettings {
    pub shortcut: String,
    pub enabled: bool,
    /// Last chosen send-sheet split: "single" or "per_item".
    #[serde(default = "default_split")]
    pub last_split: String,
    /// Last chosen show and tell target: "zone" (drag a region), "app" (pick a window) or "screen" (a whole display). The hotkey reuses it.
    #[serde(default = "default_mode")]
    pub last_mode: String,
}

pub fn default_mode() -> String {
    "zone".into()
}

fn default_split() -> String {
    "single".into()
}

impl Default for ShowAndTellSettings {
    fn default() -> Self {
        Self {
            shortcut: DEFAULT_SHORTCUT.into(),
            enabled: true,
            last_split: default_split(),
            last_mode: default_mode(),
        }
    }
}

fn path(root: &Path) -> PathBuf {
    root.join("show-and-tell").join("settings.json")
}

pub fn validate_shortcut(s: &str) -> Result<(), String> {
    s.parse::<tauri_plugin_global_shortcut::Shortcut>()
        .map(|_| ())
        .map_err(|e| format!("Invalid shortcut \"{s}\": {e}"))
}

/// Where the settings lived before the feature was renamed.
fn legacy_path(root: &Path) -> PathBuf {
    root.join("bug-walk").join("settings.json")
}

/// A missing file is the default; a corrupt one is an error (not silently reset). A settings file from before the
/// rename (`bug-walk/settings.json`) is loaded when the new one is missing, and copied to the new path (the old one is left in place).
pub fn load(root: &Path) -> Result<ShowAndTellSettings, String> {
    match fs::read(path(root)) {
        Ok(b) => serde_json::from_slice(&b)
            .map_err(|e| format!("show-and-tell/settings.json is corrupt: {e}")),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => match fs::read(legacy_path(root)) {
            Ok(b) => {
                let s: ShowAndTellSettings = serde_json::from_slice(&b)
                    .map_err(|e| format!("bug-walk/settings.json is corrupt: {e}"))?;
                let migrated = save(root, &s);
                eprintln!(
                    "{}",
                    serde_json::json!({"event":"show_and_tell.settings_migrated","from":legacy_path(root).to_string_lossy(),"to":path(root).to_string_lossy(),"error":migrated.err()})
                );
                Ok(s)
            }
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
                Ok(ShowAndTellSettings::default())
            }
            Err(e) => Err(e.to_string()),
        },
        Err(e) => Err(e.to_string()),
    }
}

pub fn save(root: &Path, s: &ShowAndTellSettings) -> Result<(), String> {
    validate_shortcut(&s.shortcut)?;
    let p = path(root);
    fs::create_dir_all(p.parent().unwrap()).map_err(|e| e.to_string())?;
    let tmp = p.with_extension("json.tmp");
    fs::write(&tmp, serde_json::to_vec_pretty(s).unwrap()).map_err(|e| e.to_string())?;
    fs::rename(&tmp, &p).map_err(|e| e.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn defaults_roundtrip_and_validation() {
        let root =
            std::env::temp_dir().join(format!("showandtell-settings-{}", std::process::id()));
        let _ = fs::remove_dir_all(&root);
        assert_eq!(
            load(&root).unwrap(),
            ShowAndTellSettings {
                shortcut: "CommandOrControl+Shift+R".into(),
                enabled: true,
                last_split: "single".into(),
                last_mode: "zone".into()
            }
        );
        save(
            &root,
            &ShowAndTellSettings {
                shortcut: "CommandOrControl+Alt+B".into(),
                enabled: false,
                last_split: "per_item".into(),
                last_mode: "app".into(),
            },
        )
        .unwrap();
        assert_eq!(load(&root).unwrap().shortcut, "CommandOrControl+Alt+B");
        assert_eq!(load(&root).unwrap().last_split, "per_item");
        assert_eq!(load(&root).unwrap().last_mode, "app");
        assert!(save(
            &root,
            &ShowAndTellSettings {
                shortcut: "NotAKey++".into(),
                enabled: true,
                ..ShowAndTellSettings::default()
            }
        )
        .is_err());
        fs::write(path(&root), b"{").unwrap();
        assert!(load(&root).unwrap_err().contains("corrupt"));
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn legacy_bug_walk_settings_are_migrated_to_the_new_path() {
        let root = std::env::temp_dir().join(format!(
            "showandtell-settings-legacy-{}",
            std::process::id()
        ));
        let _ = fs::remove_dir_all(&root);
        fs::create_dir_all(root.join("bug-walk")).unwrap();
        fs::write(legacy_path(&root), br#"{"shortcut":"CommandOrControl+Alt+B","enabled":false,"last_split":"per_item","last_mode":"app"}"#).unwrap();
        let loaded = load(&root).unwrap();
        assert_eq!(
            (
                loaded.shortcut.as_str(),
                loaded.enabled,
                loaded.last_mode.as_str()
            ),
            ("CommandOrControl+Alt+B", false, "app")
        );
        assert!(path(&root).is_file(), "written to the new path");
        assert!(legacy_path(&root).is_file(), "old file left in place");
        fs::write(legacy_path(&root), b"{").unwrap();
        assert_eq!(
            load(&root).unwrap().shortcut,
            "CommandOrControl+Alt+B",
            "the new path wins once it exists"
        );
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn last_split_and_mode_default_when_absent() {
        let s: ShowAndTellSettings =
            serde_json::from_str(r#"{"shortcut":"CommandOrControl+Shift+R","enabled":true}"#)
                .unwrap();
        assert_eq!(s.last_split, "single");
        assert_eq!(s.last_mode, "zone");
    }
}
