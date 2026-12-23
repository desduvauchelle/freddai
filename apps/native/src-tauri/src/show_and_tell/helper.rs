//! Locating and talking to the bundled `showandtell-helper` (ScreenCaptureKit region picker, recorder, frame grabber).

use serde_json::Value;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};

pub const MIC_HINT: &str = "Grant Freddai Microphone permission in System Settings > Privacy & Security > Microphone, then quit and reopen Freddai.";
const RELATIVE: &str =
    "Resources/show-and-tell/Freddai Show and Tell.app/Contents/MacOS/showandtell-helper";
pub const WINDOW_GONE_HINT: &str = "The window you picked was closed before recording started. Start the show and tell again and pick another window.";
pub const MISSING: &str = "showandtell-helper-missing: run scripts/build-show-and-tell.sh";

/// Same rule as `computer_use::bundled_helper`: the executable must live in `<app>/Contents/MacOS`.
pub fn bundled(executable: &Path) -> Option<PathBuf> {
    let contents = executable.parent()?.parent()?;
    if contents.file_name()? != "Contents" {
        return None;
    }
    Some(contents.join(RELATIVE))
}

fn dev_build() -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("../show-and-tell/.build/Freddai Show and Tell.app/Contents/MacOS/showandtell-helper")
}

pub fn locate() -> Result<PathBuf, String> {
    if let Some(p) = std::env::var_os("FREDDAI_SHOWANDTELL_HELPER")
        .map(PathBuf::from)
        .filter(|p| p.is_file())
    {
        return Ok(p);
    }
    let exe = std::env::current_exe().map_err(|e| e.to_string())?;
    bundled(&exe)
        .into_iter()
        .chain(std::iter::once(dev_build()).filter(|_| cfg!(debug_assertions)))
        .find(|p| p.is_file())
        .ok_or_else(|| MISSING.to_string())
}

pub fn permission_error(code: &str) -> Option<String> {
    match code {
        "screen-recording-permission" => Some(format!(
            "screen-recording-permission: {}",
            crate::screen_grab::PERMISSION_HINT
        )),
        "microphone-permission" => Some(format!("microphone-permission: {MIC_HINT}")),
        _ => None,
    }
}

/// Turns the helper's stderr (JSON lines `{"error":..,"detail":..}`) into the user-facing error string.
pub fn error_from_stderr(stderr: &str, fallback: &str) -> String {
    for line in stderr.lines().rev() {
        let Ok(v) = serde_json::from_str::<Value>(line.trim()) else {
            continue;
        };
        let Some(code) = v["error"].as_str() else {
            continue;
        };
        if let Some(e) = permission_error(code) {
            return e;
        }
        // `record --window-id`: the picked window closed (or its app quit) between selection and recording.
        if code == "window-gone" {
            return format!("window-gone: {WINDOW_GONE_HINT}");
        }
        return match v["detail"].as_str().filter(|d| !d.is_empty()) {
            Some(d) => format!("{code}: {d}"),
            None => code.to_string(),
        };
    }
    let t = stderr.trim();
    if t.is_empty() {
        fallback.to_string()
    } else {
        format!("{fallback}: {}", t.chars().take(300).collect::<String>())
    }
}

/// Like `error_from_stderr`, but for a helper that exited abnormally. When stderr holds no `error` line
/// (only `{"log":..}` breadcrumbs) it reports the exit code or signal instead of echoing the breadcrumbs.
pub fn error_from_exit(
    stderr: &str,
    code: Option<i32>,
    signal: Option<i32>,
    fallback: &str,
) -> String {
    let has_error = stderr.lines().any(|l| {
        serde_json::from_str::<Value>(l.trim())
            .map(|v| v["error"].is_string())
            .unwrap_or(false)
    });
    if has_error {
        return error_from_stderr(stderr, fallback);
    }
    let how = match (code, signal) {
        (Some(c), _) => format!("exit code {c}"),
        (None, Some(s)) => format!("signal {s}"),
        (None, None) => "unknown exit status".to_string(),
    };
    format!("The screen picker closed unexpectedly ({how})")
}

