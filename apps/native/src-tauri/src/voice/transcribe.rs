//! Lazy-loaded, cached speech engine (transcribe-rs): whisper.cpp with Metal, or Parakeet via ONNX Runtime.
//! One engine is loaded at a time; the registry's `EngineKind` picks which.

use super::{
    download,
    phone_retry::RawOut,
    registry::{self, EngineKind, ModelDef},
    settings,
};
use freddai_core::voice_dictionary::DictionaryRule;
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
    /// Logging only (never serialized): what the engine returned before cleanup, and the decoded clip's level.
    #[serde(skip)]
    pub clip: ClipStats,
    /// Set only when a dictionary rule changed the text: the pre-dictionary text and segments (parallel to `segments`).
    #[serde(skip)]
    pub raw: Option<RawTranscript>,
    /// One-time "dictionary couldn't load" notice for plain dictation (set by `attach_dictionary_notice`; calls emit
    /// their own event instead). Shares the process-wide `OnceNotice`, so a call and dictation don't both nag.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub dictionary_notice: Option<String>,
}

/// Pre-dictionary transcript, kept for logging, call debug and replay evidence only.
#[derive(Debug, Clone, Default, PartialEq)]
pub struct RawTranscript {
    pub text: String,
    pub segments: Vec<String>,
}

/// Numbers about one decoded clip, for the `voice.transcribe` / `companion.transcribe` log lines (no audio is kept).
#[derive(Debug, Clone, Copy, Default)]
pub struct ClipStats {
    /// Characters the engine returned, before `clean_transcript` and before any transcript gate.
    pub raw_chars: usize,
    pub rms: f32,
    pub peak: f32,
}

impl ClipStats {
    pub fn of(samples: &[f32], raw_chars: usize) -> Self {
        Self {
            raw_chars,
            rms: rms(samples),
            peak: samples.iter().fold(0.0f32, |m, x| m.max(x.abs())),
        }
    }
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

/// While a call is active the engine must not idle-unload (a long AI reply or a long pause would otherwise cost a cold load).
/// The desktop call has an explicit start/stop; the phone has no call-start op, so each gated phone upload extends a lease.
const PHONE_CALL_LEASE: Duration = Duration::from_secs(15 * 60);
static DESKTOP_CALL: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);
static PHONE_CALL_UNTIL: Mutex<Option<Instant>> = Mutex::new(None);

pub fn set_desktop_call_active(active: bool) {
    DESKTOP_CALL.store(active, std::sync::atomic::Ordering::SeqCst);
}

/// Marks a phone call as live for `PHONE_CALL_LEASE`. Returns true when this started a new lease (prewarm then).
pub fn touch_phone_call() -> bool {
    let mut g = PHONE_CALL_UNTIL.lock().unwrap_or_else(|p| p.into_inner());
    let fresh = g.map(|t| t <= Instant::now()).unwrap_or(true);
    *g = Some(Instant::now() + PHONE_CALL_LEASE);
    fresh
}

pub fn call_active() -> bool {
    DESKTOP_CALL.load(std::sync::atomic::Ordering::SeqCst)
        || PHONE_CALL_UNTIL
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .is_some_and(|t| t > Instant::now())
}

/// Idle-unload decision, pure for tests.
fn should_unload(idle: Duration, call_active: bool) -> bool {
    !call_active && idle > IDLE_UNLOAD
}

/// Loads the active speech model now (blocking). Returns the ms spent (0 when it was already loaded).
pub fn load_active(root: &Path) -> Result<u64, String> {
    let id = super::ready(root)?;
    let started = Instant::now();
    let mut g = ENGINE.lock().unwrap_or_else(|p| p.into_inner());
    load_into(&mut g, root, &id)?;
    if let Some(l) = g.as_mut() {
        l.last_used = Instant::now();
    }
    Ok(started.elapsed().as_millis() as u64)
}
static REAPER: OnceLock<()> = OnceLock::new();

