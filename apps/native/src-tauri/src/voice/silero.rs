//! Silero VAD v5 (ONNX, embedded) used as a real "is this a human voice" check on finished call segments.
//! The energy VAD in `call.rs` only measures loudness, so a door slam passes it; Silero does not.
//! Runs on the transcription worker thread, never the audio thread. The session is loaded once, lazily.

use ort::{inputs, session::Session, value::Tensor};
use std::sync::{Mutex, OnceLock};

static MODEL: &[u8] = include_bytes!("assets/silero_vad.onnx");

/// Silero v5 consumes 512-sample frames at 16 kHz, each preceded by the last 64 samples of the previous frame.
pub const CHUNK: usize = 512;
const CONTEXT: usize = 64;
const SAMPLE_RATE: i64 = 16_000;
/// A chunk counts as voiced at or above this speech probability.
pub const VOICE_PROB: f32 = 0.5;
/// A segment needs at least this much voiced time to be sent to STT.
pub const MIN_VOICED_MS: u64 = 150;

#[derive(Debug, Clone, Copy)]
pub struct VoiceStats {
    pub voiced_ms: u64,
    pub max_prob: f32,
    /// First positive frame, in samples of the original 16 kHz clip.
    pub first_voice: Option<usize>,
}

impl VoiceStats {
    pub fn is_voice(&self) -> bool {
        self.voiced_ms >= MIN_VOICED_MS
    }
}

static SESSION: OnceLock<Mutex<Result<Session, String>>> = OnceLock::new();

fn load() -> Result<Session, ort::Error> {
    let mut b = Session::builder()?;
    b = b.with_intra_threads(1)?;
    b.commit_from_memory(MODEL)
}

fn session() -> &'static Mutex<Result<Session, String>> {
    SESSION.get_or_init(|| {
        Mutex::new(load().map_err(|e| format!("could not load Silero VAD model: {e}")))
    })
}

/// Loads the model now (idempotent: a loaded session returns immediately). Returns the milliseconds this call spent loading.
pub fn warm() -> Result<u64, String> {
    let started = std::time::Instant::now();
    let guard = session().lock().unwrap_or_else(|p| p.into_inner());
    guard
        .as_ref()
        .map(|_| started.elapsed().as_millis() as u64)
        .map_err(|e| e.clone())
}

/// One Silero frame: `chunk` (zero-padded to `CHUNK`) preceded by the carried context; updates `state` and `context`.
fn infer(
    sess: &mut Session,
    state: &mut [f32],
    context: &mut [f32; CONTEXT],
    chunk: &[f32],
) -> Result<f32, String> {
    let mut frame = Vec::with_capacity(CONTEXT + CHUNK);
    frame.extend_from_slice(context);
    frame.extend_from_slice(chunk);
    frame.resize(CONTEXT + CHUNK, 0.0); // zero-pad a short tail
    context.copy_from_slice(&frame[CHUNK..CHUNK + CONTEXT]);
    let run = |e: ort::Error| format!("Silero VAD run failed: {e}");
    let input = Tensor::from_array(([1usize, CONTEXT + CHUNK], frame)).map_err(run)?;
    let st = Tensor::from_array(([2usize, 1, 128], state.to_vec())).map_err(run)?;
    let sr = Tensor::from_array(([1usize], vec![SAMPLE_RATE])).map_err(run)?;
    let out = sess
        .run(inputs!["input" => input, "state" => st, "sr" => sr])
        .map_err(run)?;
    let (_, prob) = out["output"].try_extract_tensor::<f32>().map_err(run)?;
    let p = prob.first().copied().unwrap_or(0.0);
    let (_, new_state) = out["stateN"].try_extract_tensor::<f32>().map_err(run)?;
    state.copy_from_slice(new_state);
    Ok(p)
}

/// Speech statistics for 16 kHz mono samples. Err means the check could not run (caller must log it loudly).
pub fn analyze(samples: &[f32]) -> Result<VoiceStats, String> {
    let mut guard = session().lock().unwrap_or_else(|p| p.into_inner());
    let sess = guard.as_mut().map_err(|e| e.clone())?;

    let mut state = vec![0f32; 2 * 128];
    let mut context = [0f32; CONTEXT];
    let (mut voiced, mut max_prob) = (0u64, 0f32);
    let mut first_voice = None;
    for (index, chunk) in samples.chunks(CHUNK).enumerate() {
        let p = infer(sess, &mut state, &mut context, chunk)?;
        max_prob = max_prob.max(p);
        if p >= VOICE_PROB {
            first_voice.get_or_insert(index * CHUNK);
            voiced += chunk.len() as u64 * 1000 / SAMPLE_RATE as u64;
        }
    }
    Ok(VoiceStats {
        voiced_ms: voiced,
        max_prob,
        first_voice,
    })
}

