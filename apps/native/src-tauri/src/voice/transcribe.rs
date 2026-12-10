//! Lazy-loaded, cached speech engine (transcribe-rs): whisper.cpp with Metal, or Parakeet via ONNX Runtime.
//! One engine is loaded at a time; the registry's `EngineKind` picks which.

use super::{
    download,
    registry::{self, EngineKind, ModelDef},
    settings,
};
use serde::Serialize;
use std::{
    path::Path,
    sync::{Mutex, OnceLock},
    time::{Duration, Instant},
};
use transcribe_rs::{
    onnx::{
        parakeet::{ParakeetModel, ParakeetParams, TimestampGranularity},
        Quantization,
    },
    set_ort_accelerator,
    whisper_cpp::{WhisperEngine, WhisperInferenceParams},
    OrtAccelerator,
};

const IDLE_UNLOAD: Duration = Duration::from_secs(300);
const MIN_SAMPLES: usize = 4800; // 0.3 s at 16 kHz

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Transcript {
    pub text: String,
    pub duration_ms: u64,
    pub model: String,
    /// Whisper segments with start/end in seconds, cleaned like `text`. Empty when there was no speech.
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub segments: Vec<Segment>,
}

#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Segment {
    pub start_s: f32,
    pub end_s: f32,
    pub text: String,
}

enum Engine {
    Whisper(WhisperEngine),
    Parakeet(ParakeetModel),
}

struct Loaded {
    id: String,
    engine: Engine,
    last_used: Instant,
}

/// Parakeet has no per-call segmenting, so long audio is cut into chunks at the quietest moment near the
/// limit (attention cost grows with length; whisper.cpp does its own 30 s windowing).
const PARAKEET_CHUNK_MAX: usize = 40 * 16_000;
const PARAKEET_CHUNK_SEARCH: usize = 10 * 16_000;

/// Accelerator for ONNX Runtime (Parakeet). CPU on purpose: measured 3x faster and no less accurate than CoreML (ort-coreml) on the 49-clip set. Set explicitly so it never depends on compiled-in crate features.
const ORT_ACCELERATOR: OrtAccelerator = OrtAccelerator::CpuOnly;

/// One structured line on stderr, which the app redirects into ~/Library/Logs/Freddai/native.log
/// (same path as the `companion.server.*` lines). Never put transcript text in `fields`.
pub(crate) fn log_event(name: &str, fields: &str) {
    let ts = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis())
        .unwrap_or(0);
    eprintln!("{name} ts={ts} {}", fields.replace(['\n', '\r'], " "));
}

static ENGINE: Mutex<Option<Loaded>> = Mutex::new(None);
static REAPER: OnceLock<()> = OnceLock::new();

fn ensure_reaper() {
    REAPER.get_or_init(|| {
        let _ = std::thread::Builder::new()
            .name("voice-idle-unload".into())
            .spawn(|| loop {
                std::thread::sleep(Duration::from_secs(30));
                let mut g = ENGINE.lock().unwrap_or_else(|p| p.into_inner());
                if g.as_ref()
                    .map(|l| l.last_used.elapsed() > IDLE_UNLOAD)
                    .unwrap_or(false)
                {
                    log_event("voice.unload", "reason=idle");
                    *g = None;
                }
            });
    });
}

/// Int8 export. Test builds can set STT_PARAKEET_QUANT=fp32 to benchmark the full-precision files.
fn parakeet_quantization() -> Quantization {
    #[cfg(test)]
    if std::env::var("STT_PARAKEET_QUANT").as_deref() == Ok("fp32") {
        return Quantization::FP32;
    }
    Quantization::Int8
}

fn load_engine(root: &Path, m: &ModelDef) -> Result<Engine, String> {
    match m.engine {
        EngineKind::Whisper => {
            let file = m
                .files
                .first()
                .ok_or_else(|| format!("{} has no model file", m.name))?;
            WhisperEngine::load(&download::file_path(root, m, file))
                .map(Engine::Whisper)
                .map_err(|e| format!("Could not load voice model {}: {e}", m.name))
        }
        EngineKind::Parakeet => {
            set_ort_accelerator(ORT_ACCELERATOR);
            ParakeetModel::load(&download::model_dir(root, m.id), &parakeet_quantization())
                .map(Engine::Parakeet)
                .map_err(|e| format!("Could not load voice model {}: {e}", m.name))
        }
    }
}