fn ensure_reaper() {
    REAPER.get_or_init(|| {
        let _ = std::thread::Builder::new()
            .name("voice-idle-unload".into())
            .spawn(|| loop {
                std::thread::sleep(Duration::from_secs(30));
                let mut g = ENGINE.lock().unwrap_or_else(|p| p.into_inner());
                if g.as_ref()
                    .map(|l| should_unload(l.last_used.elapsed(), call_active()))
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
    transcribe_with_phone_gate(root, samples, None)
}

pub(super) fn transcribe_with_phone_gate(
    root: &Path,
    samples: &[f32],
    phone: Option<(&str, super::silero::VoiceStats)>,
) -> Result<Transcript, String> {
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
            clip: ClipStats::of(samples, 0),
            raw: None,
            dictionary_notice: None,
        });
    }
    if super::connections::remote_ready(root)?.is_some() {
        let t = super::connections::transcribe(root, samples)?;
        return Ok(apply_dictionary(root, t));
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
            // Use the same already loaded engine under the same lock. No provider re-selection.
            let r = super::phone_retry::recognize(samples, &id, phone, |audio| {
                run_engine(&mut loaded.engine, audio, &language)
            });
            loaded.last_used = Instant::now();
            r
        })
    };
    let (text, raw_segments) = result.map_err(|e| {
        log_event("voice.transcribe.failed", &format!("model={id} engine={} audio_s={audio_s:.2} elapsed_ms={} language={applied_language} error={e}", m.engine.as_str(), started.elapsed().as_millis()));
        e
    })?;
    let raw_chars = text.chars().count();
    let text = super::cleanup::clean_transcript(&text, settings.remove_filler_words);
    let clip = ClipStats::of(samples, raw_chars);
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
        "model={id} engine={} audio_s={audio_s:.2} elapsed_ms={} language={applied_language} raw_chars={} chars={} rms={:.5} peak={:.5}",
        m.engine.as_str(),
        started.elapsed().as_millis(),
        clip.raw_chars,
        text.chars().count(),
        clip.rms,
        clip.peak
    ));
    Ok(apply_dictionary(
        root,
        Transcript {
            text,
            duration_ms,
            model: id,
            segments,
            clip,
            raw: None,
            dictionary_notice: None,
        },
    ))
}

/// Where dictionary rules come from. The host/primary Mac reads its own disk; a satellite fetches the host's rules,
/// so there is one dictionary per user.
pub(crate) trait RuleSource {
    fn rules(&self) -> Result<Vec<DictionaryRule>, String>;
}

pub(crate) struct DiskRules<'a>(pub &'a Path);
impl RuleSource for DiskRules<'_> {
    fn rules(&self) -> Result<Vec<DictionaryRule>, String> {
        freddai_core::voice_dictionary::list(self.0)
    }
}

/// Fetches the host's rules; the argument is how long this caller is willing to wait for the host.
pub(crate) type RuleFetch =
    Box<dyn Fn(Duration) -> Result<Vec<DictionaryRule>, String> + Send + Sync>;
const HOST_RULES_TTL: Duration = Duration::from_secs(10);
/// How long a transcription may wait for the host when there is no cached dictionary at all.
const HOST_FETCH_BLOCKING: Duration = Duration::from_secs(2);
/// Background refreshes (nobody is waiting) may take as long as the forwarding channel does.
const HOST_FETCH_BACKGROUND: Duration = Duration::from_secs(20);
/// After a failed fetch nobody retries for this long.
const HOST_FAIL_BACKOFF: Duration = Duration::from_secs(15);