/// Incremental Silero for the live call's onset check: owns its own ONNX session (so it never waits on the
/// transcription worker's `analyze`), buffers input to `CHUNK` frames and returns one probability per full frame.
pub struct Stream {
    sess: Session,
    state: Vec<f32>,
    context: [f32; CONTEXT],
    pending: Vec<f32>,
}

impl Stream {
    /// Loads a private session and runs one silent frame so the first live frame is not charged the warm-up.
    pub fn new() -> Result<Self, String> {
        let sess = load().map_err(|e| format!("could not load Silero VAD model: {e}"))?;
        let mut s = Self {
            sess,
            state: vec![0f32; 2 * 128],
            context: [0f32; CONTEXT],
            pending: Vec::new(),
        };
        s.push(&[0.0; CHUNK])?;
        s.reset();
        Ok(s)
    }

    /// Forgets all audio and recurrent state (start of a new candidate).
    pub fn reset(&mut self) {
        self.state.iter_mut().for_each(|v| *v = 0.0);
        self.context = [0f32; CONTEXT];
        self.pending.clear();
    }

    /// Feeds 16 kHz samples; returns the speech probability of each `CHUNK` frame completed by them.
    pub fn push(&mut self, samples: &[f32]) -> Result<Vec<f32>, String> {
        self.pending.extend_from_slice(samples);
        let mut probs = Vec::new();
        while self.pending.len() >= CHUNK {
            let chunk: Vec<f32> = self.pending.drain(..CHUNK).collect();
            probs.push(infer(
                &mut self.sess,
                &mut self.state,
                &mut self.context,
                &chunk,
            )?);
        }
        Ok(probs)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn read_wav16k(path: &str) -> Vec<f32> {
        let b = std::fs::read(path).unwrap_or_else(|e| panic!("{path}: {e}"));
        // Find the "data" chunk of a canonical 16-bit mono PCM WAV.
        let pos = b.windows(4).position(|w| w == b"data").expect("data chunk") + 8;
        b[pos..]
            .chunks_exact(2)
            .map(|c| i16::from_le_bytes([c[0], c[1]]) as f32 / 32768.0)
            .collect()
    }

    struct Rng(u32);
    impl Rng {
        fn next(&mut self) -> f32 {
            self.0 ^= self.0 << 13;
            self.0 ^= self.0 >> 17;
            self.0 ^= self.0 << 5;
            (self.0 as f32 / u32::MAX as f32) * 2.0 - 1.0
        }
    }

    /// ~660 ms clip: quiet noise floor with a 30 ms decaying-noise + low-thump transient (door slam).
    fn door_slam() -> Vec<f32> {
        let mut r = Rng(0x1234_5678);
        let mut v: Vec<f32> = (0..660 * 16).map(|_| r.next() * 0.0007).collect();
        let start = 200 * 16;
        for i in 0..30 * 16 {
            let t = i as f32 / 16_000.0;
            let env = (-t / 0.008).exp();
            let thump = (2.0 * std::f32::consts::PI * 60.0 * t).sin() * 0.5;
            v[start + i] += (r.next() * 0.6 + thump) * env;
        }
        v
    }

    #[test]
    fn silero_accepts_speech_rejects_transient_and_silence() {
        let wav = "/tmp/freddai_silero_speech.wav";
        let ok = std::process::Command::new("sh")
            .args(["-c", &format!("say -o /tmp/freddai_silero_speech.aiff 'Can you check my calendar for tomorrow' && afconvert -f WAVE -d LEI16@16000 -c 1 /tmp/freddai_silero_speech.aiff {wav}")])
            .status()
            .map(|s| s.success())
            .unwrap_or(false);
        assert!(ok, "say/afconvert failed");
        let speech = analyze(&read_wav16k(wav)).expect("speech analyze");
        let slam = analyze(&door_slam()).expect("slam analyze");
        let silence = analyze(&vec![0.0; 660 * 16]).expect("silence analyze");
        println!(
            "speech:  voiced_ms={} max_prob={:.3}",
            speech.voiced_ms, speech.max_prob
        );
        println!(
            "door:    voiced_ms={} max_prob={:.3}",
            slam.voiced_ms, slam.max_prob
        );
        println!(
            "silence: voiced_ms={} max_prob={:.3}",
            silence.voiced_ms, silence.max_prob
        );
        assert!(speech.is_voice(), "speech must be accepted");
        assert!(!slam.is_voice(), "door slam must be rejected");
        assert!(!silence.is_voice(), "silence must be rejected");
    }
}