/// Permission preflight (`status` never prompts). Err carries the structured permission error.
pub fn preflight(helper: &Path) -> Result<(), String> {
    let out = Command::new(helper)
        .arg("status")
        .stdin(Stdio::null())
        .output()
        .map_err(|e| format!("Could not run showandtell-helper: {e}"))?;
    let v: Value = serde_json::from_slice(&out.stdout)
        .map_err(|e| format!("showandtell-helper status was not JSON: {e}"))?;
    if v["screen_recording"] == Value::Bool(false) {
        return Err(permission_error("screen-recording-permission").unwrap());
    }
    if v["microphone"].as_str() == Some("denied") {
        return Err(permission_error("microphone-permission").unwrap());
    }
    Ok(())
}

/// Blocking. Grabs one cursor-visible PNG per time (same order as `times`) into `out`.
pub fn frames(
    helper: &Path,
    video: &Path,
    out: &Path,
    times: &[f64],
) -> Result<Vec<PathBuf>, String> {
    let list = times
        .iter()
        .map(|t| format!("{t:.2}"))
        .collect::<Vec<_>>()
        .join(",");
    let o = Command::new(helper)
        .arg("frames")
        .arg("--video")
        .arg(video)
        .arg("--out")
        .arg(out)
        .args(["--times", &list, "--max-width", "2560"])
        .stdin(Stdio::null())
        .output()
        .map_err(|e| format!("Could not run showandtell-helper: {e}"))?;
    if !o.status.success() {
        return Err(error_from_stderr(
            &String::from_utf8_lossy(&o.stderr),
            "frame extraction failed",
        ));
    }
    let line = String::from_utf8_lossy(&o.stdout)
        .lines()
        .rev()
        .find(|l| l.trim_start().starts_with('{'))
        .map(str::to_owned)
        .ok_or("showandtell-helper frames printed no JSON")?;
    let v: Value = serde_json::from_str(&line)
        .map_err(|e| format!("showandtell-helper frames output was not JSON: {e}"))?;
    let paths: Vec<PathBuf> = v["frames"]
        .as_array()
        .ok_or("showandtell-helper frames output has no `frames`")?
        .iter()
        .filter_map(|f| f["path"].as_str().map(PathBuf::from))
        .collect();
    if paths.len() != times.len() {
        return Err(format!(
            "showandtell-helper returned {} frames for {} requested times",
            paths.len(),
            times.len()
        ));
    }
    Ok(paths)
}

#[derive(Debug, Clone, Copy, PartialEq)]
pub struct AudioInfo {
    pub duration_s: f64,
    pub width: f64,
    pub height: f64,
    pub audio: bool,
}

/// Blocking. Extracts `video`'s audio to a 16 kHz mono pcm16 WAV at `out` (header only when there is no audio track).
pub fn audio(helper: &Path, video: &Path, out: &Path) -> Result<AudioInfo, String> {
    let o = Command::new(helper)
        .arg("audio")
        .arg("--video")
        .arg(video)
        .arg("--out")
        .arg(out)
        .stdin(Stdio::null())
        .output()
        .map_err(|e| format!("Could not run showandtell-helper: {e}"))?;
    if !o.status.success() {
        return Err(error_from_stderr(
            &String::from_utf8_lossy(&o.stderr),
            "audio extraction failed",
        ));
    }
    parse_audio_info(&String::from_utf8_lossy(&o.stdout))
}

fn parse_audio_info(stdout: &str) -> Result<AudioInfo, String> {
    let line = stdout
        .lines()
        .rev()
        .find(|l| l.trim_start().starts_with('{'))
        .ok_or("showandtell-helper audio printed no JSON")?;
    let v: Value = serde_json::from_str(line)
        .map_err(|e| format!("showandtell-helper audio output was not JSON: {e}"))?;
    Ok(AudioInfo {
        duration_s: v["duration_s"]
            .as_f64()
            .ok_or("showandtell-helper audio output has no `duration_s`")?,
        width: v["width"]
            .as_f64()
            .ok_or("showandtell-helper audio output has no `width`")?,
        height: v["height"]
            .as_f64()
            .ok_or("showandtell-helper audio output has no `height`")?,
        audio: v["audio"].as_bool().unwrap_or(false),
    })
}