/// Host rules fetched through `fetch`, cached in memory for `ttl`. Transcription never waits on a stale cache: it
/// serves the stale rules and refreshes in one background thread (single flight). It only blocks, for at most
/// `HOST_FETCH_BLOCKING`, when there is no cache at all. A failure is remembered for `HOST_FAIL_BACKOFF` (no
/// retries meanwhile), logged as `voice_dictionary_host_fetch_failed` and kept for `VoiceStatus.dictionary_error`.
/// It never reads the satellite's own `dictionary.json`.
pub(crate) struct HostRules {
    inner: std::sync::Arc<HostInner>,
}
struct HostInner {
    fetch: RuleFetch,
    ttl: Duration,
    backoff: Duration,
    state: Mutex<HostRulesState>,
}
#[derive(Default)]
struct HostRulesState {
    cached: Option<(Instant, Vec<DictionaryRule>)>,
    /// User-facing message for `dictionary_error`.
    error: Option<String>,
    /// The raw error of the last failed fetch.
    last_error: Option<String>,
    last_failure: Option<Instant>,
    in_flight: bool,
}
impl HostRulesState {
    fn fresh(&self, ttl: Duration) -> Option<Vec<DictionaryRule>> {
        self.cached
            .as_ref()
            .filter(|(at, _)| at.elapsed() < ttl)
            .map(|(_, r)| r.clone())
    }
    fn backing_off(&self, backoff: Duration) -> bool {
        self.last_failure.is_some_and(|at| at.elapsed() < backoff)
    }
}
impl HostInner {
    fn lock(&self) -> std::sync::MutexGuard<'_, HostRulesState> {
        self.state.lock().unwrap_or_else(|p| p.into_inner())
    }
    /// Runs the fetch (the caller already set `in_flight`), stores the outcome and clears `in_flight`.
    fn fetch_and_store(&self, timeout: Duration) -> Result<Vec<DictionaryRule>, String> {
        let result = (self.fetch)(timeout);
        let mut g = self.lock();
        g.in_flight = false;
        match result {
            Ok(rules) => {
                g.cached = Some((Instant::now(), rules.clone()));
                g.error = None;
                g.last_error = None;
                g.last_failure = None;
                Ok(rules)
            }
            Err(error) => {
                let using_cached = g.cached.is_some();
                log_event(
                    "voice_dictionary_host_fetch_failed",
                    &format!("error={error} using_cached={using_cached}"),
                );
                g.error = Some(format!(
                    "Could not load the voice dictionary from your original Mac: {error}{}",
                    if using_cached {
                        " (using the last rules received)"
                    } else {
                        " (dictionary not applied)"
                    }
                ));
                g.last_error = Some(error.clone());
                g.last_failure = Some(Instant::now());
                match &g.cached {
                    Some((_, rules)) => Ok(rules.clone()),
                    None => Err(error),
                }
            }
        }
    }
}
impl HostRules {
    pub(crate) fn new(fetch: RuleFetch, ttl: Duration) -> Self {
        Self::with_backoff(fetch, ttl, HOST_FAIL_BACKOFF)
    }
    fn with_backoff(fetch: RuleFetch, ttl: Duration, backoff: Duration) -> Self {
        Self {
            inner: std::sync::Arc::new(HostInner {
                fetch,
                ttl,
                backoff,
                state: Mutex::new(HostRulesState::default()),
            }),
        }
    }
    fn spawn_refresh(&self) {
        let inner = self.inner.clone();
        std::thread::spawn(move || {
            let _ = inner.fetch_and_store(HOST_FETCH_BACKGROUND);
        });
    }
    /// Start a background refresh unless the cache is fresh, one is already running or we are backing off.
    fn refresh_in_background(&self) {
        let mut g = self.inner.lock();
        if g.fresh(self.inner.ttl).is_some() || g.in_flight || g.backing_off(self.inner.backoff) {
            return;
        }
        g.in_flight = true;
        drop(g);
        self.spawn_refresh();
    }
    /// The last fetch error, if the most recent fetch failed.
    pub(crate) fn last_error(&self) -> Option<String> {
        self.inner.lock().error.clone()
    }
}
impl RuleSource for HostRules {
    fn rules(&self) -> Result<Vec<DictionaryRule>, String> {
        let mut g = self.inner.lock();
        if let Some(r) = g.fresh(self.inner.ttl) {
            return Ok(r);
        }
        let backing_off = g.backing_off(self.inner.backoff);
        if let Some((_, rules)) = &g.cached {
            let rules = rules.clone();
            let refresh = !g.in_flight && !backing_off;
            if refresh {
                g.in_flight = true;
            }
            drop(g);
            if refresh {
                self.spawn_refresh();
            }
            return Ok(rules);
        }
        if backing_off {
            return Err(g
                .last_error
                .clone()
                .unwrap_or_else(|| "the last fetch from the host failed".into()));
        }
        if g.in_flight {
            return Err("the dictionary is still being fetched from the host".into());
        }
        g.in_flight = true;
        drop(g);
        self.inner.fetch_and_store(HOST_FETCH_BLOCKING)
    }
}

