//! Pipecat Smart Turn v3 (ONNX, embedded, BSD-2-Clause, see assets/SMART_TURN_LICENSE.txt): the probability that the
//! speaker has FINISHED their turn, from the last 8 s of 16 kHz mono audio. Preprocessing replicates upstream
//! `inference.py`: last 8 s, zero-padded at the start, `WhisperFeatureExtractor(chunk_length=8)` with
//! `do_normalize=True` -> `input_features` (1, 80, 800) f32; output is already a sigmoid probability.
//! The fp32 model is used on purpose: the int8 `-cpu` build swings by +-0.15 on mid-range clips from 1e-5 feature noise or
//! the ORT optimisation level, so its output is not reproducible against upstream Python.
//! Runs on worker threads, never the audio thread. The session is loaded once, lazily.

use ort::{inputs, session::Session, value::Tensor};
use realfft::RealFftPlanner;
use std::sync::{Mutex, OnceLock};

static MODEL: &[u8] = include_bytes!("assets/smart_turn_v3.onnx");

const SAMPLE_RATE: usize = 16_000;
const WINDOW_SAMPLES: usize = 8 * SAMPLE_RATE;
const N_FFT: usize = 400;
const HOP: usize = 160;
const N_MELS: usize = 80;
const N_BINS: usize = N_FFT / 2 + 1;
const N_FRAMES: usize = WINDOW_SAMPLES / HOP; // 800 (the 801st STFT frame is dropped, as upstream)

#[derive(Debug, Clone, Copy)]
pub struct TurnVerdict {
    /// Probability that the speaker has finished their turn (1 = complete).
    pub probability: f32,
    pub elapsed_ms: u32,
}

static SESSION: OnceLock<Mutex<Result<Session, String>>> = OnceLock::new();

fn load() -> Result<Session, ort::Error> {
    let mut b = Session::builder()?;
    b = b.with_intra_threads(1)?;
    b.commit_from_memory(MODEL)
}

