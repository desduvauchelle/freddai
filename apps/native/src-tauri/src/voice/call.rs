//! Hands-free voice call: continuous mic capture, energy VAD segmentation, and
//! in-order local Whisper transcription. Plain Rust; events go out through an `Emit` closure
//! so there is no Tauri dependency here.

use super::recorder::{default_input_name, mic_error_kind, mic_silent_message, MIC_DENIED, MIC_RESTRICTED};
use super::mic_permission::{self, classify_silence, MicAuth, SilenceCause};
use super::transcript_gate::{self, classify, SegmentStats};
use coreaudio::audio_unit::audio_format::LinearPcmFlags;
use coreaudio::audio_unit::render_callback::{data, Args};
use coreaudio::audio_unit::{AudioUnit, Element, IOType, SampleFormat, Scope, StreamFormat};
use serde_json::{json, Value};
use std::collections::VecDeque;
use std::path::{Path, PathBuf};
use std::sync::{
    atomic::{AtomicBool, AtomicU64, AtomicUsize, Ordering},
    mpsc, Arc, Mutex,
};
use std::thread::JoinHandle;
use std::time::{Duration, Instant};

pub type Emit = Arc<dyn Fn(&str, Value) + Send + Sync>;

/// Shown when mic capture runs without echo cancellation.
const HALF_DUPLEX_NOTICE: &str =
    "Echo cancellation isn't available with this mic. Use headphones, or Freddy may hear itself.";
/// Shown when the voice model for onset confirmation cannot load or run (speech start is energy-only).
const ONSET_CONFIRM_NOTICE: &str =
    "Voice check unavailable: background noise may interrupt Freddy until it's restored.";
const RATE: usize = 16_000;
const WINDOW: usize = 320; // 20 ms
const WINDOW_MS: u32 = 20;
const PLAYBACK_START: Duration = Duration::from_millis(1250);
const HANGOVER_MS: u32 = 100; // gap tolerated before an unconfirmed candidate is dropped
const TAIL_KEEP_MS: u32 = 200;
pub(crate) const DEFAULT_MIN_SPEECH_MS: u32 = 120;
/// Voiced audio needed during trailing silence before it counts as resumed speech. Isolated
/// bursts shorter than this (clicks, key presses) do not reset the silence countdown.
const RESUME_SPEECH_MS: u32 = 200;
/// Unvoiced gap that forgets partially accumulated resume speech (syllable gaps are shorter).
const RESUME_GAP_MS: u32 = 80;
/// Unvoiced gaps shorter than this right after voiced audio are intra-utterance (syllable and
/// word gaps, soft consonants) and never start the silence countdown.
const HOLD_MS: u32 = 200;

// Noise floor: minimum statistics over a short-smoothed level.
const LEVEL_SMOOTH_MS: f32 = 60.0; // EMA time constant of the smoothed level
const SUBWINDOW_WINDOWS: u32 = 250 / WINDOW_MS; // 12 windows (240 ms) per minimum
const SUBWINDOW_KEEP: usize = 6; // 6 minima = ~1.5 s of history
const NOISE_BIAS: f32 = 1.5; // a minimum underestimates the mean level
const FLOOR_MIN: f32 = 1e-4;
const FLOOR_FALL_K: f32 = 0.2; // per 20 ms window: follow the room down quickly
const FLOOR_RISE_K: f32 = 0.05; // per 20 ms window: ...and up in a few hundred ms
const WARMUP_MS: u64 = 500; // no speech start until the floor has had time to settle
/// Speech start: level >= floor * ON_RATIO (12 dB over the floor; Tamias Duo uses 11 dB with a
/// speech gate and 14 dB energy-only, and this VAD has no speech gate).
const ON_RATIO: f32 = 4.0;
const ON_ABS: f32 = 0.00316; // -50 dBFS, Tamias Duo's minimum threshold
const ON_MAX: f32 = 0.03; // a very noisy room must still be able to trigger on normal speech
/// "Too quiet to transcribe": the utterance peak must reach floor * QUIET_RATIO, clamped.
const QUIET_RATIO: f32 = 4.0;
const QUIET_MIN: f32 = 0.0045;
/// Ceiling in louder rooms. Measured in a live call: six stray messages ("Yeah.", "Whoa.", ...) peaked
/// at 0.0026-0.0044, every real spoken question at 0.040-0.046.
const QUIET_MAX: f32 = 0.01;
/// Call-start calibration: ambient level is measured for this long before speech detection arms
/// (Tamias Duo: 1.5 s).
const CALIBRATION_MS: u32 = 1500;
/// The floor is the dB-mean of the quietest 1/CAL_LOW_FRACTION of the calibration frames, so
/// someone already talking over part of the window does not become the floor.
const CAL_LOW_FRACTION: usize = 3;
const CAL_FLOOR_MIN: f32 = 1e-4;
/// Never assume a floor above -40 dBFS: if the window was that loud it was probably the user.
const CAL_FLOOR_MAX: f32 = 0.01;
const SUSTAIN_RATIO: f32 = 1.3; // inside a segment: level >= floor * SUSTAIN_RATIO
const ABS_SUSTAIN: f32 = 0.002;
/// While a segment is open the floor may not exceed this fraction of the utterance's peak, so a
/// held vowel cannot raise the floor to speech level.
const FLOOR_PEAK_CAP: f32 = 0.3;
/// Inside a segment, a window is only voiced above this fraction of the speech peak.
const PEAK_SUSTAIN_FRAC: f32 = 0.12;
const PEAK_DECAY_MS: f32 = 3000.0; // time constant of the decaying speech peak
/// A level that never rises above `STEADY_PEAK_RATIO` x the 1.5 s minimum is steady (a fan, or a
/// held tone). After `STEADY_RELEASE_MS` of that the peak cap on the floor is lifted, so steady
/// noise that opened a segment cannot hold it open until the 60 s cut.
const STEADY_PEAK_RATIO: f32 = 2.5;
const STEADY_RELEASE_MS: u32 = 3000;

// ---------------------------------------------------------------------------------------------
// VAD / segmenter (pure)
// ---------------------------------------------------------------------------------------------

#[derive(Debug, Clone, Copy)]
pub struct VadConfig {
    pub silence_ms: u32,
    pub min_speech_ms: u32,
    pub preroll_ms: u32,
    pub max_segment_ms: u32,
}

impl VadConfig {
    pub fn new(silence_ms: u32, min_speech_ms: u32) -> Self {
        Self {
            silence_ms,
            min_speech_ms,
            preroll_ms: 300,
            max_segment_ms: 60_000,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum EndReason {
    Silence,
    MaxDuration,
}

impl EndReason {
    pub fn as_str(self) -> &'static str {
        match self {
            EndReason::Silence => "silence",
            EndReason::MaxDuration => "max_duration",
        }
    }
}

/// Why and how a segment ended; logged on every endpoint.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct EndInfo {
    pub reason: EndReason,
    pub floor_start: f32,
    pub floor_end: f32,
    pub sustain_end: f32,
    pub speech_peak: f32,
    pub level: f32,
    /// Silence that ended the segment (0 for a forced cut) and the pre-roll that was prepended to it, both in ms.
    pub silent_ms: u32,
    pub preroll_ms: u32,
}

/// Point-in-time view of the detector for periodic status logs.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct Diag {
    pub state: &'static str, // idle | speech | trailing
    pub level: f32,
    pub floor: f32,
    pub on: f32,
    pub sustain: f32,
    pub speech_peak: f32,
    pub silent_ms: u32,
}

#[derive(Debug, Clone, PartialEq)]
pub enum VadEvent {
    /// Ambient calibration finished; speech detection is now armed.
    Calibrated(Calibration),
    SpeechStart {
        at_ms: u64,
        info: StartInfo,
    },
    Segment {
        samples: Vec<f32>,
        duration_ms: u64,
        end: EndInfo,
    },
}

/// What the onset looked like when `SpeechStart` was announced; logged on `voice.call.speech_start`.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct StartInfo {
    /// Time from the first energy window of the candidate to the announcement.
    pub confirm_ms: u64,
    /// RMS and sample peak of the window that triggered the announcement, and the on-threshold in force.
    pub level: f32,
    pub peak: f32,
    pub on: f32,
    /// Silero evidence so far (`None` when confirmation was off or unavailable and the announcement was energy-only).
    pub max_prob: Option<f32>,
    pub voiced_ms: u64,
}

/// Side-channel facts the caller must log (kept out of `VadEvent` so the event stream is unchanged).
#[derive(Debug, Clone, PartialEq)]
pub enum VadNote {
    /// An energy candidate that held for `min_speech_ms` ended without voice evidence; no `SpeechStart` was sent.
    OnsetUnconfirmed {
        duration_ms: u64,
        peak: f32,
        avg_rms: f32,
        max_prob: f32,
        voiced_ms: u64,
    },
    PlaybackBurst {
        energy_ms: u32,
        longest_ms: u32,
        voiced_ms: u64,
    },
    /// The voice model could not be used; onsets fall back to energy-only. Emitted once per Segmenter.
    ConfirmUnavailable { reason: String },
}

/// Streaming source of per-frame speech probabilities (the seam for `silero::Stream`).
pub trait VoiceProbe: Send {
    /// Start a new candidate: forget audio and recurrent state.
    fn reset(&mut self);
    /// Feed 16 kHz samples; one probability per completed model frame.
    fn push(&mut self, samples: &[f32]) -> Result<Vec<f32>, String>;
    /// Duration of one returned probability.
    fn frame_ms(&self) -> u64 {
        32
    }
}

impl VoiceProbe for super::silero::Stream {
    fn reset(&mut self) {
        super::silero::Stream::reset(self)
    }
    fn push(&mut self, samples: &[f32]) -> Result<Vec<f32>, String> {
        super::silero::Stream::push(self, samples)
    }
}

/// Voice evidence needed before `SpeechStart`: this much audio with probability >= `prob`.
/// Tuned on the call-debug fixtures (see `onset_replay` in the tests below).
#[derive(Debug, Clone, Copy)]
pub struct ConfirmRule {
    pub prob: f32,
    pub voiced_ms: u64,
}

pub const CONFIRM_RULE: ConfirmRule = ConfirmRule {
    prob: super::silero::VOICE_PROB,
    voiced_ms: 64,
};

enum Confirm {
    /// Energy-only (today's rule): tests and the pure-logic callers.
    Off,
    Probe(Box<dyn VoiceProbe>),
    /// The probe failed (or never loaded): energy-only, already reported.
    Unavailable,
}

struct Seg {
    // Keep the strongest confirmed window for transcription; endpointing uses a decaying peak.
    confirmed_peak: f32,
    buf: Vec<f32>,
    run_ms: u32,
    during_start: bool,
    continuous_ms: u32,
    longest_ms: u32,
    resume_ms: u32,
    gap_ms: u32,
    silent_ms: u32,
    announced: bool,
    floor_start: f32,
    preroll_ms: u32,
    /// `total_samples` ms at the start of the first energy window.
    onset_ms: u64,
    /// Voice evidence reached (always true without a probe).
    voice_ok: bool,
    probe_voiced_ms: u64,
    probe_max_prob: f32,
    probed: bool,
    raw_peak: f32,
    rms_sum: f32,
    windows: u32,
}

pub struct Segmenter {
    cfg: VadConfig,
    playback_starting: bool,
    carry: Vec<f32>,
    preroll: VecDeque<Vec<f32>>,
    floor: f32,
    low_band: f32,
    total_samples: u64,
    seg: Option<Seg>,
    lvl: f32,
    lvl_init: bool,
    sub_count: u32,
    sub_min: f32,
    minima: VecDeque<f32>,
    speech_peak: f32,
    steady_ms: u32,
    calibrated: bool,
    cal_levels: Vec<f32>,
    confirm: Confirm,
    rule: ConfirmRule,
    notes: Vec<VadNote>,
}

fn rms(s: &[f32]) -> f32 {
    (s.iter().map(|v| v * v).sum::<f32>() / s.len().max(1) as f32).sqrt()
}

const INITIAL_FLOOR: f32 = 0.003;
/// Relative floor change (checked once a second) that is worth a `voice.call.floor_update` line.
const FLOOR_LOG_CHANGE: f32 = 0.25;

/// Ambient floor from the frame RMS values of the calibration window: mean (in dB) of the
/// quietest third, clamped to `[CAL_FLOOR_MIN, CAL_FLOOR_MAX]`.
pub fn calibrate_floor(levels: &[f32]) -> f32 {
    if levels.is_empty() {
        return INITIAL_FLOOR;
    }
    let mut sorted: Vec<f32> = levels.iter().map(|v| v.max(1e-5)).collect();
    sorted.sort_by(|a, b| a.total_cmp(b));
    let n = (sorted.len() / CAL_LOW_FRACTION).max(1);
    let mean_db = sorted[..n].iter().map(|v| 20.0 * v.log10()).sum::<f32>() / n as f32;
    10f32
        .powf(mean_db / 20.0)
        .clamp(CAL_FLOOR_MIN, CAL_FLOOR_MAX)
}

/// Frame level that starts a speech candidate.
pub fn start_threshold(floor: f32) -> f32 {
    (floor * ON_RATIO).clamp(ON_ABS, ON_MAX)
}

/// Utterance peak below which a finished segment is "too quiet to transcribe".
pub fn quiet_threshold(floor: f32) -> f32 {
    (floor * QUIET_RATIO).clamp(QUIET_MIN, QUIET_MAX)
}

/// One-window update of the floor toward `target`: falls quickly, rises slowly.
pub fn floor_ema(floor: f32, target: f32) -> f32 {
    let k = if target < floor {
        FLOOR_FALL_K
    } else {
        FLOOR_RISE_K
    };
    (floor + (target - floor) * k).max(FLOOR_MIN)
}

/// Result of the call-start calibration, logged as `voice.call.calibrated`.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct Calibration {
    pub floor: f32,
    pub start_threshold: f32,
    pub quiet_threshold: f32,
    pub window_ms: u32,
}

impl Seg {
    // At playback startup, separated bursts can accumulate enough energy and Silero
    // evidence to interrupt. Accept a continuous word immediately, or twice the
    // usual energy duration across gaps. Never wait for a transcript or mute capture.
    fn can_interrupt(&self) -> bool {
        !self.during_start
            || self.longest_ms >= DEFAULT_MIN_SPEECH_MS
            || self.run_ms >= 2 * DEFAULT_MIN_SPEECH_MS
    }
}

impl Segmenter {
    /// Starts by measuring the room for `CALIBRATION_MS`; no speech is detected until then.
    pub fn new(cfg: VadConfig) -> Self {
        let mut s = Self::new_uncalibrated(cfg);
        s.calibrated = false;
        s
    }

    /// Skips calibration (fixed initial floor, 500 ms warm-up). Used by the pure-logic tests.
    pub fn new_uncalibrated(cfg: VadConfig) -> Self {
        Self {
            cfg,
            playback_starting: false,
            carry: Vec::new(),
            preroll: VecDeque::new(),
            floor: INITIAL_FLOOR,
            low_band: 0.0,
            total_samples: 0,
            seg: None,
            lvl: 0.0,
            lvl_init: false,
            sub_count: 0,
            sub_min: f32::MAX,
            minima: VecDeque::new(),
            speech_peak: 0.0,
            steady_ms: 0,
            calibrated: true,
            cal_levels: Vec::new(),
            confirm: Confirm::Off,
            rule: CONFIRM_RULE,
            notes: Vec::new(),
        }
    }

    /// Requires voice evidence from `probe` before `SpeechStart`. `Err` (model could not load) keeps the
    /// energy-only rule and queues one `VadNote::ConfirmUnavailable`.
    pub fn set_voice_probe(&mut self, probe: Result<Box<dyn VoiceProbe>, String>) {
        match probe {
            Ok(p) => self.confirm = Confirm::Probe(p),
            Err(reason) => {
                self.confirm = Confirm::Unavailable;
                self.notes.push(VadNote::ConfirmUnavailable { reason });
            }
        }
    }

    #[cfg(test)]
    pub fn set_confirm_rule(&mut self, rule: ConfirmRule) {
        self.rule = rule;
    }

    #[cfg(test)]
    /// True when onsets are announced on energy alone because the voice model was unavailable.
    pub fn confirm_unavailable(&self) -> bool {
        matches!(self.confirm, Confirm::Unavailable)
    }

    /// Notes queued since the last call.
    pub fn take_notes(&mut self) -> Vec<VadNote> {
        std::mem::take(&mut self.notes)
    }

    #[cfg(test)]
    /// Pre-calibrated segmenter at a known ambient floor (offline replay of clips that lack a calibration lead-in).
    pub fn new_with_floor(cfg: VadConfig, floor: f32) -> Self {
        let mut s = Self::new_uncalibrated(cfg);
        s.floor = floor.clamp(FLOOR_MIN, CAL_FLOOR_MAX);
        s.minima = std::iter::repeat_n(s.floor / NOISE_BIAS, SUBWINDOW_KEEP).collect();
        s.total_samples = WARMUP_MS * RATE as u64 / 1000;
        s
    }

    pub fn is_calibrated(&self) -> bool {
        self.calibrated
    }

    /// True once the current segment has passed min_speech_ms.
    pub fn in_speech(&self) -> bool {
        self.seg.as_ref().map(|s| s.announced).unwrap_or(false)
    }

    /// Drops any partial segment and pre-roll; keeps the learned noise floor.
    pub fn reset(&mut self) {
        self.carry.clear();
        self.preroll.clear();
        self.seg = None;
        self.low_band = 0.0;
        self.speech_peak = 0.0;
        self.steady_ms = 0;
    }

    /// Minimum of the smoothed level over the last ~1.5 s (including the running sub-window).
    fn min_stat(&self) -> f32 {
        self.minima
            .iter()
            .copied()
            .chain(std::iter::once(self.sub_min))
            .fold(f32::MAX, f32::min)
    }

    fn sustain_threshold(&self) -> f32 {
        (self.floor * SUSTAIN_RATIO)
            .max(ABS_SUSTAIN)
            .max(self.speech_peak * PEAK_SUSTAIN_FRAC)
    }

    pub fn diag(&self) -> Diag {
        let state = match &self.seg {
            None => "idle",
            Some(s) if s.silent_ms == 0 => "speech",
            Some(_) => "trailing",
        };
        Diag {
            state,
            level: self.lvl,
            floor: self.floor,
            on: start_threshold(self.floor),
            sustain: self.sustain_threshold(),
            speech_peak: self.speech_peak,
            silent_ms: self.seg.as_ref().map(|s| s.silent_ms).unwrap_or(0),
        }
    }

