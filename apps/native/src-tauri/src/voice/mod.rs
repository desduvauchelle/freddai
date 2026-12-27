//! Local push-to-talk dictation (Whisper or Parakeet). Plain Rust keyed by the app data
//! `root`, no Tauri dependency, so the companion-server process can call it too.

#[cfg(test)]
mod bench;
pub mod call;
pub mod call_debug;
pub mod cleanup;
pub mod connections;
pub mod decode;
pub mod download;
pub mod local_tts;
pub mod loudness;
pub mod mic_permission;
#[cfg(test)]
mod phone_clips;
mod phone_retry;
pub mod recorder;
pub mod registry;
#[cfg(test)]
mod replay;
pub mod resample;
pub mod settings;
pub mod silero;
pub mod smart_turn;
pub mod transcribe;
pub mod transcript_gate;
pub mod tts;

use serde::Serialize;
use settings::{SettingsPatch, VoiceSettings};
use std::path::Path;
pub use transcribe::Transcript;

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ModelStatus {
    pub id: String,
    pub name: String,
    pub description: String,
    pub language_label: String,
    /// "whisper" or "parakeet".
    pub engine: String,
    /// False for Parakeet: it has no language parameter, so the Language setting does not affect it.
    pub applies_language: bool,
    pub size_bytes: u64,
    pub recommended: bool,
    pub quality: u8,
    pub speed: u8,
    pub installed: bool,
    pub download: Option<download::DownloadState>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct VoiceStatus {
    pub enabled: bool,
    pub active_model: Option<String>,
    pub shortcut: String,
    pub language: String,
    pub remove_filler_words: bool,
    /// "Call debug recording" preference.
    pub call_debug: bool,
    pub ready: bool,
    pub recording: bool,
    pub models: Vec<ModelStatus>,
    /// Set when `active_model` names a model that is no longer in the registry.
    pub retired_model: Option<String>,
    /// Plain-language state the user must act on (retired model: "<id> is no longer offered, choose a model").
    pub model_notice: Option<String>,
    /// Model folders on disk that the registry no longer lists; removable via `delete_model`.
    pub leftover_models: Vec<LeftoverModel>,
    /// Set when the transcription dictionary cannot be loaded (transcripts are then used unrewritten).
    pub dictionary_error: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LeftoverModel {
    pub id: String,
    pub size_bytes: u64,
}

pub fn retired_message(id: &str) -> String {
    format!("{id} is no longer offered, choose a model")
}

/// The active model id when it is set but no longer in the registry.
fn retired_active(s: &VoiceSettings) -> Option<String> {
    s.active_model
        .as_deref()
        .filter(|id| registry::find(id).is_none())
        .map(str::to_string)
}

fn log_retired(id: &str, source: &str) {
    transcribe::log_event(
        "voice.model.retired",
        &format!("model={id} source={source}"),
    );
}

pub fn status(root: &Path) -> VoiceStatus {
    let s = settings::load(root).unwrap_or_else(|e| {
        eprintln!("voice.settings.load_failed error={e}");
        VoiceSettings::default()
    });
    let models: Vec<ModelStatus> = registry::MODELS
        .iter()
        .map(|m| ModelStatus {
            id: m.id.into(),
            name: m.name.into(),
            description: m.description.into(),
            language_label: m.language_label.into(),
            engine: m.engine.as_str().into(),
            applies_language: m.applies_language(),
            size_bytes: m.size_bytes(),
            recommended: m.recommended,
            quality: m.quality,
            speed: m.speed,
            installed: download::is_installed(root, m),
            download: download::download_state(m.id),
        })
        .collect();
    let active_installed = s
        .active_model
        .as_deref()
        .map(|a| models.iter().any(|m| m.id == a && m.installed))
        .unwrap_or(false);
    let retired_model = retired_active(&s);
    if let Some(id) = &retired_model {
        // Status is polled by the settings screen; log each retired id once per process, not per poll.
        static LOGGED: std::sync::Mutex<Vec<String>> = std::sync::Mutex::new(Vec::new());
        let mut logged = LOGGED.lock().unwrap_or_else(|p| p.into_inner());
        if !logged.contains(id) {
            logged.push(id.clone());
            log_retired(id, "status");
        }
    }
    let dictionary_error = transcribe::dictionary_error(root);
    VoiceStatus {
        dictionary_error,
        model_notice: retired_model.as_deref().map(retired_message),
        leftover_models: download::leftover_models(root)
            .into_iter()
            .map(|(id, size_bytes)| LeftoverModel { id, size_bytes })
            .collect(),
        retired_model,
        ready: connections::remote_ready(root)
            .map(|r| r.is_some() || s.enabled && active_installed)
            .unwrap_or(false),
        enabled: s.enabled || connections::remote_ready(root).ok().flatten().is_some(),
        active_model: s.active_model,
        shortcut: s.shortcut,
        language: s.language,
        remove_filler_words: s.remove_filler_words,
        call_debug: s.call_debug,
        recording: recorder::is_recording(),
        models,
    }
}

/// Returns the active model id when dictation can run.
pub fn ready(root: &Path) -> Result<String, String> {
    if let Some(model) = connections::remote_ready(root)? {
        return Ok(model);
    }
    let s = settings::load(root)?;
    if !s.enabled {
        return Err("Voice dictation is turned off on the Mac".into());
    }
    let id = s
        .active_model
        .ok_or("No voice model downloaded on the Mac")?;
    let Some(m) = registry::find(&id) else {
        // A retired model is "no usable model": never fall back to another one, never keep using the old one.
        log_retired(&id, "ready");
        return Err(retired_message(&id));
    };
    if !download::is_installed(root, m) {
        return Err(format!(
            "Voice model {} is not downloaded on the Mac",
            m.name
        ));
    }
    Ok(id)
}

pub fn update_settings(root: &Path, patch: SettingsPatch) -> Result<VoiceStatus, String> {
    if let Some(s) = &patch.shortcut {
        settings::validate_shortcut(s)?;
    }
    if let Some(l) = &patch.language {
        settings::validate_language(l)?;
    }
    settings::modify(root, |s| {
        if let Some(id) = &patch.active_model {
            let m = registry::find(id).ok_or_else(|| format!("Unknown voice model \"{id}\""))?;
            if !download::is_installed(root, m) {
                return Err(format!(
                    "{} is not downloaded yet — download it first",
                    m.name
                ));
            }
            s.active_model = Some(id.clone());
        }
        if let Some(on) = patch.enabled {
            if on {
                let has = s
                    .active_model
                    .as_deref()
                    .and_then(registry::find)
                    .map(|m| download::is_installed(root, m))
                    .unwrap_or(false);
                if !has {
                    if let Some(id) = retired_active(s) {
                        return Err(retired_message(&id));
                    }
                    return Err("Download a voice model before turning dictation on".into());
                }
            }
            s.enabled = on;
        }
        if let Some(sc) = &patch.shortcut {
            s.shortcut = sc.clone();
        }
        if let Some(l) = &patch.language {
            s.language = l.clone();
        }
        if let Some(remove) = patch.remove_filler_words {
            s.remove_filler_words = remove;
        }
        if let Some(on) = patch.local_voice_enabled {
            s.local_voice_enabled = on;
        }
        if let Some(id) = &patch.local_voice_id {
            s.local_voice_id = Some(id.clone());
        }
        if let Some(on) = patch.call_debug {
            s.call_debug = on;
        }
        Ok(())
    })?;
    Ok(status(root))
}

pub fn download_model(root: &Path, id: &str) -> Result<VoiceStatus, String> {
    download::start(root, id)?;
    Ok(status(root))
}

pub fn cancel_download(root: &Path, id: &str) -> Result<VoiceStatus, String> {
    download::cancel(root, id)?;
    Ok(status(root))
}

pub fn delete_model(root: &Path, id: &str) -> Result<VoiceStatus, String> {
    transcribe::unload(id);
    download::delete(root, id)?;
    settings::modify(root, |s| {
        if s.active_model.as_deref() == Some(id) {
            s.active_model = None;
            s.enabled = false;
        }
        Ok(())
    })?;
    Ok(status(root))
}

pub fn start_recording(root: &Path) -> Result<(), String> {
    if call::is_active() {
        return Err("A voice call is running — end it before dictating".into());
    }
    ready(root)?;
    recorder::start()?;
    transcribe::warm(root);
    Ok(())
}

/// Blocking (transcription). Call from a blocking thread.
pub fn stop_recording(root: &Path) -> Result<Transcript, String> {
    let samples = recorder::stop()?;
    transcribe::transcribe_samples(root, &samples).map(transcribe::attach_dictionary_notice)
}

/// Phone dictation (non-gated companion upload): hands the one-time dictionary notice to the result.
pub fn with_dictionary_notice(t: Transcript) -> Transcript {
    transcribe::attach_dictionary_notice(t)
}

pub fn cancel_recording() {
    recorder::cancel();
}

/// Blocking. Decode a WAV / M4A file from the iPhone companion and transcribe it.
pub fn transcribe_file(root: &Path, path: &Path) -> Result<Transcript, String> {
    ready(root)?;
    let samples = decode::decode_to_16k_mono(path)?;
    transcribe::transcribe_samples(root, &samples)
}

/// Loads the Parakeet, Silero and Smart Turn models in parallel in the background and logs `voice.prewarm` with each
/// model's load ms. Call at call start (desktop `call::start`; phone: the first gated upload, there is no call-start op).
pub fn prewarm_call(root: &Path, source: &'static str) {
    let root = root.to_path_buf();
    let _ = std::thread::Builder::new()
        .name("voice-prewarm".into())
        .spawn(move || {
            let started = std::time::Instant::now();
            let ms = |r: &Result<u64, String>| {
                r.as_ref()
                    .map(|v| v.to_string())
                    .unwrap_or_else(|_| "failed".into())
            };
            let (parakeet, silero_r, turn) = std::thread::scope(|sc| {
                let p = sc.spawn(|| transcribe::load_active(&root));
                let s = sc.spawn(silero::warm);
                let t = sc.spawn(smart_turn::warm);
                let j = |h: std::thread::ScopedJoinHandle<Result<u64, String>>| {
                    h.join().unwrap_or_else(|_| Err("panicked".into()))
                };
                (j(p), j(s), j(t))
            });
            transcribe::log_event(
                "voice.prewarm",
                &format!(
                    "source={source} parakeet_ms={} silero_ms={} smart_turn_ms={} total_ms={}",
                    ms(&parakeet),
                    ms(&silero_r),
                    ms(&turn),
                    started.elapsed().as_millis()
                ),
            );
            for (name, r) in [
                ("parakeet", &parakeet),
                ("silero", &silero_r),
                ("smart_turn", &turn),
            ] {
                if let Err(e) = r {
                    eprintln!(
                        "voice.prewarm_error level=error source={source} model={name} error={}",
                        e.replace(['\n', '\r'], " ")
                    );
                }
            }
        });
}

/// Per-stage milliseconds of one gated transcription (logged as `voice.call.gated_timing`).
#[derive(Debug, Default, Clone, Copy)]
pub(crate) struct GatedTimings {
    pub silero_ms: u64,
    pub parakeet_ms: u64,
    pub smart_turn_ms: u64,
}

/// Gate order for a phone call segment: Silero first (cheap; obvious non-speech never reaches Parakeet or Smart Turn),
/// then Smart Turn and Parakeet CONCURRENTLY on the same decoded samples, then the transcript gate.
/// The three stages are injected so tests can prove the order. A rejected segment returns empty text and `None` turn score.
pub(crate) fn gated_core<S, T, P>(
    samples: &[f32],
    id: &str,
    model: &str,
    silero_f: S,
    smart_f: T,
    parakeet_f: P,
) -> Result<(Transcript, Option<f32>, GatedTimings), String>
where
    S: FnOnce(&[f32]) -> Result<silero::VoiceStats, String>,
    T: FnOnce(&[f32]) -> Result<smart_turn::TurnVerdict, String> + Send,
    P: FnOnce(&[f32], Option<silero::VoiceStats>) -> Result<Transcript, String>,
{
    let mut timings = GatedTimings::default();
    let duration_ms = samples.len() as u64 * 1000 / 16_000;
    let peak = samples.iter().fold(0.0f32, |m, x| m.max(x.abs()));
    let t0 = std::time::Instant::now();
    let voice = match silero_f(samples) {
        Ok(v) => {
            timings.silero_ms = t0.elapsed().as_millis() as u64;
            if !v.is_voice() {
                eprintln!("voice.call.segment_skipped reason=not_voice source=phone id={id} duration_ms={duration_ms} voiced_ms={} max_prob={:.3}", v.voiced_ms, v.max_prob);
                let t = Transcript {
                    text: String::new(),
                    duration_ms,
                    model: model.to_string(),
                    segments: vec![],
                    clip: transcribe::ClipStats::of(samples, 0),
                    raw: None,
                    dictionary_notice: None,
                };
                return Ok((t, None, timings));
            }
            Some(v)
        }
        Err(e) => {
            timings.silero_ms = t0.elapsed().as_millis() as u64;
            // Fail open but loud: the segment still goes to STT.
            eprintln!(
                "voice.call.voice_gate_error id={id} source=phone error={}",
                e.replace(['\n', '\r'], " ")
            );
            None
        }
    };
    let (turn, parakeet, smart_ms, parakeet_ms) = std::thread::scope(|sc| {
        let h = sc.spawn(|| {
            let s = std::time::Instant::now();
            (smart_f(samples), s.elapsed().as_millis() as u64)
        });
        let s = std::time::Instant::now();
        let p = parakeet_f(samples, voice);
        let p_ms = s.elapsed().as_millis() as u64;
        let (turn, t_ms) = h
            .join()
            .unwrap_or_else(|_| (Err("Smart Turn thread panicked".into()), 0));
        (turn, p, t_ms, p_ms)
    });
    timings.smart_turn_ms = smart_ms;
    timings.parakeet_ms = parakeet_ms;
    let turn_complete = match turn {
        Ok(v) => {
            eprintln!(
                "voice.call.turn_model id={id} source=phone prob={:.3} elapsed_ms={} samples={}",
                v.probability,
                v.elapsed_ms,
                samples.len()
            );
            Some(v.probability)
        }
        Err(e) => {
            eprintln!(
                "voice.call.turn_model_error level=error id={id} source=phone samples={} error={}",
                samples.len(),
                e.replace(['\n', '\r'], " ")
            );
            None
        }
    };
    let mut t = parakeet?;
    let stats = transcript_gate::SegmentStats {
        duration_ms: Some(t.duration_ms),
        peak: Some(peak),
        floor: None,
        voiced_ms: voice.map(|v| v.voiced_ms),
    };
    if let Some(reason) = transcript_gate::classify(&t.text, &stats) {
        transcript_gate::log_drop(id, reason, &stats, &t.text);
        t.text.clear();
        t.segments.clear();
    }
    Ok((t, turn_complete, timings))
}

/// Like `transcribe_file`, for phone voice calls: non-speech is rejected by Silero BEFORE transcription (empty text),
/// junk transcripts (fillers, silence hallucinations) come back with empty text, and every drop is logged by name.
/// Smart Turn and Parakeet run concurrently on one decode. Dictation keeps using `transcribe_file`.
/// Also returns the Smart Turn end-of-turn probability for the recording (None, logged loudly, when it could not run).
pub fn transcribe_file_gated(
    root: &Path,
    path: &Path,
    id: &str,
) -> Result<(Transcript, Option<f32>), String> {
    let total = std::time::Instant::now();
    let model = ready(root)?;
    // No call-start op exists for the phone: the first gated upload starts the call lease and prewarms all models.
    if transcribe::touch_phone_call() {
        prewarm_call(root, "phone");
    }
    let d = std::time::Instant::now();
    let samples = decode::decode_to_16k_mono(path)?;
    let decode_ms = d.elapsed().as_millis() as u64;
    let (t, turn, tm) = gated_core(
        &samples,
        id,
        &model,
        silero::analyze,
        smart_turn::analyze,
        |s, voice| transcribe::transcribe_with_phone_gate(root, s, voice.map(|v| (id, v))),
    )?;
    transcribe::log_event(
        "voice.call.gated_timing",
        &format!("source=phone id={id} audio_ms={} decode_ms={decode_ms} silero_ms={} parakeet_ms={} smart_turn_ms={} total_ms={} chars={}", t.duration_ms, tm.silero_ms, tm.parakeet_ms, tm.smart_turn_ms, total.elapsed().as_millis(), t.text.chars().count()),
    );
    call_debug::phone_transcript(
        root,
        id,
        &t.text,
        turn,
        t.duration_ms,
        decode_ms,
        tm.silero_ms,
        tm.parakeet_ms,
        tm.smart_turn_ms,
        total.elapsed().as_millis() as u64,
    );
    Ok((t, turn))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn voice(ms: u64) -> Result<silero::VoiceStats, String> {
        Ok(silero::VoiceStats {
            voiced_ms: ms,
            max_prob: 0.9,
            first_voice: (ms > 0).then_some(0),
        })
    }
    fn turn() -> Result<smart_turn::TurnVerdict, String> {
        Ok(smart_turn::TurnVerdict {
            probability: 0.8,
            elapsed_ms: 1,
        })
    }
    fn said(text: &str, n: usize) -> Result<Transcript, String> {
        Ok(Transcript {
            text: text.into(),
            duration_ms: n as u64 / 16,
            model: "m".into(),
            segments: vec![],
            clip: Default::default(),
            raw: None,
            dictionary_notice: None,
        })
    }

    #[test]
    fn gate_rejection_skips_transcription_and_turn_model() {
        let samples = vec![0.1f32; 16_000];
        let (parakeet_calls, turn_calls) = (
            std::sync::atomic::AtomicUsize::new(0),
            std::sync::atomic::AtomicUsize::new(0),
        );
        let (t, turn_score, _) = gated_core(
            &samples,
            "t",
            "m",
            |_| voice(0),
            |_| {
                turn_calls.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
                turn()
            },
            |s, _| {
                parakeet_calls.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
                said("hello there", s.len())
            },
        )
        .unwrap();
        assert_eq!(t.text, "");
        assert!(turn_score.is_none());
        assert_eq!(
            parakeet_calls.load(std::sync::atomic::Ordering::SeqCst),
            0,
            "Parakeet must not run after Silero rejects"
        );
        assert_eq!(
            turn_calls.load(std::sync::atomic::Ordering::SeqCst),
            0,
            "Smart Turn must not run after Silero rejects"
        );
    }

    #[test]
    fn accepted_segment_returns_transcript_and_score_concurrently() {
        let samples = vec![0.1f32; 16_000];
        // Each stage waits for the other to start: only passes when they overlap.
        let barrier = std::sync::Barrier::new(2);
        let (t, turn_score, tm) = gated_core(
            &samples,
            "t",
            "m",
            |_| voice(900),
            |_| {
                barrier.wait();
                turn()
            },
            |s, voice| {
                assert_eq!(voice.unwrap().voiced_ms, 900);
                barrier.wait();
                said("what is the weather today", s.len())
            },
        )
        .unwrap();
        assert_eq!(t.text, "what is the weather today");
        assert_eq!(turn_score, Some(0.8));
        let _ = tm;
    }

    #[test]
    fn smart_turn_failure_is_loud_but_keeps_the_transcript() {
        let samples = vec![0.1f32; 16_000];
        let (t, turn_score, _) = gated_core(
            &samples,
            "t",
            "m",
            |_| voice(900),
            |_| Err("boom".into()),
            |s, _| said("what is the weather today", s.len()),
        )
        .unwrap();
        assert_eq!(t.text, "what is the weather today");
        assert!(turn_score.is_none());
    }

    #[test]
    fn ready_errors_and_status_shape() {
        let root = settings::test_root("ready");
        assert_eq!(
            ready(&root).unwrap_err(),
            "Voice dictation is turned off on the Mac"
        );
        settings::modify(&root, |s| {
            s.enabled = true;
            Ok(())
        })
        .unwrap();
        assert_eq!(
            ready(&root).unwrap_err(),
            "No voice model downloaded on the Mac"
        );
        settings::modify(&root, |s| {
            s.active_model = Some("parakeet-v3".into());
            Ok(())
        })
        .unwrap();
        assert!(ready(&root).unwrap_err().contains("not downloaded"));
        let st = status(&root);
        assert!(!st.ready && st.models.len() == 4 && st.models.iter().all(|m| !m.installed));
        let j = serde_json::to_value(&st).unwrap();
        assert!(j["models"][0]["languageLabel"].is_string() && j["activeModel"].is_string());
    }

    #[test]
    fn update_settings_rejects_uninstalled() {
        let root = settings::test_root("update");
        let e = update_settings(
            &root,
            SettingsPatch {
                enabled: Some(true),
                ..Default::default()
            },
        )
        .unwrap_err();
        assert!(e.contains("Download a voice model"));
        let e = update_settings(
            &root,
            SettingsPatch {
                active_model: Some("parakeet-v3".into()),
                ..Default::default()
            },
        )
        .unwrap_err();
        assert!(e.contains("not downloaded"));
        let e = update_settings(
            &root,
            SettingsPatch {
                active_model: Some("whisper-base".into()),
                ..Default::default()
            },
        )
        .unwrap_err();
        assert!(e.contains("Unknown voice model"), "{e}");
        assert!(update_settings(
            &root,
            SettingsPatch {
                shortcut: Some("F1".into()),
                ..Default::default()
            }
        )
        .is_err());
        let st = update_settings(
            &root,
            SettingsPatch {
                shortcut: Some("MetaRight".into()),
                language: Some("de".into()),
                ..Default::default()
            },
        )
        .unwrap();
        assert!(st.remove_filler_words);
        let st = update_settings(
            &root,
            SettingsPatch {
                remove_filler_words: Some(false),
                ..Default::default()
            },
        )
        .unwrap();
        assert!(!st.remove_filler_words);
        assert!(!settings::load(&root).unwrap().remove_filler_words);
        assert_eq!(
            (st.shortcut.as_str(), st.language.as_str()),
            ("MetaRight", "de")
        );
    }

    #[test]
    fn retired_active_model_is_no_usable_model_and_says_so() {
        let root = settings::test_root("retired");
        settings::modify(&root, |s| {
            s.enabled = true;
            s.active_model = Some("whisper-base".into());
            Ok(())
        })
        .unwrap();
        // Dictation error: plain message, no fallback to another model.
        assert_eq!(
            ready(&root).unwrap_err(),
            "whisper-base is no longer offered, choose a model"
        );
        let e = transcribe_file(&root, std::path::Path::new("/nonexistent.wav")).unwrap_err();
        assert_eq!(e, "whisper-base is no longer offered, choose a model");
        assert_eq!(
            transcribe::transcribe_samples(&root, &vec![0.1; 16_000]).unwrap_err(),
            "whisper-base is no longer offered, choose a model"
        );
        assert!(start_recording(&root).is_err());
        // Status: not ready, retired id and notice surfaced, nothing silently switched, recommended still flagged.
        let st = status(&root);
        assert!(!st.ready);
        assert_eq!(st.retired_model.as_deref(), Some("whisper-base"));
        assert_eq!(
            st.model_notice.as_deref(),
            Some("whisper-base is no longer offered, choose a model")
        );
        assert_eq!(st.active_model.as_deref(), Some("whisper-base"));
        assert!(st
            .models
            .iter()
            .any(|m| m.id == "parakeet-v3" && m.recommended));
        assert!(!st.models.iter().any(|m| m.id == "whisper-base"));
        let j = serde_json::to_value(&st).unwrap();
        assert_eq!(j["retiredModel"], "whisper-base");
        assert!(j["leftoverModels"].is_array());
        // A registry model is unaffected.
        settings::modify(&root, |s| {
            s.active_model = Some("parakeet-v3".into());
            Ok(())
        })
        .unwrap();
        let st = status(&root);
        assert!(st.retired_model.is_none() && st.model_notice.is_none());
    }

    #[test]
    fn leftover_files_of_retired_models_are_listed_and_deleting_clears_the_active_pointer() {
        let root = settings::test_root("leftover-status");
        let dir = download::model_dir(&root, "whisper-small");
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(dir.join("ggml-small.bin"), vec![0u8; 4096]).unwrap();
        settings::modify(&root, |s| {
            s.enabled = true;
            s.active_model = Some("whisper-small".into());
            Ok(())
        })
        .unwrap();
        let st = status(&root);
        assert_eq!(st.leftover_models.len(), 1);
        assert_eq!(
            (
                st.leftover_models[0].id.as_str(),
                st.leftover_models[0].size_bytes
            ),
            ("whisper-small", 4096)
        );
        let st = delete_model(&root, "whisper-small").unwrap();
        assert!(
            st.leftover_models.is_empty()
                && st.retired_model.is_none()
                && st.active_model.is_none()
                && !st.enabled
        );
        assert!(!dir.exists());
    }

    /// Real engine run: downloads Parakeet v3 (sha256-verified, ~670 MB), speaks with `say`,
    /// transcribes WAV and AAC m4a. `cargo test -p freddai-native --lib voice -- --ignored --nocapture`
    #[test]
    #[ignore]
    fn real_engine_transcribes_wav_and_m4a() {
        use std::{
            process::Command,
            time::{Duration, Instant},
        };
        let root = std::env::temp_dir().join(format!("freddai-voice-real-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&root);
        std::fs::create_dir_all(&root).unwrap();
        assert!(ready(&root).is_err(), "ready() must fail before enabling");

        let t = Instant::now();
        download_model(&root, "parakeet-v3").unwrap();
        loop {
            let st = status(&root);
            let m = st.models.iter().find(|m| m.id == "parakeet-v3").unwrap();
            if m.installed {
                break;
            }
            match &m.download {
                Some(d) if d.error.is_some() => panic!("download failed: {:?}", d.error),
                _ => {}
            }
            assert!(t.elapsed() < Duration::from_secs(600), "download timeout");
            std::thread::sleep(Duration::from_millis(500));
        }
        println!("download+sha256 verified in {:?}", t.elapsed());
        let st = update_settings(
            &root,
            SettingsPatch {
                active_model: Some("parakeet-v3".into()),
                enabled: Some(true),
                ..Default::default()
            },
        )
        .unwrap();
        assert!(st.ready);
        assert_eq!(ready(&root).unwrap(), "parakeet-v3");

        let dir = std::path::PathBuf::from("/tmp/freddai-voice-test");
        std::fs::create_dir_all(&dir).unwrap();
        let wav = dir.join("hello.wav");
        let m4a = dir.join("hello.m4a");
        let _ = std::fs::remove_file(&m4a);
        assert!(Command::new("say")
            .args([
                "-o",
                wav.to_str().unwrap(),
                "--data-format=LEI16@16000",
                "Hello Freddai, this is a dictation test"
            ])
            .status()
            .unwrap()
            .success());
        assert!(Command::new("afconvert")
            .args([
                "-f",
                "m4af",
                "-d",
                "aac",
                "-b",
                "32000",
                wav.to_str().unwrap(),
                m4a.to_str().unwrap()
            ])
            .status()
            .unwrap()
            .success());

        for f in [&wav, &m4a] {
            let t = Instant::now();
            let tr = transcribe_file(&root, f).unwrap();
            println!("{} -> {:?} in {:?}", f.display(), tr, t.elapsed());
            assert!(
                format!("{tr:?}").to_lowercase().contains("dictation"),
                "no 'dictation' in {tr:?}"
            );
        }
        // Release the engine before process exit (ggml-metal asserts in its static destructor if a whisper model is still loaded).
        transcribe::unload("parakeet-v3");
        let _ = std::fs::remove_dir_all(&root);
    }

    /// Before/after evidence with the real local engine. Files only: `say -o` writes AIFF, nothing is played.
    /// Needs the installed models (symlinked into a shadow root). Writes /tmp/freddai-dictionary-evidence/transcripts.md.
    /// `cargo test -p freddai-native --lib voice::tests::dictionary_before_after_real_engine -- --ignored --nocapture`
    #[test]
    #[ignore]
    fn dictionary_before_after_real_engine() {
        use std::process::Command;
        let app = std::path::PathBuf::from(std::env::var("HOME").unwrap())
            .join("Library/Application Support/com.freddai.desktop");
        let out = std::path::PathBuf::from("/tmp/freddai-dictionary-evidence");
        let root = out.join("root");
        let _ = std::fs::remove_dir_all(&root);
        std::fs::create_dir_all(root.join("voice")).unwrap();
        std::fs::copy(
            app.join("voice/settings.json"),
            root.join("voice/settings.json"),
        )
        .unwrap();
        std::os::unix::fs::symlink(app.join("voice/models"), root.join("voice/models")).unwrap();
        let utterances = [
            "Open the RDS CLI and run the deploy.",
            "Install the R D I CLI please.",
            "Check the AWS RDS CLI docs.",
            "The RDS instance is fine.",
        ];
        let mut raws = vec![];
        for (i, u) in utterances.iter().enumerate() {
            let aiff = out.join(format!("u{i}.aiff"));
            let wav = out.join(format!("u{i}.wav"));
            assert!(Command::new("say")
                .args(["-o", aiff.to_str().unwrap(), u])
                .status()
                .unwrap()
                .success());
            assert!(Command::new("afconvert")
                .args([
                    "-f",
                    "WAVE",
                    "-d",
                    "LEI16@16000",
                    "-c",
                    "1",
                    aiff.to_str().unwrap(),
                    wav.to_str().unwrap()
                ])
                .status()
                .unwrap()
                .success());
            raws.push(wav);
        }
        let dict = root.join("voice/dictionary.json");
        let run = |label: &str| -> Vec<String> {
            println!("-- {label}");
            raws.iter()
                .map(|w| transcribe_file(&root, w).unwrap().text)
                .collect()
        };
        // 1. empty dictionary: a seeded store with no rules.
        std::fs::write(&dict, r#"{"version":1,"seeded":true,"rules":[]}"#).unwrap();
        let empty = run("empty dictionary");
        // 2. seed rules.
        std::fs::remove_file(&dict).unwrap();
        let seeded = run("seed rules");
        // 3. RDS rule disabled.
        let rules = freddai_core::voice_dictionary::list(&root).unwrap();
        let rds = rules
            .iter()
            .find(|r| r.heard.to_lowercase().starts_with("rds"))
            .unwrap();
        freddai_core::voice_dictionary::update(
            &root,
            &rds.id,
            freddai_core::voice_dictionary::RulePatch {
                enabled: Some(false),
                ..Default::default()
            },
        )
        .unwrap();
        let disabled = run("RDS rule disabled");
        let mut md = String::from("# Voice dictionary: before/after with the real local engine\n\n| Spoken (say -> wav) | Empty dictionary (raw engine text) | Seed rules | RDS rule disabled |\n|---|---|---|---|\n");
        for (i, u) in utterances.iter().enumerate() {
            md.push_str(&format!(
                "| {u} | {} | {} | {} |\n",
                empty[i], seeded[i], disabled[i]
            ));
        }
        std::fs::write(out.join("transcripts.md"), &md).unwrap();
        println!("{md}");
    }

    /// Real-voice evidence: `FREDDAI_DICT_EVIDENCE_WAVS` is a colon-separated list of WAV files (read only, nothing is played).
    /// Optional `FREDDAI_DICT_EVIDENCE_ORIGINALS` is a `|`-separated list of the original call transcripts, same order.
    /// Writes /tmp/freddai-dictionary-evidence/real-voice.md.
    #[test]
    #[ignore]
    fn dictionary_before_after_real_voice() {
        let wavs: Vec<std::path::PathBuf> = std::env::var("FREDDAI_DICT_EVIDENCE_WAVS")
            .expect("set FREDDAI_DICT_EVIDENCE_WAVS")
            .split(':')
            .filter(|s| !s.is_empty())
            .map(std::path::PathBuf::from)
            .collect();
        let originals: Vec<String> = std::env::var("FREDDAI_DICT_EVIDENCE_ORIGINALS")
            .unwrap_or_default()
            .split('|')
            .map(|s| s.to_string())
            .collect();
        let app = std::path::PathBuf::from(std::env::var("HOME").unwrap())
            .join("Library/Application Support/com.freddai.desktop");
        let out = std::path::PathBuf::from("/tmp/freddai-dictionary-evidence");
        let root = out.join("root-real");
        let _ = std::fs::remove_dir_all(&root);
        std::fs::create_dir_all(root.join("voice")).unwrap();
        std::fs::copy(
            app.join("voice/settings.json"),
            root.join("voice/settings.json"),
        )
        .unwrap();
        std::os::unix::fs::symlink(app.join("voice/models"), root.join("voice/models")).unwrap();
        assert!(
            connections::remote_ready(&root).unwrap().is_none(),
            "a remote STT connection is configured in the shadow root"
        );
        let dict = root.join("voice/dictionary.json");
        let mut model = String::new();
        let mut run = |label: &str| -> Vec<(String, String)> {
            println!("-- {label}");
            wavs.iter()
                .map(|w| {
                    let t = transcribe_file(&root, w).unwrap();
                    model = t.model.clone();
                    let raw = t
                        .raw
                        .as_ref()
                        .map(|r| r.text.clone())
                        .unwrap_or_else(|| t.text.clone());
                    println!("{}: raw={raw:?} final={:?}", w.display(), t.text);
                    (raw, t.text)
                })
                .collect()
        };
        std::fs::write(&dict, r#"{"version":1,"seeded":true,"rules":[]}"#).unwrap();
        let empty = run("empty dictionary");
        std::fs::remove_file(&dict).unwrap();
        let seeded = run("seed rules");
        let seed_rules = freddai_core::voice_dictionary::list(&root).unwrap();
        let rds = seed_rules
            .iter()
            .find(|r| r.heard.to_lowercase().starts_with("rds"))
            .unwrap();
        freddai_core::voice_dictionary::update(
            &root,
            &rds.id,
            freddai_core::voice_dictionary::RulePatch {
                enabled: Some(false),
                ..Default::default()
            },
        )
        .unwrap();
        let disabled = run("RDS rule disabled");
        let esc = |s: &str| s.replace('|', "\\|");
        let mut md = format!("# Voice dictionary: before/after with the user's real voice\n\nModel: `{model}` (local engine; shadow root has no remote STT connection, asserted `remote_ready == None`).\n\n| Clip | Original call transcript | (a) raw, empty dictionary | (b) seed rules | (c) RDS rule disabled |\n|---|---|---|---|---|\n");
        for (i, w) in wavs.iter().enumerate() {
            md.push_str(&format!(
                "| {} | {} | {} | {} | {} |\n",
                w.file_name().unwrap().to_string_lossy(),
                esc(originals.get(i).map(|s| s.as_str()).unwrap_or("")),
                esc(&empty[i].0),
                esc(&seeded[i].1),
                esc(&disabled[i].1)
            ));
        }
        // (d) text level only, NOT audio: keepAfter on a typed sentence.
        let aws = "Check the AWS RDS CLI docs.";
        let applied = freddai_core::voice_dictionary::apply(&seed_rules, aws);
        md.push_str(&format!(
            "\n(d) TEXT-LEVEL ONLY, not audio: seeds applied to the typed sentence `{aws}` give `{}` (keepAfter keeps the AWS form untouched).\n",
            applied.text
        ));
        std::fs::write(out.join("real-voice.md"), &md).unwrap();
        println!("{md}");
    }

    /// Snapshot evidence: `FREDDAI_DICT_EVIDENCE_WAVS` (colon-separated WAVs, read only) x `FREDDAI_DICT_SNAPSHOTS`
    /// (colon-separated dictionary.json snapshots). Each snapshot is copied to the shadow root as `voice/dictionary.json`
    /// and every WAV goes through `transcribe_file`. Hit ids are recomputed by applying that snapshot's rules to the raw text.
    /// Appends a table to /tmp/freddai-dictionary-evidence/agent-loop.md.
    #[test]
    #[ignore]
    fn dictionary_snapshot_real_voice() {
        let split = |k: &str| -> Vec<std::path::PathBuf> {
            std::env::var(k)
                .unwrap_or_else(|_| panic!("set {k}"))
                .split(':')
                .filter(|s| !s.is_empty())
                .map(std::path::PathBuf::from)
                .collect()
        };
        let wavs = split("FREDDAI_DICT_EVIDENCE_WAVS");
        let snaps = split("FREDDAI_DICT_SNAPSHOTS");
        let app = std::path::PathBuf::from(std::env::var("HOME").unwrap())
            .join("Library/Application Support/com.freddai.desktop");
        let out = std::path::PathBuf::from("/tmp/freddai-dictionary-evidence");
        let root = out.join("root-snapshot");
        let _ = std::fs::remove_dir_all(&root);
        std::fs::create_dir_all(root.join("voice")).unwrap();
        std::fs::copy(
            app.join("voice/settings.json"),
            root.join("voice/settings.json"),
        )
        .unwrap();
        std::os::unix::fs::symlink(app.join("voice/models"), root.join("voice/models")).unwrap();
        assert!(
            connections::remote_ready(&root).unwrap().is_none(),
            "a remote STT connection is configured in the shadow root"
        );
        let esc = |s: &str| s.replace('|', "\\|");
        let mut model = String::new();
        let mut rows = String::new();
        for snap in &snaps {
            std::fs::copy(snap, root.join("voice/dictionary.json")).unwrap();
            let rules = freddai_core::voice_dictionary::list(&root).unwrap();
            for w in &wavs {
                let t = transcribe_file(&root, w).unwrap();
                model = t.model.clone();
                let raw = t
                    .raw
                    .as_ref()
                    .map(|r| r.text.clone())
                    .unwrap_or_else(|| t.text.clone());
                let hits: Vec<String> = freddai_core::voice_dictionary::apply(&rules, &raw)
                    .hits
                    .into_iter()
                    .map(|h| h.rule_id)
                    .collect();
                let sn = snap.file_name().unwrap().to_string_lossy().to_string();
                let wn = w.file_name().unwrap().to_string_lossy().to_string();
                println!(
                    "{sn} | {wn} | raw={raw:?} | final={:?} | hits={hits:?}",
                    t.text
                );
                rows.push_str(&format!(
                    "| {sn} | {wn} | {} | {} | {} |\n",
                    esc(&raw),
                    esc(&t.text),
                    if hits.is_empty() {
                        "-".to_string()
                    } else {
                        hits.join(", ")
                    }
                ));
            }
        }
        let md = format!("\n## Snapshot run, model `{model}` (local engine, remote_ready == None)\n\n| Snapshot | WAV | Raw (pre-dictionary) | Final | Hit rule ids |\n|---|---|---|---|---|\n{rows}");
        use std::io::Write;
        std::fs::OpenOptions::new()
            .create(true)
            .append(true)
            .open(out.join("agent-loop.md"))
            .unwrap()
            .write_all(md.as_bytes())
            .unwrap();
        println!("{md}");
    }
}