#[cfg(test)]
mod tests {

    #[test]
    fn exit_breadcrumb_only_reports_code_not_log() {
        let se = "{\"count\":14,\"log\":\"select.windows\"}\n";
        let m = error_from_exit(se, Some(1), None, "region selection failed");
        assert_eq!(m, "The screen picker closed unexpectedly (exit code 1)");
        assert!(!m.contains("select.windows"));
        let m = error_from_exit(se, None, Some(11), "region selection failed");
        assert_eq!(m, "The screen picker closed unexpectedly (signal 11)");
    }

    #[test]
    fn exit_with_error_line_keeps_error() {
        let se = "{\"log\":\"x\"}\n{\"error\":\"boom\",\"detail\":\"bad\"}\n";
        assert_eq!(error_from_exit(se, Some(1), None, "f"), "boom: bad");
    }
    use super::*;

    #[test]
    fn audio_info_parses_helper_line() {
        let i = parse_audio_info(
            "noise\n{\"audio\":true,\"duration_s\":3.5,\"height\":2532,\"width\":1170}\n",
        )
        .unwrap();
        assert_eq!(
            i,
            AudioInfo {
                duration_s: 3.5,
                width: 1170.0,
                height: 2532.0,
                audio: true
            }
        );
        assert!(parse_audio_info("").is_err());
    }

    #[test]
    fn bundle_location_mirrors_computer_use() {
        let p = bundled(Path::new(
            "/Applications/Freddai.app/Contents/MacOS/freddai-native",
        ))
        .unwrap();
        assert_eq!(p, Path::new("/Applications/Freddai.app/Contents/Resources/show-and-tell/Freddai Show and Tell.app/Contents/MacOS/showandtell-helper"));
        assert!(bundled(Path::new("/tmp/target/debug/freddai-native")).is_none());
    }

    #[test]
    fn stderr_maps_to_structured_errors() {
        assert!(
            error_from_stderr("{\"error\":\"screen-recording-permission\"}\n", "x")
                .starts_with("screen-recording-permission: Grant Freddai Screen Recording")
        );
        assert!(
            error_from_stderr("noise\n{\"error\":\"microphone-permission\"}", "x")
                .starts_with("microphone-permission: Grant Freddai Microphone")
        );
        assert_eq!(
            error_from_stderr("{\"error\":\"disk\",\"detail\":\"full\"}", "x"),
            "disk: full"
        );
        assert!(
            error_from_stderr("{\"error\":\"window-gone\",\"detail\":\"window 7\"}", "x")
                .starts_with("window-gone: The window you picked was closed")
        );
        assert_eq!(error_from_stderr("", "boom"), "boom");
        assert_eq!(error_from_stderr("weird", "boom"), "boom: weird");
    }

    /// Real helper boundary (no interaction, no permissions): `--selftest` writes a synthetic mp4, `frames` must return PNGs.
    /// Run: `FREDDAI_SHOWANDTELL_HELPER=<dev helper> cargo test show_and_tell::helper -- --ignored`
    #[test]
    #[ignore]
    fn selftest_then_frames_roundtrip() {
        let helper = locate().expect("helper (build with scripts/build-show-and-tell.sh)");
        let dir = std::env::temp_dir().join(format!("showandtell-smoke-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let video = dir.join("selftest.mov");
        let o = Command::new(&helper)
            .arg("--selftest")
            .arg(&video)
            .output()
            .unwrap();
        assert!(
            o.status.success(),
            "selftest failed: {}",
            String::from_utf8_lossy(&o.stderr)
        );
        let frames = frames(&helper, &video, &dir.join("frames"), &[0.2, 1.0, 1.8]).unwrap();
        assert_eq!(frames.len(), 3);
        for f in &frames {
            assert!(std::fs::metadata(f).unwrap().len() > 100, "{f:?} empty");
        }
        let _ = std::fs::remove_dir_all(&dir);
    }
}