    fn end_info(
        &self,
        reason: EndReason,
        floor_start: f32,
        silent_ms: u32,
        preroll_ms: u32,
    ) -> EndInfo {
        EndInfo {
            silent_ms,
            preroll_ms,
            reason,
            floor_start,
            floor_end: self.floor,
            sustain_end: self.sustain_threshold(),
            speech_peak: self.seg.as_ref().map_or(0.0, |seg| seg.confirmed_peak),
            level: self.lvl,
        }
    }

    /// Feed 16 kHz mono samples of any length.
    pub fn feed(&mut self, frame: &[f32]) -> Vec<VadEvent> {
        let mut events = Vec::new();
        self.carry.extend_from_slice(frame);
        let mut offset = 0;
        while self.carry.len() - offset >= WINDOW {
            let w: Vec<f32> = self.carry[offset..offset + WINDOW].to_vec();
            offset += WINDOW;
            self.window(w, &mut events);
        }
        self.carry.drain(..offset);
        events
    }

    /// Smoothed level and its minimum statistics; then the noise floor follows the estimate.
    fn track_noise(&mut self, r: f32) {
        if self.lvl_init {
            self.lvl += (1.0 - (-(WINDOW_MS as f32) / LEVEL_SMOOTH_MS).exp()) * (r - self.lvl);
        } else {
            self.lvl = r;
            self.lvl_init = true;
        }
        self.sub_min = self.sub_min.min(self.lvl);
        self.sub_count += 1;
        if self.sub_count >= SUBWINDOW_WINDOWS {
            self.minima.push_back(self.sub_min);
            while self.minima.len() > SUBWINDOW_KEEP {
                self.minima.pop_front();
            }
            self.sub_count = 0;
            self.sub_min = f32::MAX;
        }
        let min_stat = self.min_stat();
        let estimate = (min_stat * NOISE_BIAS).max(FLOOR_MIN);
        let target = match &self.seg {
            None => estimate,
            Some(seg) => {
                let cap = if self.steady_ms >= STEADY_RELEASE_MS {
                    f32::MAX
                } else {
                    (self.speech_peak * FLOOR_PEAK_CAP).max(seg.floor_start)
                };
                estimate.clamp(seg.floor_start, cap)
            }
        };
        self.floor = floor_ema(self.floor, target);
        // Steady: the speech peak never stood out from the room minimum.
        if self.seg.is_some() && self.speech_peak < STEADY_PEAK_RATIO * min_stat {
            self.steady_ms = self.steady_ms.saturating_add(WINDOW_MS);
        } else {
            self.steady_ms = 0;
        }
    }

    fn window(&mut self, w: Vec<f32>, events: &mut Vec<VadEvent>) {
        let r = rms(&w);
        // A one-pole high-pass around 150 Hz rejects low-frequency handling and chair rumble.
        // Keep the original samples for Whisper, including the quiet leading and trailing sounds.
        let speech_power = w
            .iter()
            .map(|&sample| {
                self.low_band += 0.057 * (sample - self.low_band);
                (sample - self.low_band).powi(2)
            })
            .sum::<f32>()
            / WINDOW as f32;
        let speech_band = speech_power >= (r * 0.45).powi(2);
        self.total_samples += w.len() as u64;
        self.track_noise(r);
        if !self.calibrated {
            self.cal_levels.push(r);
            if self.cal_levels.len() as u32 * WINDOW_MS >= CALIBRATION_MS {
                let floor = calibrate_floor(&self.cal_levels);
                // Seed the minimum statistics so the tracker continues from the calibrated floor.
                self.floor = floor;
                self.minima = std::iter::repeat_n(floor / NOISE_BIAS, SUBWINDOW_KEEP).collect();
                self.sub_min = f32::MAX;
                self.sub_count = 0;
                self.cal_levels = Vec::new();
                self.calibrated = true;
                events.push(VadEvent::Calibrated(Calibration {
                    floor,
                    start_threshold: start_threshold(floor),
                    quiet_threshold: quiet_threshold(floor),
                    window_ms: CALIBRATION_MS,
                }));
            }
            return;
        }
        let on = start_threshold(self.floor);
        let sustain = self.sustain_threshold();
        let preroll_windows = (self.cfg.preroll_ms / WINDOW_MS) as usize;
        let max_samples = self.cfg.max_segment_ms as usize * RATE / 1000;
        let total_ms = self.total_samples * 1000 / RATE as u64;
        let lvl = self.lvl;
        let floor = self.floor;

        let Some(seg) = self.seg.as_mut() else {
            if r >= on && speech_band && total_ms >= WARMUP_MS {
                let preroll_ms = self.preroll.len() as u32 * WINDOW_MS;
                let mut buf: Vec<f32> = self.preroll.drain(..).flatten().collect();
                buf.extend_from_slice(&w);
                self.speech_peak = lvl;
                self.steady_ms = 0;
                let probed = matches!(self.confirm, Confirm::Probe(_));
                if let Confirm::Probe(p) = &mut self.confirm {
                    p.reset();
                }
                self.seg = Some(Seg {
                    confirmed_peak: lvl,
                    buf,
                    run_ms: WINDOW_MS,
                    during_start: self.playback_starting,
                    continuous_ms: WINDOW_MS,
                    longest_ms: WINDOW_MS,
                    resume_ms: 0,
                    gap_ms: 0,
                    silent_ms: 0,
                    announced: false,
                    floor_start: floor,
                    preroll_ms,
                    onset_ms: total_ms.saturating_sub(WINDOW_MS as u64),
                    voice_ok: !probed,
                    probe_voiced_ms: 0,
                    probe_max_prob: 0.0,
                    probed,
                    raw_peak: 0.0,
                    rms_sum: 0.0,
                    windows: 0,
                });
                if probed {
                    // Stream pre-roll + first window so the model has context before the energy onset.
                    if let Some(seg) = self.seg.as_mut() {
                        let samples = std::mem::take(&mut seg.buf);
                        probe_step(
                            &mut self.confirm,
                            &self.rule,
                            seg,
                            &samples,
                            &mut self.notes,
                        );
                        seg.buf = samples;
                    }
                }
                self.track_candidate(r, &w);
                self.maybe_announce(total_ms, r, &w, on, events);
            } else {
                self.preroll.push_back(w);
                while self.preroll.len() > preroll_windows {
                    self.preroll.pop_front();
                }
            }
            return;
        };

        seg.buf.extend_from_slice(&w);
        let voiced = r >= sustain && speech_band;
        if voiced && seg.silent_ms == 0 {
            // Peak of confirmed speech only, decaying slowly; bursts in trailing silence don't count.
            let decay = (-(WINDOW_MS as f32) / PEAK_DECAY_MS).exp();
            self.speech_peak = lvl.max(self.speech_peak * decay);
            seg.confirmed_peak = seg.confirmed_peak.max(lvl);
        }
        if !seg.announced {
            seg.raw_peak = w.iter().fold(seg.raw_peak, |m, v| m.max(v.abs()));
            seg.rms_sum += r;
            seg.windows += 1;
            if voiced {
                seg.silent_ms = 0;
                seg.run_ms += WINDOW_MS;
                seg.continuous_ms += WINDOW_MS;
                seg.longest_ms = seg.longest_ms.max(seg.continuous_ms);
            } else {
                seg.continuous_ms = 0;
                seg.silent_ms += WINDOW_MS;
            }
            if !seg.voice_ok {
                probe_step(&mut self.confirm, &self.rule, seg, &w, &mut self.notes);
            }
            if seg.silent_ms >= HANGOVER_MS || seg.buf.len() >= max_samples {
                // Cough/click that never reached min_speech_ms, or an energy candidate that never showed voice.
                if seg.run_ms >= self.cfg.min_speech_ms && seg.probed && !seg.voice_ok {
                    self.notes.push(VadNote::OnsetUnconfirmed {
                        duration_ms: seg.buf.len() as u64 * 1000 / RATE as u64,
                        peak: seg.raw_peak,
                        avg_rms: seg.rms_sum / seg.windows.max(1) as f32,
                        max_prob: seg.probe_max_prob,
                        voiced_ms: seg.probe_voiced_ms,
                    });
                }
                if seg.run_ms >= self.cfg.min_speech_ms && seg.voice_ok && !seg.can_interrupt() {
                    self.notes.push(VadNote::PlaybackBurst {
                        energy_ms: seg.run_ms,
                        longest_ms: seg.longest_ms,
                        voiced_ms: seg.probe_voiced_ms,
                    });
                }
                // A candidate that was being voice-checked keeps its tail as pre-roll for whatever follows, so a
                // dropped false start right before real speech does not eat the opening of that speech.
                let tail: Vec<f32> = if seg.probed {
                    std::mem::take(&mut seg.buf)
                } else {
                    Vec::new()
                };
                self.seg = None;
                self.speech_peak = 0.0;
                for win in tail.chunks_exact(WINDOW).rev().take(preroll_windows).rev() {
                    self.preroll.push_back(win.to_vec());
                }
            } else {
                self.maybe_announce(total_ms, r, &w, on, events);
            }
            return;
        }
        if voiced {
            let was_short_gap = seg.silent_ms == seg.gap_ms && seg.gap_ms < HOLD_MS;
            seg.gap_ms = 0;
            seg.resume_ms = (seg.resume_ms + WINDOW_MS).min(RESUME_SPEECH_MS);
            if was_short_gap || seg.silent_ms == 0 || seg.resume_ms >= RESUME_SPEECH_MS {
                seg.silent_ms = 0;
            } else {
                seg.silent_ms += WINDOW_MS;
            }
        } else {
            seg.gap_ms += WINDOW_MS;
            if seg.gap_ms >= RESUME_GAP_MS {
                seg.resume_ms = 0;
            }
            seg.silent_ms += WINDOW_MS;
        }
        // A candidate already in progress at the endpoint gets a chance to qualify.
        if seg.silent_ms >= self.cfg.silence_ms && seg.resume_ms == 0 {
            let (floor_start, silent_ms, preroll_ms) =
                (seg.floor_start, seg.silent_ms, seg.preroll_ms);
            let drop_ms = seg.silent_ms.saturating_sub(TAIL_KEEP_MS) as usize;
            let keep = seg.buf.len().saturating_sub(drop_ms * RATE / 1000);
            let mut samples = std::mem::take(&mut seg.buf);
            samples.truncate(keep);
            let end = self.end_info(EndReason::Silence, floor_start, silent_ms, preroll_ms);
            self.seg = None;
            self.speech_peak = 0.0;
            self.steady_ms = 0;
            self.preroll.clear();
            events.push(segment_event(samples, end));
        } else if seg.buf.len() >= max_samples {
            let (floor_start, preroll_ms) = (seg.floor_start, seg.preroll_ms);
            let samples = std::mem::take(&mut seg.buf);
            seg.silent_ms = 0;
            let end = self.end_info(EndReason::MaxDuration, floor_start, 0, preroll_ms);
            if let Some(seg) = self.seg.as_mut() {
                seg.confirmed_peak = 0.0;
            }
            events.push(segment_event(samples, end));
        }
    }

    /// Candidate statistics for the first (opening) window.
    fn track_candidate(&mut self, r: f32, w: &[f32]) {
        if let Some(seg) = self.seg.as_mut() {
            seg.raw_peak = w.iter().fold(seg.raw_peak, |m, v| m.max(v.abs()));
            seg.rms_sum += r;
            seg.windows += 1;
        }
    }

    /// `SpeechStart` once the energy rule (`min_speech_ms` of speech-band energy) AND the voice rule both hold.
    fn maybe_announce(
        &mut self,
        total_ms: u64,
        r: f32,
        w: &[f32],
        on: f32,
        events: &mut Vec<VadEvent>,
    ) {
        if let Some(seg) = self.seg.as_mut() {
            if !seg.announced
                && seg.run_ms >= self.cfg.min_speech_ms
                && seg.voice_ok
                && seg.can_interrupt()
            {
                seg.announced = true;
                events.push(VadEvent::SpeechStart {
                    at_ms: total_ms,
                    info: StartInfo {
                        confirm_ms: total_ms.saturating_sub(seg.onset_ms),
                        level: r,
                        peak: w.iter().fold(0.0f32, |m, v| m.max(v.abs())),
                        on,
                        max_prob: seg.probed.then_some(seg.probe_max_prob),
                        voiced_ms: seg.probe_voiced_ms,
                    },
                });
            }
        }
    }
}

/// Feeds candidate audio to the probe and updates the candidate's voice evidence. A probe error is reported
/// once, switches the call to energy-only, and lets the current candidate through (fail open, loudly).
fn probe_step(
    confirm: &mut Confirm,
    rule: &ConfirmRule,
    seg: &mut Seg,
    samples: &[f32],
    notes: &mut Vec<VadNote>,
) {
    let Confirm::Probe(p) = confirm else {
        seg.voice_ok = true;
        return;
    };
    match p.push(samples) {
        Ok(probs) => {
            let frame_ms = p.frame_ms();
            for prob in probs {
                seg.probe_max_prob = seg.probe_max_prob.max(prob);
                if prob >= rule.prob {
                    seg.probe_voiced_ms += frame_ms;
                }
            }
            if seg.probe_voiced_ms >= rule.voiced_ms {
                seg.voice_ok = true;
            }
        }
        Err(reason) => {
            notes.push(VadNote::ConfirmUnavailable { reason });
            *confirm = Confirm::Unavailable;
            seg.probed = false;
            seg.voice_ok = true;
        }
    }
}

fn segment_event(samples: Vec<f32>, end: EndInfo) -> VadEvent {
    let duration_ms = samples.len() as u64 * 1000 / RATE as u64;
    VadEvent::Segment {
        samples,
        duration_ms,
        end,
    }
}

// ---------------------------------------------------------------------------------------------
// Streaming area-average resampler (device rate -> 16 kHz)
// ---------------------------------------------------------------------------------------------

struct Resampler {
    ratio: f64,
    buf: Vec<f32>,
    pos: f64,
}

impl Resampler {
    fn new(from_rate: u32) -> Self {
        Self {
            ratio: from_rate as f64 / RATE as f64,
            buf: Vec::new(),
            pos: 0.0,
        }
    }

    fn push(&mut self, input: &[f32]) -> Vec<f32> {
        if (self.ratio - 1.0).abs() < 1e-9 {
            return input.to_vec();
        }
        self.buf.extend_from_slice(input);
        let mut out = Vec::new();
        while self.pos + self.ratio <= self.buf.len() as f64 {
            let (a, b) = (self.pos, self.pos + self.ratio);
            let mut sum = 0.0f64;
            let mut i = a.floor() as usize;
            while (i as f64) < b {
                let overlap = b.min(i as f64 + 1.0) - a.max(i as f64);
                sum += self.buf[i] as f64 * overlap;
                i += 1;
            }
            out.push((sum / self.ratio) as f32);
            self.pos = b;
        }
        let drop = (self.pos.floor() as usize).min(self.buf.len());
        self.buf.drain(..drop);
        self.pos -= drop as f64;
        out
    }
}

// ---------------------------------------------------------------------------------------------
// Session runtime
// ---------------------------------------------------------------------------------------------

struct Shared {
    emit: Emit,
    listening: AtomicBool,
    in_speech: AtomicBool,
    playback_started: Mutex<Option<Instant>>,
    /// True until the call-start ambient calibration is done. The UI treats engine state "idle"
    /// as its "Starting call" phase, so `refresh` reports "idle" while this is set.
    calibrating: AtomicBool,
    pending: AtomicUsize,
    last: Mutex<&'static str>,
}

impl Shared {
    fn playback_starting(&self, now: Instant) -> bool {
        self.playback_started
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .is_some_and(|start| now.saturating_duration_since(start) < PLAYBACK_START)
    }

    fn set(&self, state: &'static str, error: Option<&str>) {
        self.set_with_kind(state, error, None);
    }

    fn set_with_kind(&self, state: &'static str, error: Option<&str>, error_kind: Option<&str>) {
        let mut last = self.last.lock().unwrap_or_else(|p| p.into_inner());
        if *last == state && error.is_none() {
            return;
        }
        *last = state;
        eprintln!(
            "voice.call.state state={state}{}",
            error.map(|e| format!(" error={e}")).unwrap_or_default()
        );
        let payload = match error {
            Some(e) => match error_kind {
                Some(k) => json!({ "state": state, "error": e, "errorKind": k }),
                None => json!({ "state": state, "error": e }),
            },
            None => json!({ "state": state }),
        };
        (self.emit)("voice-call://state", payload);
    }

    fn refresh(&self) {
        let state = if !self.listening.load(Ordering::SeqCst) {
            "paused"
        } else if self.calibrating.load(Ordering::SeqCst) {
            "idle"
        } else if self.in_speech.load(Ordering::SeqCst) {
            "speech"
        } else if self.pending.load(Ordering::SeqCst) > 0 {
            "transcribing"
        } else {
            "listening"
        };
        self.set(state, None);
    }

    fn fail(&self, msg: &str) {
        let kind = mic_error_kind(msg);
        eprintln!("voice.call.error error={msg}{}", kind.map(|k| format!(" error_kind={k}")).unwrap_or_default());
        self.set_with_kind("error", Some(msg), kind);
    }
}

struct Session {
    id: u64,
    stop: Arc<AtomicBool>,
    control: mpsc::Sender<ListeningChange>,
    shared: Arc<Shared>,
    join: JoinHandle<()>,
}

struct ListeningChange {
    listening: bool,
    reply: mpsc::Sender<Result<(), String>>,
}

static SESSION: Mutex<Option<Session>> = Mutex::new(None);
static NEXT_SESSION: AtomicU64 = AtomicU64::new(1);

/// A session that ended itself via `fatal`: its thread may still be releasing the AudioUnit.
/// `start()` and `stop()` wait for it so two units are never alive at once.
static CLOSING: Mutex<Option<(u64, JoinHandle<()>)>> = Mutex::new(None);
const PREV_TEARDOWN_WAIT: Duration = Duration::from_secs(5);

fn park_closing(id: u64, join: JoinHandle<()>) {
    *CLOSING.lock().unwrap_or_else(|p| p.into_inner()) = Some((id, join));
}

/// Waits (polling `is_finished`, up to `max`) for a parked closing thread, then joins it.
/// Err carries the stuck session id; the handle stays parked so a later call can retry.
fn wait_prev_teardown(max: Duration) -> Result<(), u64> {
    let Some((id, join)) = CLOSING.lock().unwrap_or_else(|p| p.into_inner()).take() else {
        return Ok(());
    };
    let began = Instant::now();
    while !join.is_finished() && began.elapsed() < max {
        std::thread::sleep(Duration::from_millis(20));
    }
    let finished = join.is_finished();
    eprintln!(
        "voice.call.prev_teardown_wait id={id} waited_ms={} finished={finished}",
        began.elapsed().as_millis()
    );
    if finished {
        let _ = join.join();
        Ok(())
    } else {
        park_closing(id, join);
        Err(id)
    }
}