fn load_into(g: &mut Option<Loaded>, root: &Path, id: &str) -> Result<(), String> {
    if g.as_ref().map(|l| l.id == id).unwrap_or(false) {
        return Ok(());
    }
    *g = None;
    let m = registry::find(id).ok_or_else(|| format!("Unknown voice model \"{id}\""))?;
    let started = Instant::now();
    let engine = load_engine(root, m).map_err(|e| {
        log_event(
            "voice.load.failed",
            &format!(
                "model={id} engine={} elapsed_ms={} error={e}",
                m.engine.as_str(),
                started.elapsed().as_millis()
            ),
        );
        e
    })?;
    log_event(
        "voice.load",
        &format!(
            "model={id} engine={} elapsed_ms={}",
            m.engine.as_str(),
            started.elapsed().as_millis()
        ),
    );
    *g = Some(Loaded {
        id: id.to_string(),
        engine,
        last_used: Instant::now(),
    });
    ensure_reaper();
    Ok(())
}

/// Load the active model in a background thread so the next transcription is fast.
pub fn warm(root: &Path) {
    if super::connections::remote_ready(root)
        .ok()
        .flatten()
        .is_some()
    {
        return;
    }
    let root = root.to_path_buf();
    let _ = std::thread::Builder::new()
        .name("voice-warm".into())
        .spawn(move || {
            let id = match super::ready(&root) {
                Ok(id) => id,
                Err(_) => return,
            };
            let mut g = ENGINE.lock().unwrap_or_else(|p| p.into_inner());
            if let Err(e) = load_into(&mut g, &root, &id) {
                log_event("voice.warm.failed", &format!("model={id} error={e}"));
            }
        });
}

/// Drop the cached engine (e.g. when its model is deleted).
pub fn unload(id: &str) {
    let mut g = ENGINE.lock().unwrap_or_else(|p| p.into_inner());
    if g.as_ref().map(|l| l.id == id).unwrap_or(false) {
        *g = None;
    }
}

/// Drop any cached engine. Idempotent. Call before process exit: ggml-metal asserts in
/// its static destructors if a model is still loaded.
pub fn unload_all() {
    let mut g = ENGINE.lock().unwrap_or_else(|p| p.into_inner());
    *g = None;
}

/// Start/end sample ranges of at most `PARAKEET_CHUNK_MAX`, split where the signal is quietest in the last
/// `PARAKEET_CHUNK_SEARCH` samples of each window so words are not cut in half.
fn chunk_ranges(samples: &[f32]) -> Vec<(usize, usize)> {
    let mut out = vec![];
    let mut start = 0;
    while samples.len() - start > PARAKEET_CHUNK_MAX {
        let window_end = start + PARAKEET_CHUNK_MAX;
        let search_from = window_end - PARAKEET_CHUNK_SEARCH;
        const FRAME: usize = 800; // 50 ms
        let mut best = (f32::MAX, window_end);
        let mut i = search_from;
        while i + FRAME <= window_end {
            let e = rms(&samples[i..i + FRAME]);
            if e < best.0 {
                best = (e, i + FRAME / 2);
            }
            i += FRAME / 2;
        }
        out.push((start, best.1));
        start = best.1;
    }
    out.push((start, samples.len()));
    out
}

type RawOut = (String, Vec<(f32, f32, String)>);

fn run_engine(engine: &mut Engine, samples: &[f32], language: &str) -> Result<RawOut, String> {
    match engine {
        Engine::Whisper(e) => {
            let params = WhisperInferenceParams {
                language: if language == "auto" || language.is_empty() {
                    None
                } else {
                    Some(language.to_string())
                },
                ..WhisperInferenceParams::default()
            };
            let r = e
                .transcribe_with(samples, &params)
                .map_err(|e| format!("Transcription failed: {e}"))?;
            Ok((
                r.text.trim().to_string(),
                r.segments
                    .unwrap_or_default()
                    .into_iter()
                    .map(|s| (s.start, s.end, s.text))
                    .collect(),
            ))
        }
        Engine::Parakeet(e) => {
            // No language parameter exists for Parakeet: v3 detects the language, v2 is English only.
            let params = ParakeetParams {
                language: None,
                timestamp_granularity: Some(TimestampGranularity::Segment),
            };
            let mut text = String::new();
            let mut segments = vec![];
            for (from, to) in chunk_ranges(samples) {
                let offset = from as f32 / 16_000.0;
                let r = e
                    .transcribe_with(&samples[from..to], &params)
                    .map_err(|e| format!("Transcription failed: {e}"))?;
                let t = r.text.trim();
                if !t.is_empty() {
                    if !text.is_empty() {
                        text.push(' ');
                    }
                    text.push_str(t);
                }
                segments.extend(
                    r.segments
                        .unwrap_or_default()
                        .into_iter()
                        .map(|s| (s.start + offset, s.end + offset, s.text)),
                );
            }
            Ok((text, segments))
        }
    }
}