static HOST_RULES: OnceLock<HostRules> = OnceLock::new();

/// Called once by the satellite app: from now on every dictionary read in this process goes to the host.
pub(crate) fn install_host_rules(fetch: RuleFetch) {
    let _ = HOST_RULES.set(HostRules::new(fetch, HOST_RULES_TTL));
}

/// `VoiceStatus.dictionary_error` without blocking the Settings poll: on a satellite it reports the last host fetch
/// error and refreshes a stale cache in the background.
pub(crate) fn dictionary_error(root: &Path) -> Option<String> {
    match HOST_RULES.get() {
        None => freddai_core::voice_dictionary::list(root).err(),
        Some(h) => {
            h.refresh_in_background();
            h.last_error()
        }
    }
}

/// Raises a user-visible notice at most once per process: `trip` on the first failure, `take` hands it to whoever
/// can show it (the voice call engine emits it as a `voice-call://notice`).
pub(crate) struct OnceNotice {
    shown: std::sync::atomic::AtomicBool,
    pending: std::sync::atomic::AtomicBool,
}
impl OnceNotice {
    pub(crate) const fn new() -> Self {
        Self {
            shown: std::sync::atomic::AtomicBool::new(false),
            pending: std::sync::atomic::AtomicBool::new(false),
        }
    }
    pub(crate) fn trip(&self) {
        use std::sync::atomic::Ordering::SeqCst;
        if !self.shown.swap(true, SeqCst) {
            self.pending.store(true, SeqCst);
        }
    }
    pub(crate) fn take(&self) -> bool {
        self.pending
            .swap(false, std::sync::atomic::Ordering::SeqCst)
    }
}

static DICTIONARY_NOTICE: OnceNotice = OnceNotice::new();
pub(crate) const DICTIONARY_NOTICE_TEXT: &str =
    "Voice dictionary couldn't load \u{2014} transcripts aren't being corrected (see Settings \u{2192} Voice)";

/// The one-time "dictionary couldn't load" notice, if a transcription hit that failure and nobody has been told yet.
pub(crate) fn take_dictionary_notice() -> Option<&'static str> {
    DICTIONARY_NOTICE.take().then_some(DICTIONARY_NOTICE_TEXT)
}

/// Dictation entry points: hand the one-time dictionary notice (if this process hasn't shown it yet) to the result.
pub(crate) fn attach_dictionary_notice(t: Transcript) -> Transcript {
    attach_notice(&DICTIONARY_NOTICE, t)
}
fn attach_notice(n: &OnceNotice, mut t: Transcript) -> Transcript {
    if n.take() {
        t.dictionary_notice = Some(DICTIONARY_NOTICE_TEXT.to_string());
    }
    t
}

/// Apply the voice dictionary to the transcript text and every segment. Rules load once per call. A dictionary that
/// cannot load keeps the raw transcript, logs `voice_dictionary_load_failed` and raises the one-time notice
/// (`take_dictionary_notice`); Settings shows it via `VoiceStatus.dictionary_error`. It never fails the
/// transcription. On a satellite the rules come from the host.
pub(crate) fn apply_dictionary(root: &Path, t: Transcript) -> Transcript {
    match HOST_RULES.get() {
        Some(h) => apply_with(h, t),
        None => apply_with(&DiskRules(root), t),
    }
}