fn lock() -> std::sync::MutexGuard<'static, Option<Session>> {
    SESSION.lock().unwrap_or_else(|p| p.into_inner())
}

pub fn is_active() -> bool {
    lock().is_some()
}

type MicSamples = Vec<f32>;

fn map_err(context: &str, e: impl std::fmt::Display) -> String {
    let text = e.to_string();
    let lower = text.to_lowercase();
    if lower.contains("permission") || lower.contains("denied") || lower.contains("not authorized")
    {
        eprintln!("voice.call.mic_denied_by_error_text status={} context=\"{context}\" error=\"{text}\"", mic_permission::status().as_str());
        MIC_DENIED.to_string()
    } else {
        format!("{context}: {text}")
    }
}

/// Names and rates of the default input and output devices, for the mic-init failure log.
fn default_devices_summary() -> String {
    use cpal::traits::{DeviceTrait, HostTrait};
    let host = cpal::default_host();
    let describe = |d: Option<cpal::Device>, input: bool| -> String {
        let Some(d) = d else { return "none".into() };
        let name = d.name().unwrap_or_else(|e| format!("<name error {e}>"));
        let cfg = if input {
            d.default_input_config()
        } else {
            d.default_output_config()
        };
        match cfg {
            Ok(c) => format!(
                "{name} rate={} channels={}",
                c.sample_rate().0,
                c.channels()
            ),
            Err(e) => format!("{name} config_error={e}"),
        }
    };
    format!(
        "input=[{}] output=[{}] input_transport={}",
        describe(host.default_input_device(), true),
        describe(host.default_output_device(), false),
        default_input_transport().map_or("unknown".to_string(), transport_fourcc)
    )
}

/// kAudioDeviceTransportTypeBluetooth ('blue') and kAudioDeviceTransportTypeBluetoothLE ('blea').
const TRANSPORT_BLUETOOTH: u32 = 0x626c_7565;
const TRANSPORT_BLUETOOTH_LE: u32 = 0x626c_6561;

fn is_bluetooth_transport(t: u32) -> bool {
    t == TRANSPORT_BLUETOOTH || t == TRANSPORT_BLUETOOTH_LE
}

/// Four-character code as text ("blue"); non-printable bytes fall back to hex.
fn transport_fourcc(t: u32) -> String {
    let b = t.to_be_bytes();
    if b.iter().all(|c| c.is_ascii_graphic()) {
        String::from_utf8_lossy(&b).into_owned()
    } else {
        format!("0x{t:08x}")
    }
}

/// kAudioDevicePropertyTransportType of the default input device (None if it cannot be read).
fn default_input_transport() -> Option<u32> {
    use coreaudio::sys::{AudioObjectGetPropertyData, AudioObjectPropertyAddress};
    let id = coreaudio::audio_unit::macos_helpers::get_default_device_id(true)?;
    let addr = AudioObjectPropertyAddress {
        mSelector: 0x7472_616e, // kAudioDevicePropertyTransportType 'tran'
        mScope: 0x676c_6f62,    // kAudioObjectPropertyScopeGlobal 'glob'
        mElement: 0,            // kAudioObjectPropertyElementMain
    };
    let mut value: u32 = 0;
    let mut size = std::mem::size_of::<u32>() as u32;
    // SAFETY: `addr`, `value` and `size` are valid for the call; `value` is the 4-byte property type.
    let status = unsafe {
        AudioObjectGetPropertyData(
            id,
            &addr,
            0,
            std::ptr::null(),
            &mut size,
            &mut value as *mut u32 as *mut std::ffi::c_void,
        )
    };
    (status == 0).then_some(value)
}

/// Running totals of what the capture callback has delivered, for the stall log.
#[derive(Default, Clone, Copy, Debug, PartialEq)]
struct MicStats {
    callbacks: u64,
    frames: u64,
}

impl MicStats {
    fn record(&mut self, frames: usize) {
        self.callbacks += 1;
        self.frames += frames as u64;
    }
}

/// A no-samples stall on a VoiceProcessingIO unit is recoverable by reopening as plain HAL;
/// a stall on HAL (or after the one recovery) is fatal.
fn stall_recoverable(kind: Capture) -> bool {
    matches!(kind, Capture::Vpio(_))
}

/// Drops the AudioUnit on a detached thread: disposing a stalled VoiceProcessingIO unit can
/// hang forever and must never block the call thread. The receiver fires when disposal finishes.
fn reap_unit(unit: AudioUnit, id: u64, began: Instant) -> mpsc::Receiver<()> {
    let (done_tx, done_rx) = mpsc::channel();
    let handed = Instant::now();
    let spawned = std::thread::Builder::new()
        .name("voice-call-mic-reaper".into())
        .spawn(move || {
            drop(unit);
            eprintln!(
                "voice.call.mic_released id={id} elapsed_ms={} dispose_ms={}",
                began.elapsed().as_millis(),
                handed.elapsed().as_millis()
            );
            let _ = done_tx.send(());
        });
    if let Err(e) = spawned {
        // The closure (and unit) was dropped inline by the failed spawn.
        eprintln!("voice.call.mic_reaper_spawn_failed level=warn id={id} error=\"{e}\"");
    }
    done_rx
}

/// Sample rates a capture unit is asked to run at; anything outside is a bad device report.
fn usable_rate(rate: f64) -> Option<u32> {
    (8_000.0..=192_000.0)
        .contains(&rate)
        .then(|| rate.round() as u32)
}

#[derive(Clone, Copy, PartialEq, Debug)]
enum Capture {
    /// VoiceProcessingIO (echo cancellation) at this client rate.
    Vpio(u32),
    /// Plain HAL input on the default input device at its native rate/channels (no echo cancellation).
    Hal,
}

/// Client stream formats applied before `initialize()`: (scope, element, sample_rate).
/// VoiceProcessingIO has one client rate shared by both buses; leaving the speaker bus
/// (Input scope / Output element) at its 44.1 kHz stereo default makes `initialize()` fail
/// with -10875 (kAudioUnitErr_FailedInitialization) whenever the mic bus rate differs.
fn client_format_plan(kind: Capture, rate: u32) -> Vec<(Scope, Element, u32)> {
    let mut plan = vec![(Scope::Output, Element::Input, rate)];
    if matches!(kind, Capture::Vpio(_)) {
        plan.push((Scope::Input, Element::Output, rate));
    }
    plan
}

/// Numeric OSStatus and its symbolic name for a Core Audio error, for init-failure logs.
fn os_status_text(e: &coreaudio::Error) -> String {
    match e {
        coreaudio::Error::AudioUnit(a) => {
            format!("os_status={} os_status_name={a:?}", a.as_os_status())
        }
        other => format!("os_status=n/a os_status_name={other:?}"),
    }
}

/// Other-audio ducking applies by default under VoiceProcessingIO: Apple's AudioUnitProperties.h
/// documents the default as kAUVoiceIOOtherAudioDuckingLevelDefault ("typical voice chat").
/// Mirrors AUVoiceIOOtherAudioDuckingConfiguration { Boolean; UInt32 }.
#[repr(C)]
struct VoiceIoDucking {
    enable_advanced_ducking: u8,
    ducking_level: u32,
}
const VOICE_IO_DUCKING_CONFIG_PROPERTY: u32 = 2108; // kAUVoiceIOProperty_OtherAudioDuckingConfiguration (macOS 14+)
const VOICE_IO_DUCKING_LEVEL_MIN: u32 = 10; // kAUVoiceIOOtherAudioDuckingLevelMin

/// Shared "where is the mic open right now" holder, readable from `start()` when the open hangs.
type Progress = Arc<Mutex<String>>;

/// Tracks the current AudioUnit step: records it for error text, publishes it to `Progress`,
/// and logs it with the elapsed time since the open began.
struct Stepper {
    step: &'static str,
    attempt: usize,
    io: &'static str,
    kind: String,
    began: Instant,
    progress: Progress,
}

impl Stepper {
    fn new(
        progress: &Progress,
        began: Instant,
        attempt: usize,
        io: &'static str,
        kind: String,
    ) -> Self {
        Stepper {
            step: "create",
            attempt,
            io,
            kind,
            began,
            progress: progress.clone(),
        }
    }
    fn set(&mut self, step: &'static str) {
        self.step = step;
        let label = format!(
            "{}:{}:{} (attempt {})",
            self.io, self.kind, step, self.attempt
        );
        *self.progress.lock().unwrap_or_else(|p| p.into_inner()) = label;
        eprintln!(
            "voice.call.mic_step attempt={} io={} kind={} step={} elapsed_ms={}",
            self.attempt,
            self.io,
            self.kind,
            step,
            self.began.elapsed().as_millis()
        );
    }
}

fn build_unit(
    kind: Capture,
    tx: mpsc::Sender<MicSamples>,
    st: &mut Stepper,
) -> Result<(AudioUnit, u32), coreaudio::Error> {
    use coreaudio::sys::{
        kAudioOutputUnitProperty_EnableIO, kAudioUnitProperty_StreamFormat,
        AudioStreamBasicDescription,
    };
    let mut unit = match kind {
        Capture::Vpio(_) => {
            st.set("create");
            AudioUnit::new(IOType::VoiceProcessingIO)?
        }
        Capture::Hal => {
            st.set("create_hal");
            let id = coreaudio::audio_unit::macos_helpers::get_default_device_id(true).ok_or(
                coreaudio::Error::AudioUnit(coreaudio::error::AudioUnitError::InvalidProperty),
            )?;
            coreaudio::audio_unit::macos_helpers::audio_unit_from_device_id(id, true)?
        }
    };
    st.set("uninitialize");
    unit.uninitialize()?;
    st.set("enable_input_io");
    unit.set_property(
        kAudioOutputUnitProperty_EnableIO,
        Scope::Input,
        Element::Input,
        Some(&1u32),
    )?;
    let (rate, channels) = match kind {
        Capture::Vpio(r) => (r, 1u32),
        Capture::Hal => {
            st.set("read_device_format");
            let asbd: AudioStreamBasicDescription = unit.get_property(
                kAudioUnitProperty_StreamFormat,
                Scope::Input,
                Element::Input,
            )?;
            let rate = usable_rate(asbd.mSampleRate).ok_or(coreaudio::Error::AudioUnit(
                coreaudio::error::AudioUnitError::FormatNotSupported,
            ))?;
            (rate, 1u32) // the callback reads one non-interleaved channel; AUHAL converts the device's channels
        }
    };
    let format = StreamFormat {
        sample_rate: rate as f64,
        sample_format: SampleFormat::F32,
        flags: LinearPcmFlags::IS_FLOAT
            | LinearPcmFlags::IS_PACKED
            | LinearPcmFlags::IS_NON_INTERLEAVED,
        channels,
    };
    st.set("set_stream_format");
    for (scope, element, plan_rate) in client_format_plan(kind, rate) {
        let f = StreamFormat {
            sample_rate: plan_rate as f64,
            ..format
        };
        unit.set_property(
            kAudioUnitProperty_StreamFormat,
            scope,
            element,
            Some(&f.to_asbd()),
        )?;
    }
    if matches!(kind, Capture::Vpio(_)) {
        // Our TTS plays on its own output path; keep VoiceProcessingIO from ducking it more than needed.
        st.set("set_ducking");
        let cfg = VoiceIoDucking {
            enable_advanced_ducking: 0,
            ducking_level: VOICE_IO_DUCKING_LEVEL_MIN,
        };
        if let Err(e) = unit.set_property(
            VOICE_IO_DUCKING_CONFIG_PROPERTY,
            Scope::Global,
            Element::Output,
            Some(&cfg),
        ) {
            // Property needs macOS 14+; not fatal, but never silent.
            eprintln!(
                "voice.call.ducking_config_failed level=warn error=\"{e}\" {}",
                os_status_text(&e)
            );
        }
    }
    st.set("set_input_callback");
    unit.set_input_callback(move |mut args: Args<data::NonInterleaved<f32>>| {
        if let Some(samples) = args.data.channels_mut().next() {
            let _ = tx.send(samples.to_vec());
        }
        Ok(())
    })?;
    st.set("initialize");
    unit.initialize()?;
    st.set("start");
    unit.start()?;
    Ok((unit, rate))
}

fn default_input_rate() -> Option<u32> {
    use cpal::traits::{DeviceTrait, HostTrait};
    let cfg = cpal::default_host()
        .default_input_device()?
        .default_input_config()
        .ok()?;
    usable_rate(cfg.sample_rate().0 as f64)
}

struct Opened {
    unit: AudioUnit,
    rate: u32,
    /// `Some` when VoiceProcessingIO failed to open and plain capture runs instead (the user is told).
    fallback: Option<String>,
    kind: Capture,
}

/// Opens the mic. Returns `(unit, rate, fallback_reason)`; `fallback_reason` is `Some` when
/// echo cancellation (VoiceProcessingIO) could not be used and plain capture is running instead.
#[cfg(test)]
fn open_stream(
    tx: mpsc::Sender<MicSamples>,
    progress: &Progress,
) -> Result<(AudioUnit, u32, Option<String>), String> {
    open_stream_ex(tx, progress, false).map(|o| (o.unit, o.rate, o.fallback))
}

/// `hal_only` skips VoiceProcessingIO (stall recovery); Bluetooth inputs also skip it, silently,
/// because the headset does its own echo cancellation and VPIO stalls on its 24 kHz HFP input.
fn open_stream_ex(
    tx: mpsc::Sender<MicSamples>,
    progress: &Progress,
    hal_only: bool,
) -> Result<Opened, String> {
    let began = Instant::now();
    eprintln!("voice.call.mic_open_begin {}", default_devices_summary());
    let bluetooth = default_input_transport().filter(|t| is_bluetooth_transport(*t));
    if let Some(t) = bluetooth.filter(|_| !hal_only) {
        eprintln!(
            "voice.call.vpio_skipped reason=bluetooth_input transport={} {}",
            transport_fourcc(t),
            default_devices_summary()
        );
    }
    let skip_vpio = hal_only || bluetooth.is_some();
    // VoiceProcessingIO keeps the input available for barge-in during speaker playback.
    // Each step is labelled so a failure says which AudioUnit call returned the OSStatus.
    let mut attempts = Vec::new();
    if !skip_vpio {
        attempts.push(Capture::Vpio(48_000));
        if let Some(r) = default_input_rate().filter(|r| *r != 48_000) {
            attempts.push(Capture::Vpio(r));
        }
    }
    let mut first_failure: Option<String> = None;
    for (idx, kind) in attempts.into_iter().enumerate() {
        let mut st = Stepper::new(
            progress,
            began,
            idx + 1,
            "VoiceProcessingIO",
            format!("{kind:?}"),
        );
        st.set("create");
        match build_unit(kind, tx.clone(), &mut st) {
            Ok((unit, rate)) => {
                eprintln!(
                    "voice.call.mic_opened io=VoiceProcessingIO rate={rate} {}",
                    default_devices_summary()
                );
                return Ok(Opened {
                    unit,
                    rate,
                    fallback: None,
                    kind,
                });
            }
            Err(e) => {
                let step = st.step;
                eprintln!(
                    "voice.call.mic_init_failed io=VoiceProcessingIO kind={kind:?} step={step} error=\"{e}\" error_debug={e:?} {} {}",
                    os_status_text(&e),
                    default_devices_summary()
                );
                first_failure.get_or_insert_with(|| format!("vpio_{step}: {e}"));
            }
        }
    }
    let reason = first_failure.unwrap_or_default();
    let mut st = Stepper::new(
        progress,
        began,
        3,
        "HalOutput",
        format!("{:?}", Capture::Hal),
    );
    st.set("create_hal");
    match build_unit(Capture::Hal, tx, &mut st) {
        Ok((unit, rate)) => {
            let devices = default_devices_summary();
            eprintln!("voice.call.mic_opened io=HalOutput rate={rate} {devices}");
            // Deliberate HAL (Bluetooth skip, or stall recovery which announces itself) is not a failure fallback.
            let fallback = if skip_vpio {
                None
            } else {
                eprintln!("voice.call.vpio_fallback level=warn reason=\"{reason}\" io=HalOutput rate={rate} {devices}");
                Some(reason)
            };
            Ok(Opened {
                unit,
                rate,
                fallback,
                kind: Capture::Hal,
            })
        }
        Err(e) => {
            let step = st.step;
            eprintln!(
                "voice.call.mic_init_failed io=HalOutput step={step} error=\"{e}\" error_debug={e:?} {} vpio_reason=\"{reason}\" {}",
                os_status_text(&e),
                default_devices_summary()
            );
            Err(map_err(
                &format!(
                    "Could not start the microphone (step {step}; voice processing: {reason})"
                ),
                e,
            ))
        }
    }
}

/// Reads the real microphone authorization before the mic is opened; asks once when undetermined.
/// Runs on a blocking worker thread (never the capture loop), so waiting for the prompt is safe.
fn mic_preflight() -> Result<(), String> {
    let mut auth = mic_permission::status();
    eprintln!("voice.call.mic_permission status={} phase=preflight", auth.as_str());
    if auth == MicAuth::NotDetermined {
        auth = mic_permission::request_blocking(Duration::from_secs(120));
        eprintln!("voice.call.mic_permission status={} phase=requested", auth.as_str());
    }
    match auth {
        MicAuth::Denied | MicAuth::NotDetermined => Err(MIC_DENIED.to_string()),
        MicAuth::Restricted => Err(MIC_RESTRICTED.to_string()),
        MicAuth::Authorized | MicAuth::Unknown => Ok(()),
    }
}