fn session() -> &'static Mutex<Result<Session, String>> {
    SESSION.get_or_init(|| {
        Mutex::new(load().map_err(|e| format!("could not load Smart Turn model: {e}")))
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

fn hz_to_mel(f: f64) -> f64 {
    if f >= 1000.0 {
        15.0 + (f / 1000.0).ln() / (6.4f64.ln() / 27.0)
    } else {
        f / (200.0 / 3.0)
    }
}

fn mel_to_hz(m: f64) -> f64 {
    if m >= 15.0 {
        1000.0 * ((6.4f64.ln() / 27.0) * (m - 15.0)).exp()
    } else {
        m * (200.0 / 3.0)
    }
}

/// Slaney-scale, slaney-normalised mel filter bank (HF `mel_filter_bank`), row-major `[N_MELS][N_BINS]`.
fn mel_filters() -> Vec<f32> {
    let (mel_min, mel_max) = (hz_to_mel(0.0), hz_to_mel(SAMPLE_RATE as f64 / 2.0));
    let pts: Vec<f64> = (0..N_MELS + 2)
        .map(|i| mel_to_hz(mel_min + (mel_max - mel_min) * i as f64 / (N_MELS + 1) as f64))
        .collect();
    let mut out = vec![0f32; N_MELS * N_BINS];
    for m in 0..N_MELS {
        let (lo, c, hi) = (pts[m], pts[m + 1], pts[m + 2]);
        let enorm = 2.0 / (hi - lo);
        for k in 0..N_BINS {
            let f = (SAMPLE_RATE as f64 / 2.0) * k as f64 / (N_BINS - 1) as f64;
            let w = ((f - lo) / (c - lo)).min((hi - f) / (hi - c)).max(0.0);
            out[m * N_BINS + k] = (w * enorm) as f32;
        }
    }
    out
}

fn filters() -> &'static [f32] {
    static F: OnceLock<Vec<f32>> = OnceLock::new();
    F.get_or_init(mel_filters)
}

/// Whisper-style log-mel features for exactly `WINDOW_SAMPLES` samples: row-major `[N_MELS][N_FRAMES]`.
fn log_mel(window: &[f32]) -> Vec<f32> {
    debug_assert_eq!(window.len(), WINDOW_SAMPLES);
    // do_normalize: zero mean, unit variance over the whole (already padded) waveform.
    let n = window.len() as f64;
    let mean = window.iter().map(|&x| x as f64).sum::<f64>() / n;
    let var = window
        .iter()
        .map(|&x| (x as f64 - mean).powi(2))
        .sum::<f64>()
        / n;
    let inv = 1.0 / (var + 1e-7).sqrt();
    let x: Vec<f32> = window
        .iter()
        .map(|&s| ((s as f64 - mean) * inv) as f32)
        .collect();

    // STFT: center=True with reflect padding, periodic hann window.
    let pad = N_FFT / 2;
    let mut padded = Vec::with_capacity(x.len() + 2 * pad);
    padded.extend((1..=pad).rev().map(|i| x[i]));
    padded.extend_from_slice(&x);
    padded.extend((0..pad).map(|i| x[x.len() - 2 - i]));
    let hann: Vec<f32> = (0..N_FFT)
        .map(|i| (0.5 - 0.5 * (2.0 * std::f64::consts::PI * i as f64 / N_FFT as f64).cos()) as f32)
        .collect();
    let fft = RealFftPlanner::<f32>::new().plan_fft_forward(N_FFT);
    let mut input = fft.make_input_vec();
    let mut spec = fft.make_output_vec();
    let mut scratch = fft.make_scratch_vec();
    let mut power = vec![0f32; N_BINS * N_FRAMES]; // [bin][frame]
    for t in 0..N_FRAMES {
        for (i, v) in input.iter_mut().enumerate() {
            *v = padded[t * HOP + i] * hann[i];
        }
        fft.process_with_scratch(&mut input, &mut spec, &mut scratch)
            .expect("fft length");
        for (k, c) in spec.iter().enumerate() {
            power[k * N_FRAMES + t] = c.re * c.re + c.im * c.im;
        }
    }

    let fb = filters();
    let mut mel = vec![0f32; N_MELS * N_FRAMES];
    for m in 0..N_MELS {
        let row = &mut mel[m * N_FRAMES..(m + 1) * N_FRAMES];
        for k in 0..N_BINS {
            let w = fb[m * N_BINS + k];
            if w != 0.0 {
                for (o, p) in row.iter_mut().zip(&power[k * N_FRAMES..(k + 1) * N_FRAMES]) {
                    *o += w * p;
                }
            }
        }
    }
    for v in mel.iter_mut() {
        *v = v.max(1e-10).log10();
    }
    let max = mel.iter().cloned().fold(f32::MIN, f32::max);
    for v in mel.iter_mut() {
        *v = (v.max(max - 8.0) + 4.0) / 4.0;
    }
    mel
}

/// `samples`: 16 kHz mono f32, any length. Uses the LAST 8 seconds (zero-padded at the start when shorter).
/// Err means the check could not run; the caller must log it loudly.
pub fn analyze(samples: &[f32]) -> Result<TurnVerdict, String> {
    let started = std::time::Instant::now();
    let mut window = vec![0f32; WINDOW_SAMPLES];
    let tail = &samples[samples.len().saturating_sub(WINDOW_SAMPLES)..];
    window[WINDOW_SAMPLES - tail.len()..].copy_from_slice(tail);
    let feats = log_mel(&window);

    let mut guard = session().lock().unwrap_or_else(|p| p.into_inner());
    let sess = guard.as_mut().map_err(|e| e.clone())?;
    let run = |e: ort::Error| format!("Smart Turn run failed: {e}");
    let input = Tensor::from_array(([1usize, N_MELS, N_FRAMES], feats)).map_err(run)?;
    let out = sess.run(inputs!["input_features" => input]).map_err(run)?;
    let (_, prob) = out[0].try_extract_tensor::<f32>().map_err(run)?;
    let probability = prob
        .first()
        .copied()
        .ok_or("Smart Turn returned an empty output")?;
    if !probability.is_finite() {
        return Err(format!(
            "Smart Turn returned a non-finite probability ({probability})"
        ));
    }
    Ok(TurnVerdict {
        probability,
        elapsed_ms: started.elapsed().as_millis().min(u32::MAX as u128) as u32,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn say_16k(text: &str, name: &str) -> Vec<f32> {
        let wav = std::env::temp_dir().join(format!("freddai_turn_{name}.wav"));
        let ok = std::process::Command::new("say")
            .args([
                "-o",
                wav.to_str().unwrap(),
                "--data-format=LEI16@16000",
                text,
            ])
            .status()
            .map(|s| s.success())
            .unwrap_or(false);
        assert!(ok, "say failed for {text:?}");
        let b = std::fs::read(&wav).unwrap();
        let pos = b.windows(4).position(|w| w == b"data").expect("data chunk") + 8;
        b[pos..]
            .chunks_exact(2)
            .map(|c| i16::from_le_bytes([c[0], c[1]]) as f32 / 32768.0)
            .collect()
    }

    #[test]
    fn finished_turns_score_high_unfinished_low() {
        let finished = [
            "What's the weather like in Paris today?",
            "Can you hear me?",
            "Yes.",
        ];
        let unfinished = [
            "I was thinking that maybe we could",
            "So the thing is, um",
            "I wanted to ask you about the",
        ];
        for (i, t) in finished.iter().enumerate() {
            let v = analyze(&say_16k(t, &format!("f{i}"))).expect("analyze");
            println!(
                "finished   p={:.4} elapsed_ms={} {t:?}",
                v.probability, v.elapsed_ms
            );
            assert!(
                v.probability > 0.5,
                "{t:?} should be a finished turn, got {}",
                v.probability
            );
        }
        for (i, t) in unfinished.iter().enumerate() {
            let v = analyze(&say_16k(t, &format!("u{i}"))).expect("analyze");
            println!(
                "unfinished p={:.4} elapsed_ms={} {t:?}",
                v.probability, v.elapsed_ms
            );
            assert!(
                v.probability < 0.5,
                "{t:?} should be an unfinished turn, got {}",
                v.probability
            );
        }
    }

    /// Manual cross-check against upstream's Python: `SMART_TURN_WAVS=a.wav,b.wav cargo test ... -- --nocapture`.
    #[test]
    fn print_probabilities_for_env_wavs() {
        for path in std::env::var("SMART_TURN_WAVS")
            .unwrap_or_default()
            .split(',')
            .filter(|p| !p.is_empty())
        {
            let b = std::fs::read(path).unwrap();
            let pos = b.windows(4).position(|w| w == b"data").expect("data chunk") + 8;
            let s: Vec<f32> = b[pos..]
                .chunks_exact(2)
                .map(|c| i16::from_le_bytes([c[0], c[1]]) as f32 / 32768.0)
                .collect();
            let v = analyze(&s).expect("analyze");
            println!("RUST {path} {:.4} {}ms", v.probability, v.elapsed_ms);
        }
    }

    #[test]
    fn handles_empty_and_long_input() {
        assert!(analyze(&[]).is_ok());
        assert!(analyze(&vec![0.01; 20 * SAMPLE_RATE]).is_ok());
    }
}