/// `text` is authoritative: it is rewritten as one string, so a rule spanning a segment boundary applies there.
/// Segments are rewritten one by one (with the earlier segments as keepAfter context), so such a cross-boundary
/// match stays unrewritten in the segments. Voice calls only read `text`; show-and-tell uses segments for timed
/// lines and falls back to `text`.
pub(crate) fn apply_with(source: &dyn RuleSource, mut t: Transcript) -> Transcript {
    let rules = match source.rules() {
        Ok(r) => r,
        Err(e) => {
            log_event("voice_dictionary_load_failed", &format!("error={e}"));
            DICTIONARY_NOTICE.trip();
            return t;
        }
    };
    let main = freddai_core::voice_dictionary::apply(&rules, &t.text);
    let mut hits = main.hits;
    let mut preceding = String::new();
    let seg_applied: Vec<_> = t
        .segments
        .iter()
        .map(|s| {
            let a = freddai_core::voice_dictionary::apply_with_context(&rules, &preceding, &s.text);
            if !preceding.is_empty() {
                preceding.push(' ');
            }
            preceding.push_str(&s.text);
            a
        })
        .collect();
    if hits.is_empty() && seg_applied.iter().all(|a| a.hits.is_empty()) {
        return t;
    }
    for a in &seg_applied {
        hits.extend(a.hits.iter().cloned());
    }
    let raw = RawTranscript {
        text: std::mem::replace(&mut t.text, main.text),
        segments: t.segments.iter().map(|s| s.text.clone()).collect(),
    };
    for (s, a) in t.segments.iter_mut().zip(seg_applied) {
        s.text = a.text;
    }
    let mut ids: Vec<&str> = hits.iter().map(|h| h.rule_id.as_str()).collect();
    ids.sort_unstable();
    ids.dedup();
    log_event(
        "voice_dictionary_applied",
        &format!("before={:?} after={:?} rules={ids:?}", raw.text, t.text),
    );
    t.raw = Some(raw);
    t
}