pub fn start(
    root: &Path,
    emit: Emit,
    silence_ms: Option<u32>,
    min_speech_ms: Option<u32>,
) -> Result<(), String> {
    // Before the lock: the system prompt can wait on the user for a long time and must not block `is_active`.
    if !is_active() {
        mic_preflight()?;
    }
    let mut guard = lock();
    if guard.is_some() {
        return Err("A voice call is already running".into());
    }
    if super::recorder::is_recording() {
        return Err("Dictation is recording — finish it before starting a voice call".into());
    }
    if wait_prev_teardown(PREV_TEARDOWN_WAIT).is_err() {
        eprintln!("voice.call.start_failed reason=prev_teardown_stuck");
        return Err(
            "The previous call is still releasing the microphone — try again in a moment".into(),
        );
    }
    super::ready(root)?;
    let cfg = VadConfig::new(
        silence_ms.unwrap_or(1000).clamp(200, 10_000),
        min_speech_ms
            .unwrap_or(DEFAULT_MIN_SPEECH_MS)
            .clamp(100, 5_000),
    );
    let id = NEXT_SESSION.fetch_add(1, Ordering::Relaxed);
    let stop = Arc::new(AtomicBool::new(false));
    let shared = Arc::new(Shared {
        emit,
        listening: AtomicBool::new(true),
        in_speech: AtomicBool::new(false),
        playback_started: Mutex::new(None),
        calibrating: AtomicBool::new(true),
        pending: AtomicUsize::new(0),
        last: Mutex::new("idle"),
    });
    let (ready_tx, ready_rx) = mpsc::channel::<Result<(), String>>();
    let (control, changes) = mpsc::channel();
    let (t_stop, t_shared, t_root) = (stop.clone(), shared.clone(), root.to_path_buf());
    let progress: Progress = Arc::new(Mutex::new("not_started".to_string()));
    let t_progress = progress.clone();
    let start_began = Instant::now();
    let join = std::thread::Builder::new()
        .name("voice-call".into())
        .spawn(move || {
            run(
                id,
                t_root,
                cfg,
                t_stop,
                t_shared,
                ready_tx,
                changes,
                t_progress,
                start_began,
            )
        })
        .map_err(|e| format!("Could not start voice call thread: {e}"))?;
    match ready_rx.recv_timeout(Duration::from_secs(15)) {
        Ok(Ok(())) => {}
        Ok(Err(e)) => {
            let _ = join.join();
            eprintln!("voice.call.start_failed error={e}");
            return Err(e);
        }
        Err(_) => {
            stop.store(true, Ordering::SeqCst);
            let stuck_at = progress.lock().unwrap_or_else(|p| p.into_inner()).clone();
            eprintln!(
                "voice.call.start_failed reason=timeout stuck_at=\"{stuck_at}\" elapsed_ms={} {}",
                start_began.elapsed().as_millis(),
                default_devices_summary()
            );
            return Err(format!(
                "Timed out opening the microphone (stuck at {stuck_at})"
            ));
        }
    }
    super::transcribe::set_desktop_call_active(true);
    super::prewarm_call(root, "desktop");
    super::call_debug::begin_desktop(root);
    eprintln!(
        "voice.call.start silence_ms={} min_speech_ms={}",
        cfg.silence_ms, cfg.min_speech_ms
    );
    shared.refresh();
    *guard = Some(Session {
        id,
        stop,
        control,
        shared,
        join,
    });
    Ok(())
}

pub fn stop() -> Result<(), String> {
    let taken = lock().take();
    super::transcribe::set_desktop_call_active(false);
    if let Some(s) = taken {
        s.stop.store(true, Ordering::SeqCst);
        let _ = s.join.join();
        super::call_debug::end("desktop_call_stopped");
        eprintln!("voice.call.stop");
        s.shared.set("idle", None);
    }
    // A self-ended session may still be releasing the mic; stop() returns only once it is gone.
    if let Err(id) = wait_prev_teardown(PREV_TEARDOWN_WAIT) {
        eprintln!("voice.call.stop_incomplete reason=prev_teardown_stuck id={id}");
    }
    Ok(())
}

/// Logs a segmenter note; an unavailable voice model is also surfaced to the user (existing notice event).
fn log_vad_note(shared: &Shared, note: &VadNote) {
    match note {
        VadNote::PlaybackBurst {
            energy_ms,
            longest_ms,
            voiced_ms,
        } => {
            eprintln!("voice.call.playback_burst ts={} energy_ms={energy_ms} longest_ms={longest_ms} voiced_ms={voiced_ms}", epoch_ms());
            super::call_debug::event(
                "playback_burst",
                json!({
                    "energy_ms": energy_ms, "longest_ms": longest_ms, "voiced_ms": voiced_ms,
                }),
            );
        }
        VadNote::OnsetUnconfirmed {
            duration_ms,
            peak,
            avg_rms,
            max_prob,
            voiced_ms,
        } => {
            eprintln!("voice.call.onset_unconfirmed duration_ms={duration_ms} peak={peak:.5} avg_rms={avg_rms:.5} max_prob={max_prob:.3} voiced_ms={voiced_ms}");
            super::call_debug::event(
                "onset_unconfirmed",
                json!({"duration_ms": duration_ms, "peak": peak, "avg_rms": avg_rms, "max_prob": max_prob, "voiced_ms": voiced_ms}),
            );
        }
        VadNote::ConfirmUnavailable { reason } => {
            eprintln!("voice.call.onset_confirm_unavailable level=error reason=\"{}\" detail=\"speech start falls back to energy-only\"", reason.replace(['\n', '\r'], " "));
            super::call_debug::event("onset_confirm_unavailable", json!({"reason": reason}));
            (shared.emit)(
                "voice-call://half-duplex",
                json!({ "reason": "onset_confirm_unavailable", "message": ONSET_CONFIRM_NOTICE }),
            );
        }
    }
}

/// Wall clock in epoch milliseconds, for lines that are lined up against the speech helper's own timestamps.
fn epoch_ms() -> u128 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis())
        .unwrap_or(0)
}

/// Called on actual Mac playback events, independent of generation and queue time.
pub(crate) fn set_playback(active: bool) {
    if let Some(session) = lock().as_ref() {
        *session
            .shared
            .playback_started
            .lock()
            .unwrap_or_else(|p| p.into_inner()) = active.then(Instant::now);
    }
}

pub fn set_listening(listening: bool) -> Result<(), String> {
    let (reply, result) = mpsc::channel();
    {
        let guard = lock();
        let session = guard.as_ref().ok_or("No voice call is running")?;
        session
            .control
            .send(ListeningChange { listening, reply })
            .map_err(|_| "Microphone capture has stopped")?;
    }
    result
        .recv()
        .map_err(|_| "Microphone capture has stopped")?
}

/// Smart Turn context: a previous segment that ended less than this long before the current one started is prepended.
pub(crate) const TURN_CONTEXT_GAP_MS: u128 = 3_000;
/// Smart Turn only looks at the last 8 s at 16 kHz.
pub(crate) const TURN_TAIL_SAMPLES: usize = 8 * 16_000;

struct Job {
    id: u64,
    samples: Vec<f32>,
    duration_ms: u64,
    /// Epoch ms when the segment was cut (its end) and the VAD's smoothed peak; for `ev=voice_call_segment`.
    end_ts: u128,
    peak: f32,
    reason: &'static str,
    silent_ms: u32,
    preroll_ms: u32,
    floor_start: f32,
    floor_end: f32,
}

/// One structured line per segment: when it was heard, how loud, and what came of it (text, skipped or failed).
fn log_segment(job: &Job, result: &str, text: &str) {
    let avg = if job.samples.is_empty() {
        0.0
    } else {
        (job.samples.iter().map(|x| x * x).sum::<f32>() / job.samples.len() as f32).sqrt()
    };
    let clipped: String = text.chars().take(200).collect::<String>().replace('"', "'");
    eprintln!(
        "ev=voice_call_segment id={} start_ts={} end_ts={} duration_ms={} preroll_ms={} trailing_silence_ms={} end_reason={} forced_cut={} peak={:.5} avg_rms={:.5} floor_start={:.5} floor_end={:.5} whisper_confidence=unavailable result={result} chars={} text=\"{clipped}\"",
        job.id, job.end_ts.saturating_sub(job.duration_ms as u128), job.end_ts, job.duration_ms, job.preroll_ms, job.silent_ms, job.reason, job.reason == "max_duration", job.peak, avg, job.floor_start, job.floor_end, text.chars().count()
    );
}

/// Hands a finished segment to the transcriber, unless it is too quiet to be speech. A quiet
/// segment never touches `pending`, so the engine never enters "transcribing" for it (no cue) and
/// nothing is left to release. Returns false if the worker is gone.
fn dispatch_segment(shared: &Shared, job_tx: &mpsc::Sender<Job>, job: Job) -> bool {
    // Keep the historical ceiling in louder rooms, but admit quiet speech with
    // clear contrast against the room both before and after the utterance.
    super::call_debug::desktop_segment(job.id, &job.samples, job.duration_ms, job.reason);
    let floor = job.floor_start.max(job.floor_end);
    let threshold = quiet_threshold(floor);
    eprintln!("voice.call.segment_gate id={} peak={:.5} floor={:.5} threshold={:.5} start_threshold={:.5} accepted={}", job.id, job.peak, floor, threshold, start_threshold(floor), job.peak >= threshold);
    if job.peak < threshold {
        super::call_debug::event(
            "segment_skipped",
            json!({"id": job.id.to_string(), "source": "desktop", "reason": "quiet", "peak": job.peak, "floor": floor, "threshold": threshold}),
        );
        log_segment(&job, "skipped_quiet", "");
        eprintln!("voice.call.segment_skipped reason=quiet id={} duration_ms={} peak={:.5} floor={:.5} quiet_threshold={:.5} start_threshold={:.5}", job.id, job.duration_ms, job.peak, floor, threshold, start_threshold(floor));
        (shared.emit)(
            "voice-call://skipped",
            json!({ "id": job.id, "reason": "quiet", "durationMs": job.duration_ms }),
        );
        return true;
    }
    shared.pending.fetch_add(1, Ordering::SeqCst);
    if job_tx.send(job).is_err() {
        shared.pending.fetch_sub(1, Ordering::SeqCst);
        return false;
    }
    true
}