/// Blocking. `samples` must be 16 kHz mono.
pub fn transcribe_samples(root: &Path, samples: &[f32]) -> Result<Transcript, String> {
    let id = super::ready(root)?;
    let settings = settings::load(root)?;
    let language = settings.language.clone();
    let duration_ms = samples.len() as u64 * 1000 / 16_000;
    if samples.len() < MIN_SAMPLES || rms(samples) < 1e-4 {
        return Ok(Transcript {
            text: String::new(),
            duration_ms,
            model: id,
            segments: vec![],
        });
    }
    if super::connections::remote_ready(root)?.is_some() {
        return super::connections::transcribe(root, samples);
    }
    let m =
        registry::find(&id).ok_or_else(|| format!("{id} is no longer offered, choose a model"))?;
    let started = Instant::now();
    let audio_s = duration_ms as f64 / 1000.0;
    let applied_language = if !m.applies_language() {
        "n/a".to_string()
    } else if language == "auto" || language.is_empty() {
        "auto".to_string()
    } else {
        language.clone()
    };
    let result = {
        let mut g = ENGINE.lock().unwrap_or_else(|p| p.into_inner());
        load_into(&mut g, root, &id).and_then(|()| {
            let loaded = g.as_mut().expect("engine loaded");
            let r = run_engine(&mut loaded.engine, samples, &language);
            loaded.last_used = Instant::now();
            r
        })
    };
    let (text, raw_segments) = result.map_err(|e| {
        log_event("voice.transcribe.failed", &format!("model={id} engine={} audio_s={audio_s:.2} elapsed_ms={} language={applied_language} error={e}", m.engine.as_str(), started.elapsed().as_millis()));
        e
    })?;
    let text = super::cleanup::clean_transcript(&text, settings.remove_filler_words);
    let segments: Vec<Segment> = raw_segments
        .into_iter()
        .map(|(start_s, end_s, t)| Segment {
            start_s,
            end_s,
            text: super::cleanup::clean_transcript(t.trim(), settings.remove_filler_words),
        })
        .filter(|s| !s.text.is_empty())
        .collect();
    log_event("voice.transcribe", &format!(
        "model={id} engine={} audio_s={audio_s:.2} elapsed_ms={} language={applied_language} chars={}",
        m.engine.as_str(),
        started.elapsed().as_millis(),
        text.chars().count()
    ));
    Ok(Transcript {
        text,
        duration_ms,
        model: id,
        segments,
    })
}

fn rms(s: &[f32]) -> f32 {
    (s.iter().map(|v| v * v).sum::<f32>() / s.len().max(1) as f32).sqrt()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn short_audio_is_one_chunk_and_long_audio_splits_at_quiet_points() {
        let short = vec![0.1f32; 30 * 16_000];
        assert_eq!(chunk_ranges(&short), vec![(0, short.len())]);
        // 100 s of loud signal with a quiet 50 ms gap at 35 s: the first cut must land in the gap.
        let mut long = vec![0.5f32; 100 * 16_000];
        for v in &mut long[35 * 16_000..35 * 16_000 + 800] {
            *v = 0.0;
        }
        let ranges = chunk_ranges(&long);
        assert!(ranges.len() >= 3);
        assert!(
            (ranges[0].1 as i64 - (35 * 16_000 + 400) as i64).abs() <= 400,
            "cut at {}",
            ranges[0].1
        );
        // Contiguous, covering, each at most the max.
        assert_eq!(ranges[0].0, 0);
        assert_eq!(ranges.last().unwrap().1, long.len());
        for w in ranges.windows(2) {
            assert_eq!(w[0].1, w[1].0);
        }
        assert!(ranges.iter().all(|(a, b)| b - a <= PARAKEET_CHUNK_MAX));
    }
}