fn rms(s: &[f32]) -> f32 {
    (s.iter().map(|v| v * v).sum::<f32>() / s.len().max(1) as f32).sqrt()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn idle_unload_is_held_off_during_a_call() {
        let long_idle = IDLE_UNLOAD + Duration::from_secs(1);
        assert!(should_unload(long_idle, false));
        assert!(
            !should_unload(long_idle, true),
            "an active call keeps the model loaded"
        );
        assert!(!should_unload(Duration::from_secs(1), false));
        // Phone lease: the first touch starts a lease, later ones extend it.
        assert!(touch_phone_call());
        assert!(!touch_phone_call());
        assert!(call_active());
    }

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

    fn tmp_root(name: &str) -> std::path::PathBuf {
        let r = std::env::temp_dir().join(format!("fr-dict-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&r);
        std::fs::create_dir_all(r.join("voice")).unwrap();
        r
    }

    fn transcript(text: &str) -> Transcript {
        Transcript {
            text: text.into(),
            duration_ms: 1000,
            model: "m".into(),
            segments: vec![Segment {
                start_s: 0.0,
                end_s: 1.0,
                text: text.into(),
            }],
            clip: ClipStats::default(),
            raw: None,
            dictionary_notice: None,
        }
    }

    #[test]
    fn dictionary_rewrites_text_and_segments_and_keeps_the_raw() {
        let root = tmp_root("apply");
        let t = apply_dictionary(&root, transcript("Open the RDS CLI now."));
        assert_eq!(t.text, "Open the Ardia CLI now.");
        assert_eq!(t.segments[0].text, "Open the Ardia CLI now.");
        let raw = t.raw.expect("raw kept");
        assert_eq!(raw.text, "Open the RDS CLI now.");
        assert_eq!(raw.segments, vec!["Open the RDS CLI now.".to_string()]);
        // keepAfter: AWS RDS CLI is genuine and untouched, and no raw is recorded for an unchanged transcript.
        let t = apply_dictionary(&root, transcript("Check the AWS RDS CLI docs."));
        assert_eq!(t.text, "Check the AWS RDS CLI docs.");
        assert!(t.raw.is_none());
    }

    #[test]
    fn disabled_dictionary_rule_is_not_applied() {
        let root = tmp_root("disabled");
        let rules = freddai_core::voice_dictionary::list(&root).unwrap();
        let rds = rules
            .iter()
            .find(|r| r.heard.eq_ignore_ascii_case("RDS CLI"))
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
        let t = apply_dictionary(&root, transcript("Open the RDS CLI now."));
        assert_eq!(t.text, "Open the RDS CLI now.");
        assert!(t.raw.is_none());
    }

    #[test]
    fn corrupt_dictionary_keeps_raw_text_and_is_surfaced_in_status() {
        let root = tmp_root("corrupt");
        std::fs::write(root.join("voice").join("dictionary.json"), "{ not json").unwrap();
        let t = apply_dictionary(&root, transcript("Open the RDS CLI now."));
        assert_eq!(
            t.text, "Open the RDS CLI now.",
            "transcription must not fail or rewrite"
        );
        assert!(t.raw.is_none());
        let err = crate::voice::status(&root)
            .dictionary_error
            .expect("status surfaces the dictionary error");
        assert!(err.contains("dictionary.json"), "{err}");
    }

    fn host_rule(heard: &str, preferred: &str) -> DictionaryRule {
        static N: std::sync::atomic::AtomicUsize = std::sync::atomic::AtomicUsize::new(0);
        let root = tmp_root(&format!(
            "rule-{}",
            N.fetch_add(1, std::sync::atomic::Ordering::SeqCst)
        ));
        let r = freddai_core::voice_dictionary::add(
            &root,
            freddai_core::voice_dictionary::RuleInput {
                heard: heard.into(),
                replacement: preferred.into(),
                enabled: None,
                keep_after: None,
            },
            "test",
        )
        .unwrap();
        r
    }

    fn counting_source(
        replies: Vec<Result<Vec<DictionaryRule>, String>>,
        ttl: Duration,
    ) -> (HostRules, std::sync::Arc<std::sync::atomic::AtomicUsize>) {
        let calls = std::sync::Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let c = calls.clone();
        let replies = Mutex::new(replies.into_iter());
        let src = HostRules::new(
            Box::new(move |_timeout| {
                c.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
                replies
                    .lock()
                    .unwrap()
                    .next()
                    .expect("unexpected extra fetch")
            }),
            ttl,
        );
        (src, calls)
    }

    #[test]
    fn host_rules_are_applied_and_cached_within_the_ttl() {
        let rule = host_rule("zorp wave", "Zorpwave");
        let (src, calls) = counting_source(vec![Ok(vec![rule])], Duration::from_secs(60));
        let a = apply_with(&src, transcript("Open zorp wave now."));
        let b = apply_with(&src, transcript("Open zorp wave now."));
        assert_eq!(a.text, "Open Zorpwave now.");
        assert_eq!(b.text, "Open Zorpwave now.");
        assert_eq!(
            calls.load(std::sync::atomic::Ordering::SeqCst),
            1,
            "second call must hit the cache"
        );
        assert!(src.last_error().is_none());
    }

    fn wait_until(what: &str, f: impl Fn() -> bool) {
        let t0 = Instant::now();
        while !f() {
            assert!(
                t0.elapsed() < Duration::from_secs(5),
                "timed out waiting for {what}"
            );
            std::thread::sleep(Duration::from_millis(5));
        }
    }

    #[test]
    fn stale_cache_is_served_immediately_and_refreshed_in_the_background() {
        let rule = host_rule("zorp wave", "Zorpwave");
        let new_rule = host_rule("zorp wave", "Zorp Wave 2");
        let gate = std::sync::Arc::new(std::sync::Barrier::new(2));
        let g = gate.clone();
        let calls = std::sync::Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let c = calls.clone();
        let replies = Mutex::new(vec![Ok(vec![new_rule]), Ok(vec![rule])]);
        let src = HostRules::new(
            Box::new(move |_| {
                if c.fetch_add(1, std::sync::atomic::Ordering::SeqCst) == 1 {
                    g.wait(); // the refresh blocks here until the test releases it
                }
                replies
                    .lock()
                    .unwrap()
                    .pop()
                    .expect("unexpected extra fetch")
            }),
            Duration::ZERO,
        );
        assert_eq!(
            apply_with(&src, transcript("Open zorp wave now.")).text,
            "Open Zorpwave now."
        );
        // Stale (ttl zero): returns the old rules without waiting on the blocked refresh, and only one fetch starts.
        for _ in 0..3 {
            assert_eq!(
                apply_with(&src, transcript("Open zorp wave now.")).text,
                "Open Zorpwave now."
            );
        }
        wait_until("refresh to start", || {
            calls.load(std::sync::atomic::Ordering::SeqCst) == 2
        });
        assert_eq!(
            calls.load(std::sync::atomic::Ordering::SeqCst),
            2,
            "single flight"
        );
        gate.wait();
        wait_until("refresh to land", || !src.inner.lock().in_flight);
        assert_eq!(
            apply_with(&src, transcript("Open zorp wave now.")).text,
            "Open Zorp Wave 2 now."
        );
    }

    #[test]
    fn host_fetch_failure_uses_cached_rules_backs_off_and_surfaces_the_error() {
        let rule = host_rule("zorp wave", "Zorpwave");
        let (src, calls) = counting_source(
            vec![Ok(vec![rule]), Err("host offline".into())],
            Duration::ZERO,
        );
        assert_eq!(
            apply_with(&src, transcript("Open zorp wave now.")).text,
            "Open Zorpwave now."
        );
        let t = apply_with(&src, transcript("Open zorp wave now."));
        assert_eq!(t.text, "Open Zorpwave now.", "stale rules still apply");
        wait_until("failed refresh", || src.inner.lock().last_failure.is_some());
        let err = src.last_error().expect("error surfaced");
        assert!(
            err.contains("host offline") && err.contains("last rules"),
            "{err}"
        );
        // Within the 15 s backoff nothing retries (the closure would panic on a third fetch).
        for _ in 0..3 {
            assert_eq!(
                apply_with(&src, transcript("Open zorp wave now.")).text,
                "Open Zorpwave now."
            );
        }
        src.refresh_in_background();
        std::thread::sleep(Duration::from_millis(50));
        assert_eq!(calls.load(std::sync::atomic::Ordering::SeqCst), 2);
    }

    #[test]
    fn failed_fetch_without_cache_does_not_retry_during_the_backoff() {
        let (src, calls) = counting_source(vec![Err("host offline".into())], Duration::ZERO);
        for _ in 0..3 {
            let t = apply_with(&src, transcript("Open zorp wave now."));
            assert_eq!(t.text, "Open zorp wave now.");
        }
        assert_eq!(calls.load(std::sync::atomic::Ordering::SeqCst), 1);
        // After the backoff has passed it tries again.
        let calls2 = std::sync::Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let c = calls2.clone();
        let src = HostRules::with_backoff(
            Box::new(move |_| {
                c.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
                Err("down".into())
            }),
            Duration::ZERO,
            Duration::from_millis(20),
        );
        let _ = src.rules();
        std::thread::sleep(Duration::from_millis(40));
        let _ = src.rules();
        assert_eq!(calls2.load(std::sync::atomic::Ordering::SeqCst), 2);
    }

    #[test]
    fn blocking_fetch_without_cache_uses_the_short_timeout() {
        let seen = std::sync::Arc::new(Mutex::new(Vec::new()));
        let s = seen.clone();
        let src = HostRules::new(
            Box::new(move |t| {
                s.lock().unwrap().push(t);
                Ok(vec![])
            }),
            Duration::ZERO,
        );
        src.rules().unwrap();
        assert_eq!(seen.lock().unwrap()[0], HOST_FETCH_BLOCKING);
        assert!(HOST_FETCH_BLOCKING <= Duration::from_secs(2));
        src.rules().unwrap(); // stale now: background refresh uses the long timeout
        wait_until("background fetch", || seen.lock().unwrap().len() == 2);
        assert_eq!(seen.lock().unwrap()[1], HOST_FETCH_BACKGROUND);
    }

    #[test]
    fn segments_get_the_previous_segments_as_keep_after_context() {
        let rule = freddai_core::voice_dictionary::list(&tmp_root("ctx")).unwrap();
        let t = Transcript {
            text: "Use the AWS RDS CLI today.".into(),
            duration_ms: 1000,
            model: "m".into(),
            segments: vec![
                Segment {
                    start_s: 0.0,
                    end_s: 1.0,
                    text: "Use the AWS".into(),
                },
                Segment {
                    start_s: 1.0,
                    end_s: 2.0,
                    text: "RDS CLI today.".into(),
                },
            ],
            clip: ClipStats::default(),
            raw: None,
            dictionary_notice: None,
        };
        let src = HostRules::new(Box::new(move |_| Ok(rule.clone())), Duration::from_secs(60));
        let out = apply_with(&src, t);
        assert_eq!(out.text, "Use the AWS RDS CLI today.");
        assert_eq!(
            out.segments[1].text, "RDS CLI today.",
            "kept in the segment too"
        );
        assert!(out.raw.is_none());
    }

    #[test]
    fn once_notice_fires_once_and_a_failed_load_trips_it() {
        let n = OnceNotice::new();
        assert!(!n.take());
        n.trip();
        n.trip();
        assert!(n.take());
        assert!(!n.take());
        n.trip();
        assert!(!n.take(), "already shown once in this process");
        // A failing load during transcription raises the process-wide notice exactly once.
        let (src, _) = counting_source(vec![Err("host offline".into())], Duration::ZERO);
        let _ = apply_with(&src, transcript("hello"));
        assert_eq!(take_dictionary_notice(), Some(DICTIONARY_NOTICE_TEXT));
        assert_eq!(take_dictionary_notice(), None);
    }

    #[test]
    fn failed_load_puts_the_notice_on_the_dictation_result_once() {
        let n = OnceNotice::new();
        n.trip();
        n.trip();
        let first = attach_notice(&n, transcript("hello"));
        assert_eq!(
            first.dictionary_notice.as_deref(),
            Some(DICTIONARY_NOTICE_TEXT)
        );
        let second = attach_notice(&n, transcript("again"));
        assert_eq!(second.dictionary_notice, None, "only once per process");
        let json = serde_json::to_value(&second).unwrap();
        assert!(json.get("dictionaryNotice").is_none());
        let json = serde_json::to_value(&first).unwrap();
        assert_eq!(json["dictionaryNotice"], DICTIONARY_NOTICE_TEXT);
    }

    #[test]
    fn host_fetch_failure_without_cache_keeps_raw_text_and_surfaces_the_error() {
        let (src, _) = counting_source(vec![Err("host offline".into())], Duration::ZERO);
        let t = apply_with(&src, transcript("Open zorp wave now."));
        assert_eq!(t.text, "Open zorp wave now.");
        assert!(t.raw.is_none());
        let err = src.last_error().expect("error surfaced");
        assert!(
            err.contains("host offline") && err.contains("not applied"),
            "{err}"
        );
    }
}