fn run(
    id: u64,
    root: PathBuf,
    cfg: VadConfig,
    stop: Arc<AtomicBool>,
    shared: Arc<Shared>,
    ready_tx: mpsc::Sender<Result<(), String>>,
    changes: mpsc::Receiver<ListeningChange>,
    progress: Progress,
    start_began: Instant,
) {
    let (tx, rx) = mpsc::channel::<MicSamples>();
    let mut rx = rx;
    let (mut stream, mut rate, fallback, mut kind) = match open_stream_ex(tx, &progress, false) {
        Ok(o) => (o.unit, o.rate, o.fallback, o.kind),
        Err(e) => {
            let _ = ready_tx.send(Err(e));
            return;
        }
    };
    if ready_tx.send(Ok(())).is_err() || stop.load(Ordering::SeqCst) {
        // start() already gave up (timeout) or stop() raced us: release the mic and exit now.
        eprintln!(
            "voice.call.mic_open_late elapsed_ms={}",
            start_began.elapsed().as_millis()
        );
        let _ = reap_unit(stream, id, start_began);
        return;
    }
    if let Some(reason) = &fallback {
        (shared.emit)(
            "voice-call://half-duplex",
            json!({ "reason": reason, "message": HALF_DUPLEX_NOTICE }),
        );
    }

    // Transcription never runs on the capture loop; jobs are processed strictly in order.
    let (job_tx, job_rx) = mpsc::channel::<Job>();
    let (w_stop, w_shared, w_root) = (stop.clone(), shared.clone(), root);
    let worker = std::thread::Builder::new().name("voice-call-transcribe".into()).spawn(move || {
        // Tail (<= 8 s) of the previous Silero-accepted segment and the epoch ms it ended, for Smart Turn context.
        let mut prev_tail: Option<(Vec<f32>, u128)> = None;
        while let Ok(job) = job_rx.recv() {
            let job_started = Instant::now();
            // Real-voice check before STT: loud non-speech (door slam) passes the energy VAD but not Silero.
            let mut not_voice = false;
            let mut silero_ms = 0u64;
            let mut voiced_ms: Option<u64> = None;
            if !w_stop.load(Ordering::SeqCst) {
                let silero_started = Instant::now();
                let silero_res = super::silero::analyze(&job.samples);
                silero_ms = silero_started.elapsed().as_millis() as u64;
                match silero_res {
                    Ok(v) => {
                        voiced_ms = Some(v.voiced_ms);
                        eprintln!("voice.call.voice_gate id={} voiced_ms={} max_prob={:.3} duration_ms={} accepted={}", job.id, v.voiced_ms, v.max_prob, job.duration_ms, v.is_voice());
                        if !v.is_voice() {
                            not_voice = true;
                            super::call_debug::event("transcript_ready", json!({"id": job.id.to_string(), "source": "desktop", "text": "", "empty": true, "gate_result": "not_voice", "turn_score": null, "audio_ms": job.duration_ms, "decode_ms": 0, "silero_ms": silero_ms, "parakeet_ms": 0, "smart_turn_ms": 0, "total_ms": job_started.elapsed().as_millis() as u64}));
                            log_segment(&job, "skipped_not_voice", "");
                            eprintln!("voice.call.segment_skipped reason=not_voice id={} duration_ms={} voiced_ms={} max_prob={:.3}", job.id, job.duration_ms, v.voiced_ms, v.max_prob);
                            (w_shared.emit)("voice-call://skipped", json!({ "id": job.id, "reason": "not_voice", "durationMs": job.duration_ms }));
                        }
                    }
                    // Fail open but loud: the segment still goes to STT.
                    Err(e) => eprintln!("voice.call.voice_gate_error id={} duration_ms={} error={}", job.id, job.duration_ms, e.replace(['\n', '\r'], " ")),
                }
            }
            // Silero (above) already rejected non-speech. Smart Turn v3 (end-of-turn probability) and Parakeet now run
            // CONCURRENTLY on the same samples. Smart Turn fails loud: on error the segment goes out with `turnComplete: null`.
            let mut turn_complete: Option<f32> = None;
            let run_turn = !not_voice && !w_stop.load(Ordering::SeqCst);
            let mut ctx: Vec<f32> = Vec::new();
            if run_turn {
                let start_ts = job.end_ts.saturating_sub(job.duration_ms as u128);
                if let Some((tail, prev_end)) = &prev_tail {
                    // Previous segment ended < 3 s before this one started: give the model that audio, with the gap as silence.
                    let gap_ms = start_ts.saturating_sub(*prev_end);
                    if gap_ms < TURN_CONTEXT_GAP_MS {
                        ctx.extend_from_slice(tail);
                        ctx.resize(ctx.len() + (gap_ms as usize) * 16, 0.0);
                    }
                }
                ctx.extend_from_slice(&job.samples);
            }
            let run_stt = !not_voice && !w_stop.load(Ordering::SeqCst);
            let (turn_res, result, turn_ms, stt_ms) = std::thread::scope(|sc| {
                let turn_h = run_turn.then(|| sc.spawn(|| {
                    let s = Instant::now();
                    (super::smart_turn::analyze(&ctx), s.elapsed().as_millis() as u64)
                }));
                let s = Instant::now();
                let result = if run_stt { Some(super::transcribe::transcribe_samples(&w_root, &job.samples)) } else { None };
                // First dictionary load failure in this process: tell the user once (the transcript itself stays raw).
                if let Some(message) = super::transcribe::take_dictionary_notice() {
                    (w_shared.emit)("voice-call://dictionary-notice", json!({ "message": message }));
                }
                let stt_ms = s.elapsed().as_millis() as u64;
                let (turn_res, turn_ms) = match turn_h {
                    Some(h) => h.join().map(|(r, ms)| (Some(r), ms)).unwrap_or((Some(Err("Smart Turn thread panicked".into())), 0)),
                    None => (None, 0),
                };
                (turn_res, result, turn_ms, stt_ms)
            });
            match turn_res {
                Some(Ok(v)) => {
                    turn_complete = Some(v.probability);
                    eprintln!("voice.call.turn_model id={} prob={:.3} elapsed_ms={} samples={}", job.id, v.probability, v.elapsed_ms, ctx.len());
                }
                Some(Err(e)) => eprintln!("voice.call.turn_model_error level=error id={} samples={} error={}", job.id, ctx.len(), e.replace(['\n', '\r'], " ")),
                None => {}
            }
            if run_turn {
                prev_tail = Some((ctx[ctx.len() - ctx.len().min(TURN_TAIL_SAMPLES)..].to_vec(), job.end_ts));
            }
            super::transcribe::log_event("voice.call.gated_timing", &format!("source=desktop id={} audio_ms={} decode_ms=0 silero_ms={silero_ms} parakeet_ms={stt_ms} smart_turn_ms={turn_ms} total_ms={}", job.id, job.duration_ms, job_started.elapsed().as_millis()));
            let mut failed = false;
            match result {
                None => {}
                Some(Ok(t)) => {
                    let text = t.text.trim();
                    let stats = SegmentStats {
                        duration_ms: Some(job.duration_ms),
                        peak: Some(job.peak),
                        floor: Some(job.floor_start.max(job.floor_end)),
                        voiced_ms,
                    };
                    let rejected = classify(text, &stats);
                    super::call_debug::event("transcript_ready", json!({"id": job.id.to_string(), "source": "desktop", "text": text, "raw_text": t.raw.as_ref().map(|r| r.text.trim()), "dictionary_applied": t.raw.is_some(), "empty": rejected.is_some() || text.is_empty(), "gate_result": if rejected.is_some() { "junk_transcript" } else { "ok" }, "turn_score": turn_complete, "audio_ms": job.duration_ms, "decode_ms": 0, "silero_ms": silero_ms, "parakeet_ms": stt_ms, "smart_turn_ms": turn_ms, "total_ms": job_started.elapsed().as_millis() as u64}));
                    if let Some(reason) = rejected {
                        let r = reason.as_str();
                        log_segment(&job, &format!("skipped_{r}"), text);
                        transcript_gate::log_drop(job.id, reason, &stats, text);
                        eprintln!("voice.call.segment_skipped reason={r} id={} duration_ms={}", job.id, job.duration_ms);
                        (w_shared.emit)("voice-call://skipped", json!({ "id": job.id, "reason": r, "durationMs": job.duration_ms }));
                    } else if !w_stop.load(Ordering::SeqCst) {
                        log_segment(&job, "text", text);
                        eprintln!("voice.call.segment id={} duration_ms={} chars={}", job.id, job.duration_ms, text.chars().count());
                        (w_shared.emit)("voice-call://segment", json!({ "id": job.id, "text": text, "durationMs": job.duration_ms, "turnComplete": turn_complete }));
                    }
                }
                Some(Err(e)) => {
                    failed = true;
                    super::call_debug::event("transcript_ready", json!({"id": job.id.to_string(), "source": "desktop", "text": "", "empty": true, "gate_result": "error", "error": e.to_string()}));
                    log_segment(&job, "transcription_failed", &e.to_string());
                    w_shared.pending.fetch_sub(1, Ordering::SeqCst);
                    w_shared.fail(&format!("Transcription failed: {e}"));
                }
            }
            if !failed {
                w_shared.pending.fetch_sub(1, Ordering::SeqCst);
                if !w_stop.load(Ordering::SeqCst) { w_shared.refresh(); }
            }
        }
    });

    let mut seg = Segmenter::new(cfg);
    // SpeechStart needs voice evidence: a private Silero stream, loaded now so no candidate pays for it.
    seg.set_voice_probe(super::silero::Stream::new().map(|s| Box::new(s) as Box<dyn VoiceProbe>));
    for note in seg.take_notes() {
        log_vad_note(&shared, &note);
    }
    let mut resampler = Resampler::new(rate);
    let mut next_id = 1u64;
    let (mut raw_total, mut raw_nonzero) = (0usize, false);
    let mut listening = true;
    let mut meter_samples = 0usize;
    let mut forced_notified = false;
    let mut last_diag = std::time::Instant::now();
    // Raw sample peak (max abs) since the last vad line: tells real silence from quiet speech next to the rms `level`.
    let mut window_peak = 0.0f32;
    let mut last_logged_floor = 0.0f32;
    let fatal = |msg: String| {
        shared.fail(&msg);
        let mut g = lock();
        if g.as_ref().map(|s| s.id == id).unwrap_or(false) {
            // Self-teardown: leave the error state visible; a later start() works again
            // once the thread has released the mic (start() waits on CLOSING).
            if let Some(sess) = g.take() {
                park_closing(sess.id, sess.join);
            }
        }
    };
    let mut last_input = std::time::Instant::now();
    let mut stats = MicStats::default();
    let mut stalled = false;
    let mut silent_reopened = false;
    loop {
        if stop.load(Ordering::SeqCst) {
            break;
        }
        if let Ok(change) = changes.try_recv() {
            let result = if change.listening == listening {
                Ok(())
            } else {
                let result = if change.listening {
                    stream.start()
                } else {
                    stream.stop()
                };
                result
                    .map_err(|e| {
                        map_err(
                            if change.listening {
                                "Could not resume the microphone"
                            } else {
                                "Could not pause the microphone"
                            },
                            e,
                        )
                    })
                    .map(|()| {
                        listening = change.listening;
                        shared.listening.store(listening, Ordering::SeqCst);
                        if !listening {
                            shared.in_speech.store(false, Ordering::SeqCst);
                            // Discard queued frames and the unfinished segment before opening the mic again.
                            while rx.try_recv().is_ok() {}
                            seg.reset();
                            resampler = Resampler::new(rate);
                            meter_samples = 0;
                            (shared.emit)("voice-call://level", json!({ "level": 0.0 }));
                        }
                        last_input = std::time::Instant::now();
                        eprintln!(
                            "ev=voice_call_listening {} ts={} changed=true",
                            if listening { "on" } else { "off" },
                            epoch_ms()
                        );
                        shared.refresh();
                    })
            };
            let _ = change.reply.send(result);
            continue;
        }
        let audio = match rx.recv_timeout(Duration::from_millis(25)) {
            Ok(_) if !listening => continue,
            Ok(samples) => {
                last_input = std::time::Instant::now();
                samples
            }
            Err(mpsc::RecvTimeoutError::Timeout)
                if listening && last_input.elapsed() > Duration::from_secs(5) =>
            {
                let since_ms = last_input.elapsed().as_millis();
                let vpio = stall_recoverable(kind);
                eprintln!(
                    "voice.call.{} level=warn callbacks={} samples={} since_last_ms={since_ms} kind={kind:?}",
                    if vpio { "vpio_stall" } else { "mic_stall" },
                    stats.callbacks,
                    stats.frames
                );
                if vpio {
                    // Reopen as plain HAL; the stalled unit goes to the reaper (its dispose may hang).
                    let (tx2, rx2) = mpsc::channel::<MicSamples>();
                    match open_stream_ex(tx2, &progress, true) {
                        Ok(o) => {
                            let old = std::mem::replace(&mut stream, o.unit);
                            let _ = reap_unit(old, id, start_began);
                            rx = rx2;
                            rate = o.rate;
                            kind = o.kind;
                            resampler = Resampler::new(rate);
                            meter_samples = 0;
                            last_input = std::time::Instant::now();
                            eprintln!("voice.call.vpio_fallback level=warn reason=stall io=HalOutput rate={rate} {}", default_devices_summary());
                            (shared.emit)(
                                "voice-call://half-duplex",
                                json!({ "reason": "vpio_stall", "message": HALF_DUPLEX_NOTICE }),
                            );
                            continue;
                        }
                        Err(e) => eprintln!(
                            "voice.call.vpio_fallback_failed level=warn reason=stall error=\"{e}\""
                        ),
                    }
                }
                stalled = true;
                fatal(if vpio {
                    "Voice-processing microphone stopped delivering samples".into()
                } else {
                    "Microphone stopped delivering samples".into()
                });
                break;
            }
            Err(mpsc::RecvTimeoutError::Timeout) => continue,
            Err(mpsc::RecvTimeoutError::Disconnected) => {
                fatal("Microphone stream ended unexpectedly".into());
                break;
            }
        };
        stats.record(audio.len());
        raw_total += audio.len();
        raw_nonzero |= audio.iter().any(|s| *s != 0.0);
        window_peak = audio.iter().fold(window_peak, |m, s| m.max(s.abs()));
        // Exact digital silence is either a missing permission or a device sending zeros: the real status decides.
        if !raw_nonzero && raw_total >= rate as usize * 2 {
            let auth = mic_permission::status();
            let device = default_input_name();
            let transport = default_input_transport().map_or("unknown".to_string(), transport_fourcc);
            let zero_ms = raw_total as u64 * 1000 / rate as u64;
            eprintln!(
                "voice.call.mic_silent level=error status={} device=\"{device}\" transport={transport} zero_ms={zero_ms} io={kind:?} reopened={silent_reopened}",
                auth.as_str()
            );
            match classify_silence(auth) {
                SilenceCause::PermissionDenied | SilenceCause::UnknownLegacyDenied => {
                    fatal(MIC_DENIED.into());
                    break;
                }
                SilenceCause::PermissionRestricted => {
                    fatal(MIC_RESTRICTED.into());
                    break;
                }
                SilenceCause::DeviceSilent if !silent_reopened => {
                    // Permission is granted: reopen the input once (plain HAL, as stall recovery does) and give it another window.
                    silent_reopened = true;
                    let (tx2, rx2) = mpsc::channel::<MicSamples>();
                    match open_stream_ex(tx2, &progress, true) {
                        Ok(o) => {
                            let old = std::mem::replace(&mut stream, o.unit);
                            let _ = reap_unit(old, id, start_began);
                            rx = rx2;
                            rate = o.rate;
                            kind = o.kind;
                            resampler = Resampler::new(rate);
                            meter_samples = 0;
                            raw_total = 0;
                            raw_nonzero = false;
                            last_input = std::time::Instant::now();
                            eprintln!("voice.call.mic_silent_reopen device=\"{device}\" io=HalOutput rate={rate}");
                            continue;
                        }
                        Err(e) => {
                            eprintln!("voice.call.mic_silent_reopen_failed level=error device=\"{device}\" error=\"{e}\"");
                            fatal(mic_silent_message(&device));
                            break;
                        }
                    }
                }
                SilenceCause::DeviceSilent => {
                    fatal(mic_silent_message(&device));
                    break;
                }
            }
        }
        meter_samples += audio.len();
        if meter_samples >= rate as usize / 20 {
            meter_samples = 0;
            (shared.emit)("voice-call://level", json!({ "level": rms(&audio) }));
        }
        // Latch at candidate onset so a burst cannot pass by straddling the boundary.
        seg.playback_starting = shared.playback_starting(Instant::now());
        let vad_events = seg.feed(&resampler.push(&audio));
        for note in seg.take_notes() {
            log_vad_note(&shared, &note);
        }
        for ev in vad_events {
            match ev {
                VadEvent::Calibrated(c) => {
                    eprintln!(
                        "voice.call.calibrated floor={:.5} start_threshold={:.5} quiet_threshold={:.5} window_ms={}",
                        c.floor, c.start_threshold, c.quiet_threshold, c.window_ms
                    );
                    last_logged_floor = c.floor;
                    shared.calibrating.store(false, Ordering::SeqCst);
                    shared.refresh();
                }
                VadEvent::SpeechStart { at_ms, info } => {
                    eprintln!(
                        "voice.call.speech_start at_ms={at_ms} ts={} confirm_ms={} level={:.5} peak={:.5} on={:.5} max_prob={} voiced_ms={}",
                        epoch_ms(), info.confirm_ms, info.level, info.peak, info.on,
                        info.max_prob.map_or("none".to_string(), |p| format!("{p:.3}")), info.voiced_ms
                    );
                    (shared.emit)(
                        "voice-call://speech-start",
                        json!({ "atMs": at_ms, "confirmedAtMs": epoch_ms() }),
                    );
                }
                VadEvent::Segment {
                    samples,
                    duration_ms,
                    end,
                } => {
                    let sid = next_id;
                    next_id += 1;
                    eprintln!(
                        "voice.call.endpoint id={sid} reason={} duration_ms={duration_ms} floor_start={:.5} floor_end={:.5} sustain_end={:.5} speech_peak={:.5} level={:.5} start_threshold={:.5} quiet_threshold={:.5}",
                        end.reason.as_str(), end.floor_start, end.floor_end, end.sustain_end, end.speech_peak, end.level,
                        start_threshold(end.floor_start), quiet_threshold(end.floor_start.max(end.floor_end))
                    );
                    if end.reason == EndReason::MaxDuration {
                        eprintln!("voice.call.endpoint_forced level=warn id={sid} duration_ms={duration_ms} detail=\"no end of speech detected, segment force-cut\"");
                        if !forced_notified {
                            forced_notified = true;
                            (shared.emit)("voice-call://notice", json!({ "kind": "forced_cut" }));
                        }
                    }
                    let job = Job {
                        id: sid,
                        samples,
                        duration_ms,
                        end_ts: epoch_ms(),
                        peak: end.speech_peak,
                        reason: end.reason.as_str(),
                        silent_ms: end.silent_ms,
                        preroll_ms: end.preroll_ms,
                        floor_start: end.floor_start,
                        floor_end: end.floor_end,
                    };
                    if !dispatch_segment(&shared, &job_tx, job) {
                        fatal("Transcription worker stopped unexpectedly".into());
                    }
                }
            }
        }
        if last_diag.elapsed() >= Duration::from_secs(1) {
            last_diag = std::time::Instant::now();
            let d = seg.diag();
            eprintln!(
                "voice.call.vad state={} level={:.5} peak={:.5} floor={:.5} on={:.5} sustain={:.5} speech_peak={:.5} silent_ms={}",
                d.state, d.level, window_peak, d.floor, d.on, d.sustain, d.speech_peak, d.silent_ms
            );
            window_peak = 0.0;
            if seg.is_calibrated()
                && last_logged_floor > 0.0
                && (d.floor / last_logged_floor - 1.0).abs() >= FLOOR_LOG_CHANGE
            {
                eprintln!(
                    "voice.call.floor_update floor={:.5} prev={:.5} start_threshold={:.5} quiet_threshold={:.5}",
                    d.floor, last_logged_floor, start_threshold(d.floor), quiet_threshold(d.floor)
                );
                last_logged_floor = d.floor;
            }
        }
        if seg.in_speech() != shared.in_speech.swap(seg.in_speech(), Ordering::SeqCst)
            || !seg.in_speech()
        {
            shared.refresh();
        }
    }
    // Dispose off-thread so a hung AudioUnit never blocks exit; a healthy unit finishes well inside the grace.
    let released = reap_unit(stream, id, start_began);
    if !stalled {
        let _ = released.recv_timeout(Duration::from_millis(750));
    }
    drop(job_tx);
    drop(worker);
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn bluetooth_transport_classification() {
        assert!(is_bluetooth_transport(u32::from_be_bytes(*b"blue")));
        assert!(is_bluetooth_transport(u32::from_be_bytes(*b"blea")));
        assert!(!is_bluetooth_transport(u32::from_be_bytes(*b"bltn"))); // built-in
        assert!(!is_bluetooth_transport(u32::from_be_bytes(*b"usb ")));
        assert_eq!(transport_fourcc(u32::from_be_bytes(*b"blue")), "blue");
        assert_eq!(transport_fourcc(0), "0x00000000");
    }

    #[test]
    fn stall_recovery_only_for_vpio_and_stats_accumulate() {
        assert!(stall_recoverable(Capture::Vpio(48_000)));
        assert!(!stall_recoverable(Capture::Hal));
        let mut s = MicStats::default();
        s.record(480);
        s.record(480);
        assert_eq!(
            s,
            MicStats {
                callbacks: 2,
                frames: 960
            }
        );
    }

    /// Regression pin: both VoiceProcessingIO buses must get a client format at the same rate,
    /// otherwise initialize() fails with -10875 on every route.
    #[test]
    fn vpio_client_formats_cover_both_buses_at_one_rate() {
        for rate in [16_000u32, 44_100, 48_000] {
            let plan = client_format_plan(Capture::Vpio(rate), rate);
            assert!(plan
                .iter()
                .any(|(s, e, _)| matches!((s, e), (Scope::Output, Element::Input))));
            assert!(plan
                .iter()
                .any(|(s, e, _)| matches!((s, e), (Scope::Input, Element::Output))));
            assert!(plan.iter().all(|(_, _, r)| *r == rate), "{plan:?}");
        }
        let hal = client_format_plan(Capture::Hal, 44_100);
        assert_eq!(hal.len(), 1, "HAL unit has no speaker bus to format");
    }

    #[test]
    fn prev_teardown_wait_joins_finished_and_reports_stuck() {
        assert!(
            wait_prev_teardown(Duration::from_millis(50)).is_ok(),
            "nothing parked"
        );
        park_closing(900, std::thread::spawn(|| {}));
        assert!(wait_prev_teardown(Duration::from_secs(2)).is_ok());
        let (release_tx, release_rx) = mpsc::channel::<()>();
        park_closing(
            901,
            std::thread::spawn(move || {
                let _ = release_rx.recv();
            }),
        );
        assert_eq!(wait_prev_teardown(Duration::from_millis(60)), Err(901));
        // Still parked: a later wait succeeds once the thread is released.
        release_tx.send(()).unwrap();
        assert!(wait_prev_teardown(Duration::from_secs(2)).is_ok());
    }

    #[test]
    fn os_status_text_names_failed_initialization() {
        let e = coreaudio::Error::AudioUnit(coreaudio::error::AudioUnitError::FailedInitialization);
        let t = os_status_text(&e);
        assert!(
            t.contains("os_status=-10875") && t.contains("FailedInitialization"),
            "{t}"
        );
    }

    /// Manual: initializes VoiceProcessingIO on the real default devices and asserts no fallback.
    /// `cargo test -p freddai-native --lib vpio_init_live -- --ignored --nocapture`
    #[test]
    #[ignore]
    fn vpio_init_live() {
        let (tx, rx) = std::sync::mpsc::channel();
        let (unit, rate, fallback) = open_stream(tx, &Progress::default()).expect("open_stream");
        let got = rx.recv_timeout(std::time::Duration::from_secs(3));
        eprintln!(
            "LIVE vpio rate={rate} fallback={fallback:?} first_chunk={:?}",
            got.as_ref().map(|v| v.len())
        );
        drop(unit);
        assert!(fallback.is_none(), "VPIO fell back: {fallback:?}");
        assert!(got.is_ok());
    }

    /// Manual: opens the real default mic and reports which path ran. `cargo test -p freddai-native mic_open_live -- --ignored --nocapture`
    #[test]
    #[ignore]
    fn mic_open_live() {
        let (tx, rx) = std::sync::mpsc::channel();
        let (unit, rate, fb) = super::open_stream(tx, &Progress::default()).expect("open_stream");
        let got = rx
            .recv_timeout(std::time::Duration::from_secs(3))
            .map(|v| v.len());
        eprintln!("LIVE rate={rate} fallback={fb:?} first_chunk={got:?}");
        drop(unit);
        assert!(got.is_ok());
    }

    /// Manual: keeps the real default mic open for 15s and fails on any gap over 1s
    /// (the Bluetooth/VPIO stall stopped samples after ~4s).
    /// `cargo test -p freddai-native --lib mic_sustained_live -- --ignored --nocapture`
    #[test]
    #[ignore]
    fn mic_sustained_live() {
        let (tx, rx) = std::sync::mpsc::channel();
        let (unit, rate, fb) = super::open_stream(tx, &Progress::default()).expect("open_stream");
        let t0 = std::time::Instant::now();
        let (mut chunks, mut frames, mut max_gap, mut last) = (0usize, 0usize, 0u128, t0);
        while t0.elapsed() < std::time::Duration::from_secs(15) {
            if let Ok(chunk) = rx.recv_timeout(std::time::Duration::from_millis(200)) {
                chunks += 1;
                frames += chunk.len();
                max_gap = max_gap.max(last.elapsed().as_millis());
                last = std::time::Instant::now();
            }
        }
        max_gap = max_gap.max(last.elapsed().as_millis());
        let t = std::time::Instant::now();
        drop(unit);
        eprintln!(
            "LIVE rate={rate} fallback={fb:?} chunks={chunks} frames={frames} max_gap_ms={max_gap} dispose_ms={}",
            t.elapsed().as_millis()
        );
        assert!(
            chunks > 0 && max_gap < 1000,
            "mic stalled: max_gap_ms={max_gap}"
        );
    }

    /// Runs Core Audio's actual capture stream across a pause and resume.
    #[test]
    #[ignore]
    fn mic_pause_resume_live() {
        let (tx, rx) = std::sync::mpsc::channel();
        let (mut unit, rate, fallback) =
            super::open_stream(tx, &Progress::default()).expect("open_stream");
        let wait = std::time::Duration::from_secs(2);
        assert!(!rx.recv_timeout(wait).expect("initial capture").is_empty());
        unit.stop().expect("pause capture");
        while rx.try_recv().is_ok() {}
        assert!(matches!(
            rx.recv_timeout(std::time::Duration::from_millis(300)),
            Err(std::sync::mpsc::RecvTimeoutError::Timeout)
        ));
        unit.start().expect("resume capture");
        assert!(!rx.recv_timeout(wait).expect("resumed capture").is_empty());
        eprintln!(
            "LIVE pause/resume: rate={rate} fallback={fallback:?}; samples, no samples, samples"
        );
    }

    /// Manual: runs the call-start calibration on the real default mic for 2 s and prints the
    /// floor and thresholds. Stay quiet. `cargo test -p freddai-native --lib calibration_live -- --ignored --nocapture`
    #[test]
    #[ignore]
    fn calibration_live() {
        let (tx, rx) = std::sync::mpsc::channel();
        let (unit, rate, fb) = super::open_stream(tx, &Progress::default()).expect("open_stream");
        let mut resampler = Resampler::new(rate);
        let mut audio = Vec::new();
        let t0 = std::time::Instant::now();
        while t0.elapsed() < std::time::Duration::from_secs(2) {
            if let Ok(chunk) = rx.recv_timeout(std::time::Duration::from_millis(200)) {
                audio.extend(resampler.push(&chunk));
            }
        }
        drop(unit);
        let levels: Vec<f32> = audio.chunks_exact(WINDOW).map(rms).collect();
        let floor = calibrate_floor(&levels);
        let mut sorted = levels.clone();
        sorted.sort_by(|a, b| a.total_cmp(b));
        let pct = |p: f32| sorted[((sorted.len() - 1) as f32 * p) as usize];
        eprintln!(
            "LIVE rate={rate} fallback={fb:?} frames={} min={:.5} p25={:.5} median={:.5} p90={:.5} max={:.5} floor={floor:.5} start_threshold={:.5} quiet_threshold={:.5}",
            levels.len(), sorted[0], pct(0.25), pct(0.5), pct(0.9), sorted[sorted.len() - 1], start_threshold(floor), quiet_threshold(floor)
        );
        assert!(!levels.is_empty());
    }

    #[test]
    fn usable_rate_accepts_real_rates_only() {
        assert_eq!(super::usable_rate(16_000.0), Some(16_000));
        assert_eq!(super::usable_rate(44_100.0), Some(44_100));
        assert_eq!(super::usable_rate(0.0), None);
        assert_eq!(super::usable_rate(1.0e9), None);
    }

    use super::*;

    fn cfg() -> VadConfig {
        VadConfig::new(1000, DEFAULT_MIN_SPEECH_MS)
    }
    fn silence(ms: usize) -> Vec<f32> {
        (0..ms * 16)
            .map(|i| if i % 2 == 0 { 0.0005 } else { -0.0005 })
            .collect()
    }
    fn speech(ms: usize) -> Vec<f32> {
        (0..ms * 16).map(|i| 0.1 * (i as f32 * 0.2).sin()).collect()
    }
    fn run(parts: &[Vec<f32>]) -> Vec<VadEvent> {
        let mut s = Segmenter::new_uncalibrated(cfg());
        let mut out = Vec::new();
        for p in parts {
            for chunk in p.chunks(1600) {
                out.extend(s.feed(chunk));
            }
        }
        out
    }
    fn segments(ev: &[VadEvent]) -> Vec<&Vec<f32>> {
        ev.iter()
            .filter_map(|e| {
                if let VadEvent::Segment { samples, .. } = e {
                    Some(samples)
                } else {
                    None
                }
            })
            .collect()
    }
    fn starts(ev: &[VadEvent]) -> usize {
        ev.iter()
            .filter(|e| matches!(e, VadEvent::SpeechStart { .. }))
            .count()
    }

    #[test]
    fn quiet_speech_then_silence_yields_a_segment() {
        let quiet = speech(1000).into_iter().map(|v| v * 0.1).collect();
        let ev = run(&[silence(1000), quiet, silence(1500)]);
        assert_eq!(
            starts(&ev),
            1,
            "quiet but clearly above room noise must be heard"
        );
        assert_eq!(segments(&ev).len(), 1);
    }

    #[test]
    fn silence_produces_nothing() {
        assert!(run(&[silence(5000)]).is_empty());
    }

    #[test]
    fn short_burst_does_not_start_speech() {
        let ev = run(&[silence(1000), speech(40), silence(2000)]);
        assert!(ev.is_empty());
    }

    #[test]
    fn isolated_noises_do_not_extend_a_finished_utterance() {
        let chair = (0..160 * 16)
            .map(|i| 0.07 * (i as f32 * std::f32::consts::TAU * 45.0 / RATE as f32).sin())
            .collect();
        let ev = run(&[
            silence(1000),
            speech(800),
            silence(340),
            chair,
            silence(240),
            speech(40),
            silence(220),
        ]);
        assert_eq!(
            segments(&ev).len(),
            1,
            "speech should endpoint after 1 second without speech"
        );
    }

    #[test]
    fn short_utterance_is_retained() {
        let ev = run(&[silence(600), speech(180), silence(1100)]);
        assert_eq!((starts(&ev), segments(&ev).len()), (1, 1));
    }

    #[test]
    fn speech_then_silence_yields_one_segment_with_preroll() {
        let ev = run(&[silence(1000), speech(1000), silence(1500)]);
        assert_eq!(starts(&ev), 1);
        let segs = segments(&ev);
        assert_eq!(segs.len(), 1);
        // 300 ms pre-roll + 1 s speech + 200 ms kept tail
        let n = segs[0].len();
        assert!(
            (16_000 + 4_800..=16_000 + 4_800 + 3_200 + 320).contains(&n),
            "len {n}"
        );
        // pre-roll is quiet, then speech follows
        assert!(segs[0][..4_000].iter().all(|s| s.abs() < 0.01));
        assert!(segs[0][4_800..5_600].iter().any(|s| s.abs() > 0.05));
    }

    #[test]
    fn short_pause_keeps_one_segment() {
        let ev = run(&[
            silence(1000),
            speech(800),
            silence(940),
            speech(800),
            silence(1500),
        ]);
        assert_eq!(starts(&ev), 1);
        assert_eq!(segments(&ev).len(), 1);
    }

    #[test]
    fn long_silence_splits_segments() {
        let ev = run(&[
            silence(500),
            speech(800),
            silence(1500),
            speech(800),
            silence(1500),
        ]);
        assert_eq!((starts(&ev), segments(&ev).len()), (2, 2));
    }

    #[test]
    fn force_cuts_at_sixty_seconds() {
        // Syllables, not a constant sine: a perfectly steady tone is (by design) treated as a fan
        // after a few seconds and ends on its own; continuous real speech must hit the 60 s cut.
        let ev = run(&[silence(500), syllables(65_000, 0.08, 7), silence(1500)]);
        let segs = segments(&ev);
        assert_eq!(segs.len(), 2);
        assert!(segs[0].len() >= 60 * 16_000 && segs[0].len() <= 60 * 16_000 + 640);
        assert_eq!(starts(&ev), 1);
    }

    #[test]
    fn reset_drops_partial_segment() {
        let mut s = Segmenter::new_uncalibrated(cfg());
        s.feed(&silence(500));
        s.feed(&speech(800));
        assert!(s.in_speech());
        s.reset();
        assert!(!s.in_speech());
        assert!(s.feed(&silence(2000)).is_empty());
    }

    // ---- Realistic room fixtures (deterministic) -------------------------------------------

    struct Rng(u32);
    impl Rng {
        fn new(seed: u32) -> Self {
            Rng(seed.wrapping_mul(2_654_435_761).max(1))
        }
        /// Uniform in [-1, 1).
        fn next(&mut self) -> f32 {
            self.0 ^= self.0 << 13;
            self.0 ^= self.0 >> 17;
            self.0 ^= self.0 << 5;
            (self.0 as f32 / u32::MAX as f32) * 2.0 - 1.0
        }
        fn range(&mut self, lo: f32, hi: f32) -> f32 {
            lo + (self.next() * 0.5 + 0.5) * (hi - lo)
        }
    }
    fn level_of(v: &[f32]) -> f32 {
        rms(v)
    }
    fn scale_to(mut v: Vec<f32>, target: f32) -> Vec<f32> {
        let cur = level_of(&v);
        if cur > 0.0 {
            let g = target / cur;
            v.iter_mut().for_each(|s| *s *= g);
        }
        v
    }
    /// Broadband noise at `level` RMS with a slow (+-30 % over ~300 ms) amplitude wobble.
    fn room(ms: usize, level: f32, seed: u32) -> Vec<f32> {
        let mut rng = Rng::new(seed);
        let phase = rng.range(0.0, std::f32::consts::TAU);
        let v = (0..ms * 16)
            .map(|i| {
                let m = 1.0
                    + 0.3 * (phase + std::f32::consts::TAU * i as f32 / (0.3 * RATE as f32)).sin();
                rng.next() * m
            })
            .collect();
        scale_to(v, level)
    }
    /// Syllable-like speech: 150-300 ms voiced bursts (150-400 Hz + harmonics) separated by
    /// 40-120 ms gaps. Overall RMS (gaps included) is `level`.
    fn syllables(ms: usize, level: f32, seed: u32) -> Vec<f32> {
        let mut rng = Rng::new(seed);
        let mut out: Vec<f32> = Vec::with_capacity(ms * 16);
        while out.len() < ms * 16 {
            let dur = (rng.range(150.0, 300.0) * 16.0) as usize;
            let f0 = rng.range(150.0, 400.0);
            let amp = rng.range(0.7, 1.0);
            let mut ph = 0.0f32;
            for i in 0..dur {
                let env = (std::f32::consts::PI * i as f32 / dur as f32).sin().sqrt();
                ph += std::f32::consts::TAU * f0 / RATE as f32;
                let s: f32 = (1..=6).map(|h| (ph * h as f32).sin() / h as f32).sum();
                out.push(amp * env * s);
            }
            let gap = (rng.range(40.0, 120.0) * 16.0) as usize;
            out.extend(std::iter::repeat_n(0.0, gap));
        }
        out.truncate(ms * 16);
        scale_to(out, level)
    }
    fn mix(a: &[f32], b: &[f32]) -> Vec<f32> {
        a.iter().zip(b).map(|(x, y)| x + y).collect()
    }
    /// Room noise `lead_lvl`, then speech over background `bg`, then noise `trail_lvl`.
    /// Returns the parts and the stream time (ms) at which speech stops.
    fn scenario(
        lead: (usize, f32),
        speech: (usize, f32),
        bg: f32,
        trail: (usize, f32),
    ) -> (Vec<Vec<f32>>, u64) {
        let parts = vec![
            room(lead.0, lead.1, 1),
            mix(&syllables(speech.0, speech.1, 2), &room(speech.0, bg, 3)),
            room(trail.0, trail.1, 4),
        ];
        (parts, (lead.0 + speech.0) as u64)
    }
    /// (stream ms when emitted, event) for every event.
    fn run_timed(parts: &[Vec<f32>]) -> Vec<(u64, VadEvent)> {
        let mut s = Segmenter::new_uncalibrated(cfg());
        let (mut out, mut fed) = (Vec::new(), 0u64);
        for p in parts {
            for chunk in p.chunks(320) {
                fed += chunk.len() as u64;
                for e in s.feed(chunk) {
                    out.push((fed * 1000 / RATE as u64, e));
                }
            }
        }
        out
    }
    #[test]
    fn interruption_onset_is_prompt_and_quiet_room_never_interrupts() {
        let parts = vec![room(2000, 0.001, 1), speech(800), room(2000, 0.001, 2)];
        let starts: Vec<_> = run_timed(&parts)
            .into_iter()
            .filter_map(|(at, event)| matches!(event, VadEvent::SpeechStart { .. }).then_some(at))
            .collect();
        assert_eq!(starts.len(), 1, "speech starts at {starts:?}");
        assert!(
            (2000..=2200).contains(&starts[0]),
            "speech starts at {starts:?}"
        );
        eprintln!("confirmed onset {} ms after speech began", starts[0] - 2000);
    }

    fn end_times(ev: &[(u64, VadEvent)]) -> Vec<u64> {
        ev.iter()
            .filter(|(_, e)| matches!(e, VadEvent::Segment { .. }))
            .map(|(t, _)| *t)
            .collect()
    }
    /// Exactly one segment, ended between 700 ms and 1500 ms after speech stopped.
    fn assert_prompt_endpoint(name: &str, parts: &[Vec<f32>], speech_end: u64) {
        let ends = end_times(&run_timed(parts));
        assert_eq!(
            ends.len(),
            1,
            "{name}: expected one segment, endpoints at {ends:?} (speech ended {speech_end})"
        );
        let lag = ends[0] as i64 - speech_end as i64;
        assert!(
            (700..=1500).contains(&lag),
            "{name}: endpoint {lag} ms after speech stopped (endpoint at {} ms)",
            ends[0]
        );
    }

    #[test]
    fn quiet_room_then_loud_speech_then_fan_endpoints() {
        let (p, end) = scenario((1000, 0.0008), (2000, 0.08), 0.0008, (3000, 0.006));
        assert_prompt_endpoint("fan 0.006", &p, end);
    }
    #[test]
    fn quiet_room_then_speech_then_fan_004() {
        let (p, end) = scenario((1000, 0.0008), (2000, 0.08), 0.0008, (3000, 0.004));
        assert_prompt_endpoint("fan 0.004", &p, end);
    }
    #[test]
    fn quiet_room_then_speech_then_fan_01() {
        let (p, end) = scenario((1000, 0.0008), (2000, 0.08), 0.0008, (3000, 0.01));
        assert_prompt_endpoint("fan 0.01", &p, end);
    }
    #[test]
    fn quiet_room_then_speech_then_fan_02() {
        let (p, end) = scenario((1000, 0.0008), (2000, 0.08), 0.0008, (3000, 0.02));
        assert_prompt_endpoint("fan 0.02", &p, end);
    }
    #[test]
    fn noise_from_the_start_004_endpoints() {
        let (p, end) = scenario((2000, 0.004), (2000, 0.08), 0.004, (3000, 0.004));
        assert_prompt_endpoint("noise 0.004 throughout", &p, end);
    }
    #[test]
    fn noise_from_the_start_01_endpoints() {
        let (p, end) = scenario((2000, 0.01), (2000, 0.08), 0.01, (3000, 0.01));
        assert_prompt_endpoint("noise 0.01 throughout", &p, end);
    }
    #[test]
    fn quiet_realistic_speech_in_quiet_room() {
        let (p, end) = scenario((1000, 0.0008), (2000, 0.01), 0.0008, (2500, 0.0008));
        let ev = run_timed(&p);
        assert_eq!(
            ev.iter()
                .filter(|(_, e)| matches!(e, VadEvent::SpeechStart { .. }))
                .count(),
            1
        );
        assert_prompt_endpoint("quiet speech 0.01", &p, end);
    }
    #[test]
    fn mid_sentence_pause_of_400ms_stays_one_segment() {
        let bg = |ms, seed| room(ms, 0.001, seed);
        let parts = vec![
            bg(1000, 1),
            mix(&syllables(900, 0.08, 2), &bg(900, 3)),
            bg(400, 4),
            mix(&syllables(900, 0.08, 5), &bg(900, 6)),
            bg(2500, 7),
        ];
        let ends = end_times(&run_timed(&parts));
        assert_eq!(ends.len(), 1, "endpoints at {ends:?}");
        assert!(
            ends[0] >= 1000 + 900 + 400 + 900 + 700,
            "cut early at {}",
            ends[0]
        );
    }
    #[test]
    fn resumed_word_after_pause_continues_the_segment() {
        let bg = |ms, seed| room(ms, 0.001, seed);
        let parts = vec![
            bg(1000, 1),
            mix(&syllables(900, 0.08, 2), &bg(900, 3)),
            bg(800, 4),
            mix(&syllables(500, 0.08, 5), &bg(500, 6)),
            bg(2500, 7),
        ];
        let ends = end_times(&run_timed(&parts));
        assert_eq!(ends.len(), 1, "endpoints at {ends:?}");
        assert!(
            ends[0] >= 1000 + 900 + 800 + 500 + 700,
            "word did not extend the segment: {}",
            ends[0]
        );
    }
    #[test]
    fn click_in_trailing_silence_does_not_delay_the_endpoint() {
        let click_at = |with_click: bool| {
            let mut tail = room(2500, 0.001, 9);
            if with_click {
                let click = scale_to(room(100, 1.0, 11), 0.05);
                for (i, c) in click.iter().enumerate() {
                    tail[500 * 16 + i] += c;
                }
            }
            let parts = vec![
                room(1000, 0.001, 1),
                mix(&syllables(1500, 0.08, 2), &room(1500, 0.001, 3)),
                tail,
            ];
            end_times(&run_timed(&parts))
        };
        let (base, clicked) = (click_at(false), click_at(true));
        assert_eq!((base.len(), clicked.len()), (1, 1), "{base:?} {clicked:?}");
        assert!(
            clicked[0] <= base[0] + 150,
            "click delayed endpoint: {} vs {}",
            clicked[0],
            base[0]
        );
    }
    #[test]
    fn held_steady_tone_is_one_uncut_segment() {
        let tone: Vec<f32> = (0..3000 * 16)
            .map(|i| 0.08 * 1.414 * (i as f32 * 0.05).sin())
            .collect();
        let parts = vec![room(1000, 0.001, 1), tone, room(2500, 0.001, 2)];
        let ev = run_timed(&parts);
        let ends = end_times(&ev);
        assert_eq!(ends.len(), 1, "endpoints at {ends:?}");
        assert!(
            ends[0] >= 1000 + 3000 + 700,
            "tone cut early at {}",
            ends[0]
        );
        let VadEvent::Segment { duration_ms, .. } = &ev.last().unwrap().1 else {
            panic!()
        };
        assert!(*duration_ms >= 3000, "segment only {duration_ms} ms");
    }
    #[test]
    fn pure_room_noise_never_leaves_an_endless_segment() {
        for level in [0.004f32, 0.006, 0.01] {
            let parts = vec![room(10_000, level, 5)];
            let ev = run_timed(&parts);
            let mut s = Segmenter::new_uncalibrated(cfg());
            for p in &parts {
                for c in p.chunks(320) {
                    s.feed(c);
                }
            }
            assert!(
                !s.in_speech(),
                "noise {level}: segment still open after 10 s"
            );
            let longest = ev
                .iter()
                .filter_map(|(_, e)| {
                    if let VadEvent::Segment { duration_ms, .. } = e {
                        Some(*duration_ms)
                    } else {
                        None
                    }
                })
                .max()
                .unwrap_or(0);
            eprintln!(
                "pure noise {level}: events={} longest_segment_ms={longest}",
                ev.len()
            );
            assert!(longest <= 6000, "noise {level}: {longest} ms segment");
        }
    }

    #[test]
    fn long_continuous_speech_over_room_noise_is_not_cut_mid_utterance() {
        for (speech, noise) in [(0.08f32, 0.001f32), (0.05, 0.01), (0.08, 0.02)] {
            let parts = vec![
                room(2000, noise, 1),
                mix(&syllables(20_000, speech, 2), &room(20_000, noise, 3)),
                room(3000, noise, 4),
            ];
            let ends = end_times(&run_timed(&parts));
            assert_eq!(
                ends.len(),
                1,
                "speech {speech} noise {noise}: endpoints at {ends:?}"
            );
            assert!(
                ends[0] >= 22_000 + 700,
                "speech {speech} noise {noise}: cut early at {}",
                ends[0]
            );
        }
    }
    #[test]
    fn fan_switched_on_in_a_quiet_room_cannot_hold_a_segment_open() {
        let parts = vec![room(1500, 0.0008, 1), room(15_000, 0.006, 2)];
        let ev = run_timed(&parts);
        let ends = end_times(&ev);
        eprintln!("fan onset: endpoints at {ends:?}");
        assert!(ends.len() <= 1, "{ends:?}");
        let mut s = Segmenter::new_uncalibrated(cfg());
        for p in &parts {
            for c in p.chunks(320) {
                s.feed(c);
            }
        }
        assert!(
            !s.in_speech(),
            "segment still open 15 s after the fan came on"
        );
    }

    fn job(peak: f32) -> Job {
        Job {
            id: 1,
            samples: vec![0.0; 160],
            duration_ms: 500,
            end_ts: 0,
            peak,
            reason: "silence",
            silent_ms: 1000,
            preroll_ms: 0,
            floor_start: 0.001,
            floor_end: 0.001,
        }
    }

    fn shared_with_events() -> (Shared, Arc<Mutex<Vec<(String, Value)>>>) {
        let events = Arc::new(Mutex::new(Vec::new()));
        let sink = events.clone();
        let emit: Emit =
            Arc::new(move |name, payload| sink.lock().unwrap().push((name.to_string(), payload)));
        (
            Shared {
                emit,
                listening: AtomicBool::new(true),
                in_speech: AtomicBool::new(false),
                playback_started: Mutex::new(None),
                calibrating: AtomicBool::new(false),
                pending: AtomicUsize::new(0),
                last: Mutex::new("listening"),
            },
            events,
        )
    }

    #[test]
    fn playback_start_window_covers_both_stops_and_ends_with_playback() {
        let (shared, _) = shared_with_events();
        let now = Instant::now();
        assert!(!shared.playback_starting(now));
        *shared.playback_started.lock().unwrap() = Some(now);
        for ms in [0, 859, 1024] {
            assert!(shared.playback_starting(now + Duration::from_millis(ms)));
        }
        assert!(!shared.playback_starting(now + PLAYBACK_START));
        *shared.playback_started.lock().unwrap() = None;
        assert!(!shared.playback_starting(now + Duration::from_millis(500)));
    }

    #[test]
    fn quiet_segment_is_skipped_loudly_and_never_transcribed() {
        let (shared, events) = shared_with_events();
        let (tx, rx) = mpsc::channel::<Job>();
        assert!(dispatch_segment(&shared, &tx, job(0.004)));
        assert!(
            rx.try_recv().is_err(),
            "quiet segment reached the transcriber"
        );
        assert_eq!(shared.pending.load(Ordering::SeqCst), 0);
        let ev = events.lock().unwrap();
        assert_eq!(ev.len(), 1);
        assert_eq!(ev[0].0, "voice-call://skipped");
        assert_eq!(ev[0].1["reason"], "quiet");
    }

    #[test]
    fn c920_quiet_high_contrast_segment_reaches_transcriber() {
        let (shared, _) = shared_with_events();
        let (tx, rx) = mpsc::channel();
        let mut captured = job(0.00751);
        captured.floor_start = 0.00091;
        assert!(dispatch_segment(&shared, &tx, captured));
        assert!(rx.try_recv().is_ok());
    }

    #[test]
    fn room_and_syllables_through_transcription_gate() {
        for (name, parts, expected) in [
            (
                "normal",
                scenario((1500, 0.001), (2500, 0.03), 0.001, (2500, 0.001)).0,
                1,
            ),
            (
                "quiet",
                scenario((1500, 0.0008), (2500, 0.006), 0.0008, (2500, 0.0008)).0,
                1,
            ),
            ("room", vec![room(6000, 0.003, 4)], 0),
            (
                "fan onset",
                vec![room(1500, 0.0008, 1), room(15000, 0.006, 2)],
                0,
            ),
            ("pause", vec![silence(6000)], 0),
        ] {
            let (shared, _) = shared_with_events();
            let (tx, rx) = mpsc::channel();
            for event in run(&parts) {
                if let VadEvent::Segment { end, .. } = event {
                    let mut candidate = job(end.speech_peak);
                    candidate.floor_start = end.floor_start;
                    candidate.floor_end = end.floor_end;
                    assert!(dispatch_segment(&shared, &tx, candidate));
                }
            }
            assert_eq!(rx.try_iter().count(), expected, "{name}");
        }
    }

    /// Real Vad then real `dispatch_segment`; returns (peak, floor, accepted) per finished segment.
    fn gate_outcomes(name: &str, parts: &[Vec<f32>]) -> Vec<(f32, f32, bool)> {
        let (shared, _) = shared_with_events();
        let mut out = Vec::new();
        for event in run(parts) {
            if let VadEvent::Segment { end, .. } = event {
                let (tx, rx) = mpsc::channel();
                let mut candidate = job(end.speech_peak);
                candidate.floor_start = end.floor_start;
                candidate.floor_end = end.floor_end;
                assert!(dispatch_segment(&shared, &tx, candidate));
                let accepted = rx.try_iter().count() == 1;
                eprintln!("gate_case {name}: peak={:.5} floor_start={:.5} floor_end={:.5} accepted={accepted}", end.speech_peak, end.floor_start, end.floor_end);
                out.push((
                    end.speech_peak,
                    end.floor_start.max(end.floor_end),
                    accepted,
                ));
            }
        }
        if out.is_empty() {
            eprintln!("gate_case {name}: no segment emitted");
        }
        out
    }

    #[test]
    fn steady_fan_after_quiet_room_is_never_accepted_for_transcription() {
        for fan in [0.003f32, 0.005, 0.008] {
            let parts = vec![room(1500, 0.0008, 1), room(8000, fan, 2)];
            let got = gate_outcomes(&format!("fan {fan}"), &parts);
            assert!(got.iter().all(|g| !g.2), "fan {fan}: accepted {got:?}");
        }
    }

    #[test]
    fn quiet_speech_below_old_cutoff_is_accepted() {
        // syllables level is overall RMS (gaps included); the windowed peak is ~1.4x it.
        for level in [0.005f32, 0.006] {
            let (parts, _) = scenario((1500, 0.0008), (2500, level), 0.0008, (2500, 0.0008));
            let got = gate_outcomes(&format!("quiet speech {level}"), &parts);
            assert!(got.iter().any(|g| g.2), "level {level}: {got:?}");
            assert!(
                got.iter().any(|g| g.0 < QUIET_MAX),
                "level {level} did not exercise the sub-cutoff path: {got:?}"
            );
        }
    }

    #[test]
    fn normal_speech_over_running_fan_is_accepted() {
        let (parts, _) = scenario((1500, 0.005), (2500, 0.03), 0.005, (2500, 0.005));
        let got = gate_outcomes("speech over fan", &parts);
        assert!(got.iter().any(|g| g.2), "{got:?}");
    }

    #[test]
    fn pause_between_quiet_utterances_is_not_a_segment_of_its_own() {
        let parts = vec![
            room(1500, 0.0008, 1),
            mix(&syllables(2000, 0.005, 2), &room(2000, 0.0008, 3)),
            room(1500, 0.0008, 4),
            mix(&syllables(2000, 0.005, 5), &room(2000, 0.0008, 6)),
            room(2500, 0.0008, 7),
        ];
        let got = gate_outcomes("pause between quiet utterances", &parts);
        assert!(!got.is_empty(), "no segment at all");
        assert!(
            got.iter().all(|g| g.2),
            "a rejected or pause-only segment: {got:?}"
        );
        assert!(got.len() <= 2, "{got:?}");
    }

    #[test]
    fn loud_segment_is_transcribed() {
        let (shared, events) = shared_with_events();
        let (tx, rx) = mpsc::channel::<Job>();
        assert!(dispatch_segment(&shared, &tx, job(0.04)));
        assert_eq!(rx.try_recv().unwrap().id, 1);
        assert_eq!(shared.pending.load(Ordering::SeqCst), 1);
        assert!(events.lock().unwrap().is_empty());
    }

    #[test]
    fn state_stays_listening_after_a_quiet_segment() {
        let (shared, _events) = shared_with_events();
        let (tx, _rx) = mpsc::channel::<Job>();
        dispatch_segment(&shared, &tx, job(0.004));
        shared.refresh();
        assert_eq!(*shared.last.lock().unwrap(), "listening");
        // A later loud segment is still accepted and enters transcribing.
        dispatch_segment(&shared, &tx, job(0.04));
        shared.refresh();
        assert_eq!(*shared.last.lock().unwrap(), "transcribing");
    }

    #[test]
    fn resampler_downsamples_streaming() {
        let mut r = Resampler::new(48_000);
        let input = vec![0.5f32; 4800];
        let mut out = r.push(&input[..1000]);
        out.extend(r.push(&input[1000..]));
        assert!((out.len() as i64 - 1600).abs() <= 1, "{}", out.len());
        assert!(out.iter().all(|v| (v - 0.5).abs() < 1e-5));
    }

    // ---- call-start calibration -------------------------------------------------------------

    fn frame_levels(v: &[f32]) -> Vec<f32> {
        v.chunks_exact(WINDOW).map(rms).collect()
    }
    fn feed_all(s: &mut Segmenter, parts: &[Vec<f32>]) -> Vec<VadEvent> {
        let mut out = Vec::new();
        for p in parts {
            for chunk in p.chunks(320) {
                out.extend(s.feed(chunk));
            }
        }
        out
    }
    fn calibration_of(ev: &[VadEvent]) -> Option<Calibration> {
        ev.iter().find_map(|e| {
            if let VadEvent::Calibrated(c) = e {
                Some(*c)
            } else {
                None
            }
        })
    }

    #[test]
    fn calibration_quiet_room() {
        let f = calibrate_floor(&frame_levels(&room(1500, 0.0008, 1)));
        assert!((0.0005..0.0011).contains(&f), "floor {f}");
        assert_eq!(
            start_threshold(f),
            ON_ABS,
            "quiet room sits on the absolute minimum"
        );
        assert_eq!(quiet_threshold(f), QUIET_MIN);
    }

    #[test]
    fn calibration_noisy_room() {
        let f = calibrate_floor(&frame_levels(&room(1500, 0.006, 2)));
        assert!((0.004..0.0075).contains(&f), "floor {f}");
        let on = start_threshold(f);
        assert!(on > 0.015 && on <= ON_MAX, "start threshold {on}");
        assert_eq!(quiet_threshold(f), QUIET_MAX);
    }

    #[test]
    fn calibration_ignores_user_talking_over_part_of_the_window() {
        // 1 s of room, then 0.5 s of speech: the quiet third decides.
        let v = [room(1000, 0.0008, 3), syllables(500, 0.08, 4)].concat();
        let f = calibrate_floor(&frame_levels(&v));
        assert!(f < 0.0015, "floor {f} swallowed the voice");
    }

    #[test]
    fn calibration_all_speech_is_capped() {
        let f = calibrate_floor(&frame_levels(&speech(1500)));
        assert_eq!(f, CAL_FLOOR_MAX);
        assert_eq!(start_threshold(f), ON_MAX);
    }

    #[test]
    fn calibration_clamps_and_empty() {
        assert_eq!(calibrate_floor(&[0.0; 75]), CAL_FLOOR_MIN);
        assert_eq!(calibrate_floor(&[0.5; 75]), CAL_FLOOR_MAX);
        assert_eq!(calibrate_floor(&[]), INITIAL_FLOOR);
        assert_eq!(start_threshold(0.0), ON_ABS);
        assert_eq!(start_threshold(1.0), ON_MAX);
        assert_eq!(quiet_threshold(0.0), QUIET_MIN);
        assert_eq!(quiet_threshold(1.0), QUIET_MAX);
    }

    #[test]
    fn floor_drifts_up_slowly_and_down_quickly() {
        let (mut up, mut down) = (0.001f32, 0.01f32);
        for _ in 0..10 {
            up = floor_ema(up, 0.01);
            down = floor_ema(down, 0.001);
        }
        let up_frac = (up - 0.001) / (0.01 - 0.001);
        let down_frac = (0.01 - down) / (0.01 - 0.001);
        assert!(up_frac > 0.2 && up_frac < 0.5, "up_frac {up_frac}");
        assert!(down_frac > 0.8, "down_frac {down_frac}");
        assert!(floor_ema(0.0, 0.0) >= FLOOR_MIN);
    }

    #[test]
    fn segmenter_calibrates_then_arms_and_seeds_floor() {
        let mut s = Segmenter::new(cfg());
        assert!(!s.is_calibrated());
        let ev = feed_all(&mut s, &[room(1480, 0.0008, 6)]);
        assert!(
            calibration_of(&ev).is_none() && !s.is_calibrated(),
            "calibrates only after 1.5 s"
        );
        let ev = feed_all(&mut s, &[room(40, 0.0008, 7)]);
        let c = calibration_of(&ev).expect("calibrated event");
        assert_eq!(c.window_ms, CALIBRATION_MS);
        assert!((s.diag().floor - c.floor).abs() < 1e-6);
        let ev = feed_all(
            &mut s,
            &[
                room(500, 0.0008, 8),
                syllables(1500, 0.05, 9),
                room(2000, 0.0008, 10),
            ],
        );
        assert_eq!(starts(&ev), 1);
        assert_eq!(segments(&ev).len(), 1);
    }

    #[test]
    fn speech_during_calibration_is_not_detected_but_floor_stays_sane() {
        let mut s = Segmenter::new(cfg());
        let ev = feed_all(&mut s, &[room(600, 0.0008, 11), syllables(900, 0.05, 12)]);
        assert_eq!(starts(&ev), 0, "no speech start while calibrating");
        let c = calibration_of(&ev).expect("calibrated");
        assert!(c.floor < 0.002, "floor {}", c.floor);
    }

    #[test]
    fn room_noise_blips_after_calibration_do_not_start_speech() {
        let mut s = Segmenter::new(cfg());
        let mut parts = vec![room(1600, 0.0008, 13)];
        for i in 0..6 {
            parts.push(room(400, 0.002, 20 + i)); // stray noise (peaks ~0.0026), under the 0.00316 minimum
            parts.push(room(800, 0.0008, 30 + i));
        }
        let ev = feed_all(&mut s, &parts);
        assert_eq!(starts(&ev), 0);
        assert!(segments(&ev).is_empty());
    }
}

