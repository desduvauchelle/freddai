//! Discovery of the signed, bundled computer-use MCP helper.
use sha2::{Digest, Sha256};
use std::path::{Path, PathBuf};
fn bundled_helper(executable: &Path) -> Option<PathBuf> {
    let contents = executable.parent()?.parent()?;
    if contents.file_name()? != "Contents" {
        return None;
    }
    Some(
        contents
            .join("Resources/computer-use/Freddai Computer.app/Contents/MacOS/freddai-computer"),
    )
}
pub(crate) fn helper(executable: &Path) -> Option<PathBuf> {
    if !cfg!(target_os = "macos") {
        return None;
    }
    bundled_helper(executable).filter(|p| p.is_file())
}
pub(crate) fn fingerprint() -> String {
    format!(
        "{:x}",
        Sha256::digest(include_bytes!(
            "../../../apps/native/computer-use/main.swift"
        ))
    )
}
#[cfg(test)]
mod tests {
    use super::*;
    /// The agent cursor's embedded avatar must be the asset the app's Master Chief mascot (Dormouse.tsx `staticUrl`) shows.
    #[test]
    fn pointer_avatar_matches_the_apps_dormouse_asset() {
        let root = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../..");
        let tsx = std::fs::read_to_string(root.join("packages/app/src/desktop/Dormouse.tsx")).expect("read Dormouse.tsx");
        let imported = tsx
            .lines()
            .find(|l| l.starts_with("import staticUrl from "))
            .and_then(|l| l.split('"').nth(1))
            .and_then(|p| p.strip_suffix("?url"))
            .expect("Dormouse.tsx must import staticUrl from \"...?url\"");
        let svg = std::fs::read(root.join("packages/app/src/desktop").join(imported)).expect("read the svg Dormouse.tsx imports");
        let actual = format!("{:x}", Sha256::digest(&svg));
        let swift = include_str!("../../../apps/native/computer-use/main.swift");
        let embedded = swift
            .lines()
            .find_map(|l| l.strip_prefix("private let agentCursorAvatarSourceSHA256 = \""))
            .and_then(|l| l.strip_suffix('"'))
            .expect("agentCursorAvatarSourceSHA256 constant missing from computer-use/main.swift");
        assert_eq!(
            embedded, actual,
            "the agent cursor avatar in apps/native/computer-use/main.swift is stale: {imported} changed (or Dormouse.tsx now imports another file). Run `swift scripts/generate-pointer-avatar.swift` from the repo root and rebuild the helper."
        );
        assert!(swift.contains("private let agentCursorAvatarPNG = \"iVBOR"), "embedded avatar PNG missing");
    }
    #[test]
    fn bundle_location_tracks_cached_hosts_and_installed_app() {
        for base in ["/Applications/Freddai.app", "/tmp/host-binaries/hash.app"] {
            let path =
                bundled_helper(&PathBuf::from(base).join("Contents/MacOS/freddai-native")).unwrap();
            assert!(path.starts_with(base));
            assert!(path.ends_with("Freddai Computer.app/Contents/MacOS/freddai-computer"));
        }
        assert!(bundled_helper(Path::new("/tmp/target/debug/freddai-native")).is_none());
    }
}