/// Onset voice-confirmation: synthetic tests (fake probability source, no model) and the env-gated fixture replay.
#[cfg(test)]
mod onset_confirm_tests {
    use super::*;

    fn cfg() -> VadConfig {
        VadConfig::new(1000, DEFAULT_MIN_SPEECH_MS)
    }
    fn quiet(ms: usize) -> Vec<f32> {
        (0..ms * 16)
            .map(|i| if i % 2 == 0 { 0.0005 } else { -0.0005 })
            .collect()
    }
    fn loud(ms: usize) -> Vec<f32> {
        (0..ms * 16).map(|i| 0.1 * (i as f32 * 0.2).sin()).collect()
    }

    /// Probability 0.9 for frames that start at or after `voice_from_ms` of the candidate stream, else 0.01.
    struct Fake {
        voice_from_ms: u64,
        fed: usize,
        fail_after_frames: Option<usize>,
        frames: usize,
    }
    impl Fake {
        fn new(voice_from_ms: u64) -> Self {
            Self {
                voice_from_ms,
                fed: 0,
                fail_after_frames: None,
                frames: 0,
            }
        }
    }
    impl VoiceProbe for Fake {
        fn reset(&mut self) {
            self.fed = 0;
        }
        fn push(&mut self, samples: &[f32]) -> Result<Vec<f32>, String> {
            let before = self.fed / 512;
            self.fed += samples.len();
            let mut out = Vec::new();
            for f in before..self.fed / 512 {
                self.frames += 1;
                if self.fail_after_frames.is_some_and(|n| self.frames > n) {
                    return Err("fake probe failure".into());
                }
                out.push(if f as u64 * 32 >= self.voice_from_ms {
                    0.9
                } else {
                    0.01
                });
            }
            Ok(out)
        }
    }

    fn feed_all(s: &mut Segmenter, parts: &[Vec<f32>]) -> Vec<VadEvent> {
        let mut out = Vec::new();
        for p in parts {
            for c in p.chunks(1600) {
                out.extend(s.feed(c));
            }
        }
        out
    }
    fn starts(ev: &[VadEvent]) -> Vec<StartInfo> {
        ev.iter()
            .filter_map(|e| {
                if let VadEvent::SpeechStart { info, .. } = e {
                    Some(*info)
                } else {
                    None
                }
            })
            .collect()
    }
    fn segs(ev: &[VadEvent]) -> Vec<&Vec<f32>> {
        ev.iter()
            .filter_map(|e| {
                if let VadEvent::Segment { samples, .. } = e {
                    Some(samples)
                } else {
                    None
                }
            })
            .collect()
    }
    fn with_probe(p: Fake) -> Segmenter {
        let mut s = Segmenter::new_uncalibrated(cfg());
        s.set_voice_probe(Ok(Box::new(p)));
        s
    }

    #[test]
    fn playback_start_rejects_fragmented_bursts_even_when_silero_fires() {
        // 20 ms energy windows from the original stop and its interrupted retry.
        for pattern in ["VVVVV----V-VVVVV", "VVV---VVV"] {
            let mut s = with_probe(Fake::new(300));
            s.playback_starting = true;
            let mut parts = vec![quiet(600)];
            parts.extend(
                pattern
                    .chars()
                    .map(|c| if c == 'V' { loud(20) } else { quiet(20) }),
            );
            parts.push(quiet(1500));
            let ev = feed_all(&mut s, &parts);
            assert!(
                starts(&ev).is_empty() && segs(&ev).is_empty(),
                "{pattern}: {:?}",
                starts(&ev)
            );
            assert!(matches!(
                s.take_notes().as_slice(),
                [VadNote::PlaybackBurst { .. }]
            ));
            let mut normal = with_probe(Fake::new(300));
            assert_eq!(starts(&feed_all(&mut normal, &parts)).len(), 1);
        }
    }

    #[test]
    fn playback_start_policy_is_latched_at_candidate_onset() {
        let mut s = with_probe(Fake::new(300));
        s.playback_starting = true;
        let mut ev = feed_all(&mut s, &[quiet(600), loud(60)]);
        s.playback_starting = false;
        ev.extend(feed_all(&mut s, &[quiet(60), loud(60), quiet(1500)]));
        assert!(starts(&ev).is_empty());
        assert_eq!(
            starts(&feed_all(&mut s, &[loud(60), quiet(60), loud(60)])).len(),
            1
        );
    }

    #[test]
    fn playback_start_allows_immediate_barge_in_and_keeps_the_first_word() {
        let mut s = with_probe(Fake::new(300));
        s.playback_starting = true;
        let ev = feed_all(&mut s, &[quiet(600), loud(180), quiet(1500)]);
        assert_eq!(starts(&ev)[0].confirm_ms, 120);
        assert_eq!(&segs(&ev)[0][4800..4800 + 2880], loud(180));
    }

    #[test]
    fn playback_start_allows_sustained_speech_with_short_gaps() {
        let mut s = with_probe(Fake::new(300));
        s.playback_starting = true;
        let ev = feed_all(
            &mut s,
            &[
                quiet(600),
                loud(80),
                quiet(20),
                loud(80),
                quiet(20),
                loud(80),
            ],
        );
        assert_eq!(starts(&ev).len(), 1);
    }

    #[test]
    fn noise_burst_without_voice_is_never_announced_and_is_logged_as_unconfirmed() {
        let mut s = with_probe(Fake::new(u64::MAX));
        let ev = feed_all(&mut s, &[quiet(600), loud(800), quiet(1500)]);
        assert!(starts(&ev).is_empty(), "no SpeechStart for unvoiced energy");
        assert!(
            segs(&ev).is_empty(),
            "no Segment for a candidate that never announced"
        );
        assert!(!s.in_speech());
        let notes = s.take_notes();
        assert!(
            matches!(notes.as_slice(), [VadNote::OnsetUnconfirmed { duration_ms, max_prob, voiced_ms: 0, .. }] if *duration_ms >= 800 && *max_prob < 0.5),
            "{notes:?}"
        );
    }

    #[test]
    fn voice_arriving_200ms_into_the_candidate_announces_then_and_keeps_the_opening() {
        let lead = quiet(600);
        // Probe stream = 300 ms pre-roll + candidate: voice starts 200 ms after the energy onset.
        let mut s = with_probe(Fake::new(300 + 200));
        let ev = feed_all(&mut s, &[lead.clone(), loud(1000), quiet(1500)]);
        let st = starts(&ev);
        assert_eq!(st.len(), 1, "{ev:?}");
        assert!(
            (200..=400).contains(&st[0].confirm_ms),
            "confirm_ms={}",
            st[0].confirm_ms
        );
        assert!(st[0].max_prob.unwrap() >= 0.5 && st[0].voiced_ms >= 64);
        let segs = segs(&ev);
        assert_eq!(segs.len(), 1);
        let seg = segs[0];
        assert_eq!(
            &seg[..4800],
            &lead[lead.len() - 4800..],
            "segment starts at the pre-roll before the onset"
        );
        assert!(
            seg.len() >= 4800 + 1000 * 16,
            "earlier 200 ms and the rest of the speech are kept"
        );
        assert!(s.take_notes().is_empty());
    }

    #[test]
    fn plain_voiced_onset_announces_within_the_configured_confirm_time() {
        let mut s = with_probe(Fake::new(300));
        let ev = feed_all(&mut s, &[quiet(600), loud(1000), quiet(1500)]);
        let st = starts(&ev);
        assert_eq!(st.len(), 1);
        assert!(
            st[0].confirm_ms <= DEFAULT_MIN_SPEECH_MS as u64 + 30,
            "confirm_ms={}",
            st[0].confirm_ms
        );
        assert!(st[0].on > 0.0 && st[0].level > 0.0 && st[0].peak > 0.0);
        assert_eq!(segs(&ev).len(), 1);
    }

    #[test]
    fn unavailable_model_falls_back_to_energy_only_and_reports_once() {
        let mut s = Segmenter::new_uncalibrated(cfg());
        s.set_voice_probe(Err("no model".into()));
        assert!(s.confirm_unavailable());
        let ev = feed_all(
            &mut s,
            &[quiet(600), loud(800), quiet(1500), loud(800), quiet(1500)],
        );
        let st = starts(&ev);
        assert_eq!(st.len(), 2);
        assert!(st.iter().all(|i| i.max_prob.is_none()));
        let notes = s.take_notes();
        assert_eq!(
            notes,
            vec![VadNote::ConfirmUnavailable {
                reason: "no model".into()
            }]
        );
    }

    #[test]
    fn probe_failing_mid_call_fails_open_and_reports_once() {
        let mut p = Fake::new(u64::MAX);
        p.fail_after_frames = Some(3);
        let mut s = with_probe(p);
        let ev = feed_all(
            &mut s,
            &[quiet(600), loud(800), quiet(1500), loud(800), quiet(1500)],
        );
        assert_eq!(
            starts(&ev).len(),
            2,
            "both candidates announce on energy once the probe is gone"
        );
        let notes = s.take_notes();
        assert_eq!(notes.len(), 1);
        assert!(
            matches!(&notes[0], VadNote::ConfirmUnavailable { reason } if reason.contains("fake probe failure"))
        );
        assert!(s.confirm_unavailable());
    }

    // ----- fixture replay (env-gated, file reading only: no audio device is opened) -----

    fn read_wav16k(path: &Path) -> Option<Vec<f32>> {
        let b = std::fs::read(path).ok()?;
        let pos = b.windows(4).position(|w| w == b"data")? + 8;
        Some(
            b[pos..]
                .chunks_exact(2)
                .map(|c| i16::from_le_bytes([c[0], c[1]]) as f32 / 32768.0)
                .collect(),
        )
    }

    struct Clip {
        class: &'static str,
        why: String,
        text: String,
        samples: Vec<f32>,
        path: PathBuf,
    }

    fn load_clips(dir: &Path, prefix: &str) -> Vec<Clip> {
        const ECHO_SESSIONS: [&str; 3] = ["07-57-11_0404a9", "07-59-35_616395", "08-04-33_ca67c5"];
        const ECHO_TEXTS: [&str; 5] = ["yeah.", "ready?", "okay.", "i'll check.", "a flat."];
        let mut clips = Vec::new();
        let mut sessions: Vec<PathBuf> = std::fs::read_dir(dir)
            .unwrap()
            .flatten()
            .map(|e| e.path())
            .filter(|p| {
                p.file_name()
                    .is_some_and(|n| n.to_string_lossy().starts_with(prefix))
            })
            .collect();
        sessions.sort();
        for sd in sessions {
            let Ok(text) = std::fs::read_to_string(sd.join("events.jsonl")) else {
                continue;
            };
            let (mut recv, mut tr, mut skip) = (
                std::collections::HashMap::new(),
                std::collections::HashMap::new(),
                std::collections::HashMap::new(),
            );
            for l in text.lines() {
                let Ok(j) = serde_json::from_str::<Value>(l) else {
                    continue;
                };
                if j["source"] != "desktop" {
                    continue;
                }
                let id = j["id"].as_str().unwrap_or("").to_string();
                match j["event"].as_str() {
                    Some("segment_received") => {
                        recv.insert(id, j["file"].as_str().unwrap_or("").to_string());
                    }
                    Some("transcript_ready") => {
                        tr.insert(id, j);
                    }
                    Some("segment_skipped") => {
                        skip.insert(id, j);
                    }
                    _ => {}
                }
            }
            let echo_session = ECHO_SESSIONS
                .iter()
                .any(|e| sd.to_string_lossy().contains(e));
            for (id, file) in recv {
                let Some(path) = [sd.join("audio").join(&file), sd.join(&file)]
                    .into_iter()
                    .find(|p| p.exists())
                else {
                    continue;
                };
                let (class, why, text): (&'static str, String, String) =
                    if let Some(s) = skip.get(&id) {
                        (
                            "NOISE",
                            format!("skipped_{}", s["reason"].as_str().unwrap_or("")),
                            String::new(),
                        )
                    } else if let Some(t) = tr.get(&id) {
                        let txt = t["text"].as_str().unwrap_or("").trim().to_string();
                        let gate = t["gate_result"].as_str().unwrap_or("").to_string();
                        if gate == "ok" && !txt.is_empty() {
                            if echo_session && ECHO_TEXTS.contains(&txt.to_lowercase().as_str()) {
                                ("ECHO", gate, txt)
                            } else {
                                ("GENUINE", gate, txt)
                            }
                        } else {
                            (
                                "NOISE",
                                if gate.is_empty() {
                                    "empty".into()
                                } else {
                                    gate
                                },
                                txt,
                            )
                        }
                    } else {
                        continue;
                    };
                if let Some(samples) = read_wav16k(&path) {
                    clips.push(Clip {
                        class,
                        why,
                        text,
                        samples,
                        path,
                    });
                }
            }
        }
        clips
    }

    /// Shares one Silero session across all replayed Segmenters.
    #[derive(Clone)]
    struct SharedStream(Arc<Mutex<super::super::silero::Stream>>);
    impl VoiceProbe for SharedStream {
        fn reset(&mut self) {
            self.0.lock().unwrap().reset()
        }
        fn push(&mut self, s: &[f32]) -> Result<Vec<f32>, String> {
            self.0.lock().unwrap().push(s)
        }
    }

    struct Outcome {
        announced: bool,
        confirm_ms: Option<u64>,
        preroll_kept: Option<bool>,
        first_segment: Option<Vec<f32>>,
        unconfirmed: usize,
    }

    /// Feeds one clip (300 ms pre-roll + speech + <=200 ms tail) plus 1.5 s of silence through a fresh Segmenter.
    fn replay_clip(samples: &[f32], rule: Option<(SharedStream, ConfirmRule)>) -> Outcome {
        let levels: Vec<f32> = samples.chunks_exact(WINDOW).take(15).map(rms).collect();
        let floor = calibrate_floor(&levels);
        let mut s = Segmenter::new_with_floor(cfg(), floor);
        let playback = std::env::var_os("FREDDAI_REPLAY_PLAYBACK_START").is_some();
        if let Some((probe, r)) = rule {
            s.set_voice_probe(Ok(Box::new(probe)));
            s.set_confirm_rule(r);
        }
        let mut ev = Vec::new();
        for c in samples
            .chunks(320)
            .chain(std::iter::repeat_n(&[0.0f32; 320][..], 80))
        {
            s.playback_starting = playback
                && s.total_samples * 1000 / (RATE as u64)
                    < WARMUP_MS + PLAYBACK_START.as_millis() as u64;
            ev.extend(s.feed(c));
        }
        let info = starts(&ev).first().copied();
        let first_segment = segs(&ev).first().map(|v| (*v).clone());
        let n = samples.len().min(4800);
        let preroll_kept = first_segment
            .as_ref()
            .map(|g| g.len() >= n && g[..n] == samples[..n]);
        let unconfirmed = s
            .take_notes()
            .iter()
            .filter(|n| matches!(n, VadNote::OnsetUnconfirmed { .. }))
            .count();
        Outcome {
            announced: info.is_some(),
            confirm_ms: info.map(|i| i.confirm_ms),
            preroll_kept,
            first_segment,
            unconfirmed,
        }
    }

    fn pct(v: &mut [u64], p: f64) -> u64 {
        if v.is_empty() {
            return 0;
        }
        v.sort();
        v[(((v.len() - 1) as f64) * p).round() as usize]
    }

    /// `FREDDAI_CALL_DEBUG_DIR=<.../call-debug> [FREDDAI_CALL_DEBUG_PREFIX=2026-12-15_] cargo test -p freddai-native --lib onset_confirm_tests::onset_replay -- --ignored --nocapture`
    /// Set FREDDAI_REPLAY_PLAYBACK_START=1 to simulate playback starting at the first sample.
    /// Reads WAV clips in place; never opens an audio device and never copies audio.
    #[test]
    #[ignore]
    fn onset_replay() {
        let Ok(dir) = std::env::var("FREDDAI_CALL_DEBUG_DIR") else {
            eprintln!("onset_replay: FREDDAI_CALL_DEBUG_DIR not set, skipping");
            return;
        };
        let prefix =
            std::env::var("FREDDAI_CALL_DEBUG_PREFIX").unwrap_or_else(|_| "2026-12-15_".into());
        let clips = load_clips(Path::new(&dir), &prefix);
        let stream = SharedStream(Arc::new(Mutex::new(
            super::super::silero::Stream::new().expect("silero"),
        )));
        let settings: Vec<(String, Option<ConfirmRule>)> =
            std::iter::once(("OLD energy-only".to_string(), None))
                .chain(
                    [
                        (0.5f32, 32u64),
                        (0.5, 64),
                        (0.5, 96),
                        (0.5, 128),
                        (0.6, 64),
                        (0.7, 64),
                        (0.4, 64),
                    ]
                    .into_iter()
                    .map(|(p, v)| {
                        (
                            format!("NEW prob>={p} voiced>={v}ms"),
                            Some(ConfirmRule {
                                prob: p,
                                voiced_ms: v,
                            }),
                        )
                    }),
                )
                .collect();
        println!(
            "clips: {} ({})",
            clips.len(),
            ["GENUINE", "NOISE", "ECHO"]
                .iter()
                .map(|c| format!("{c}={}", clips.iter().filter(|k| k.class == *c).count()))
                .collect::<Vec<_>>()
                .join(" ")
        );
        for (name, rule) in &settings {
            println!("\n=== {name}");
            println!(
                "{:<8} {:>5} {:>9} {:>8} {:>8} {:>8} {:>10} {:>9}",
                "class", "n", "announced", "med_ms", "p90_ms", "max_ms", "preroll_ok", "unconfirm"
            );
            let mut survivors = Vec::new();
            let mut misses = Vec::new();
            for class in ["GENUINE", "ECHO", "NOISE"] {
                let (mut n, mut ann, mut kept, mut kept_n, mut unconf) = (0, 0, 0, 0, 0);
                let mut lat = Vec::new();
                for c in clips.iter().filter(|c| c.class == class) {
                    n += 1;
                    let o = replay_clip(&c.samples, rule.map(|r| (stream.clone(), r)));
                    unconf += o.unconfirmed;
                    if o.announced {
                        ann += 1;
                        lat.extend(o.confirm_ms);
                        if let Some(k) = o.preroll_kept {
                            kept_n += 1;
                            kept += k as usize;
                        }
                    }
                    if class == "NOISE" && o.announced {
                        survivors.push(format!("{} [{}]", c.path.display(), c.why));
                    }
                    if class == "GENUINE" && !o.announced {
                        misses.push(format!("{} text={:?}", c.path.display(), c.text));
                    }
                }
                println!(
                    "{class:<8} {n:>5} {ann:>9} {:>8} {:>8} {:>8} {:>10} {:>9}",
                    pct(&mut lat.clone(), 0.5),
                    pct(&mut lat.clone(), 0.9),
                    pct(&mut lat, 1.0),
                    format!("{kept}/{kept_n}"),
                    unconf
                );
            }
            for s in survivors.iter().take(12) {
                println!("  NOISE announced: {s}");
            }
            for m in misses.iter().take(12) {
                println!("  GENUINE missed: {m}");
            }
        }
        // Outliers of the shipped rule: slow or pre-roll-clipped GENUINE clips and surviving NOISE, with Silero's whole-clip stats.
        println!(
            "\n=== outliers under the shipped rule (prob>={} voiced>={}ms)",
            CONFIRM_RULE.prob, CONFIRM_RULE.voiced_ms
        );
        for c in &clips {
            let o = replay_clip(&c.samples, Some((stream.clone(), CONFIRM_RULE)));
            let slow = o.confirm_ms.is_some_and(|m| m > 200);
            let clipped = o.preroll_kept == Some(false);
            let survivor = c.class == "NOISE" && o.announced;
            let missed = c.class != "NOISE" && !o.announced;
            if slow || clipped || survivor || missed {
                let v = super::super::silero::analyze(&c.samples).ok();
                let old = replay_clip(&c.samples, None);
                if clipped {
                    let off = |o: &Outcome| {
                        o.first_segment.as_ref().and_then(|g| {
                            c.samples
                                .windows(320)
                                .step_by(320)
                                .position(|w| w == &g[..320])
                                .map(|i| i * 20)
                        })
                    };
                    println!("  clipped detail: new seg starts at clip ms {:?} len_ms={:?}; old preroll_kept={:?} starts at {:?} len_ms={:?}; clip first-300ms rms={:.5}", off(&o), o.first_segment.as_ref().map(|g| g.len() / 16), old.preroll_kept, off(&old), old.first_segment.as_ref().map(|g| g.len() / 16), rms(&c.samples[..4800.min(c.samples.len())]));
                }
                println!(
                    "{} {} [{}] {}/{} confirm_ms={:?} old_confirm_ms={:?} preroll_kept={:?} clip_ms={} clip_voiced_ms={:?} clip_max_prob={:?} text={:?}",
                    c.class, if slow { "SLOW" } else if clipped { "CLIPPED" } else if survivor { "SURVIVOR" } else { "MISSED" },
                    c.why, c.path.parent().and_then(|p| p.parent()).and_then(|p| p.file_name()).unwrap().to_string_lossy(), c.path.file_name().unwrap().to_string_lossy(),
                    o.confirm_ms, old.confirm_ms, o.preroll_kept, c.samples.len() / 16, v.map(|v| v.voiced_ms), v.map(|v| (v.max_prob * 1000.0).round() / 1000.0), c.text
                );
            }
        }
        // Opening words: transcribe the NEW rule's first segment of five genuine clips in-process with the local
        // model (FREDDAI_ONSET_STT_ROOT = the voice root holding settings.json + models/). Nothing is written to disk.
        if let Ok(root) = std::env::var("FREDDAI_ONSET_STT_ROOT") {
            let mut n = 0;
            // The clips whose segment now starts later than the clip start come first (worst case for opening words).
            let mut order: Vec<&Clip> = clips
                .iter()
                .filter(|c| c.class == "GENUINE" && c.samples.len() > 16_000 * 3)
                .collect();
            order.sort_by_key(|c| {
                replay_clip(&c.samples, Some((stream.clone(), CONFIRM_RULE))).preroll_kept
                    != Some(false)
            });
            for c in order {
                let o = replay_clip(&c.samples, Some((stream.clone(), CONFIRM_RULE)));
                let Some(seg) = o.first_segment else { continue };
                let norm = |t: &str| {
                    t.split_whitespace()
                        .take(4)
                        .map(|w| {
                            w.trim_matches(|ch: char| !ch.is_alphanumeric())
                                .to_lowercase()
                        })
                        .collect::<Vec<_>>()
                        .join(" ")
                };
                let got = super::super::transcribe::transcribe_samples(Path::new(&root), &seg)
                    .map(|t| t.text)
                    .unwrap_or_else(|e| format!("<error {e}>"));
                println!(
                    "STT {n} preroll_kept={:?} logged={:?} new_segment={:?} first4_match={}",
                    o.preroll_kept,
                    norm(&c.text),
                    norm(&got),
                    norm(&c.text) == norm(&got)
                );
                n += 1;
                if n >= 7 {
                    break;
                }
            }
        }
    }
}
