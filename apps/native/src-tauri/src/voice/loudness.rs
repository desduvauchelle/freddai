//! Reply loudness normalisation for spoken call replies (16-bit PCM WAV, mono or interleaved).
//!
//! The local TTS comes out around -22 LUFS with peaks near -3 dBFS, which is quiet on a phone
//! loudspeaker. One pass: BS.1770 integrated loudness (K-weighted, gated) -> a linear gain toward
//! `TARGET_LUFS`, then a short-lookahead peak limiter so nothing exceeds `CEILING_DBFS`.
//! The gain is computed from the first chunk of a reply and reused for its later chunks, so
//! sentences of one reply do not jump in level.

use std::sync::Mutex;

pub const TARGET_LUFS: f64 = -16.0;
pub const CEILING_DBFS: f64 = -1.0;
/// Never amplify by more than this (a near-silent chunk must not become loud noise).
pub const MAX_GAIN_DB: f64 = 14.0;
/// Chunks quieter than this are never attenuated or boosted (they are silence for our purposes).
const SILENCE_LUFS: f64 = -60.0;
const LOOKAHEAD_MS: f64 = 4.0;

#[derive(Debug, Clone, PartialEq)]
pub struct Report {
    pub applied: bool,
    pub reason: &'static str,
    pub lufs_in: Option<f64>,
    pub gain_db: f64,
    pub peak_in_dbfs: f64,
    pub peak_out_dbfs: f64,
    pub ms: f64,
}

fn db(x: f64) -> f64 {
    20.0 * x.max(1e-9).log10()
}

struct Biquad {
    b: [f64; 3],
    a: [f64; 2],
    z: [f64; 2],
}
impl Biquad {
    fn run(&mut self, x: f64) -> f64 {
        let y = self.b[0] * x + self.z[0];
        self.z[0] = self.b[1] * x - self.a[0] * y + self.z[1];
        self.z[1] = self.b[2] * x - self.a[1] * y;
        y
    }
}

/// BS.1770 K-weighting (high-shelf then RLB high-pass) for any sample rate.
fn k_weighting(fs: f64) -> [Biquad; 2] {
    let (g, q, fc) = (
        3.99984385397_f64,
        0.7071752369554193_f64,
        1681.9744509555319_f64,
    );
    let k = (std::f64::consts::PI * fc / fs).tan();
    let vh = 10f64.powf(g / 20.0);
    let vb = vh.powf(0.4996667741545416);
    let a0 = 1.0 + k / q + k * k;
    let shelf = Biquad {
        b: [
            (vh + vb * k / q + k * k) / a0,
            2.0 * (k * k - vh) / a0,
            (vh - vb * k / q + k * k) / a0,
        ],
        a: [2.0 * (k * k - 1.0) / a0, (1.0 - k / q + k * k) / a0],
        z: [0.0; 2],
    };
    let (q2, fc2) = (0.5003270373253953_f64, 38.13547087613982_f64);
    let k2 = (std::f64::consts::PI * fc2 / fs).tan();
    let a0 = 1.0 + k2 / q2 + k2 * k2;
    let hp = Biquad {
        b: [1.0, -2.0, 1.0],
        a: [2.0 * (k2 * k2 - 1.0) / a0, (1.0 - k2 / q2 + k2 * k2) / a0],
        z: [0.0; 2],
    };
    [shelf, hp]
}

/// Integrated loudness (LUFS) of mono samples in [-1, 1]; `None` when everything is below the absolute gate.
pub fn integrated_lufs(samples: &[f32], fs: u32) -> Option<f64> {
    if samples.is_empty() {
        return None;
    }
    let mut f = k_weighting(fs as f64);
    let sq: Vec<f64> = samples
        .iter()
        .map(|&s| {
            let m = f[0].run(s as f64);
            let y = f[1].run(m);
            y * y
        })
        .collect();
    let block = (fs as usize * 4 / 10).max(1);
    let hop = (fs as usize / 10).max(1);
    let mut means = Vec::new();
    if sq.len() <= block {
        means.push(sq.iter().sum::<f64>() / sq.len() as f64);
    } else {
        let mut start = 0;
        while start + block <= sq.len() {
            means.push(sq[start..start + block].iter().sum::<f64>() / block as f64);
            start += hop;
        }
    }
    let lufs = |ms: f64| -0.691 + 10.0 * ms.max(1e-12).log10();
    let abs: Vec<f64> = means.iter().copied().filter(|&m| lufs(m) > -70.0).collect();
    if abs.is_empty() {
        return None;
    }
    let rel_gate = lufs(abs.iter().sum::<f64>() / abs.len() as f64) - 10.0;
    let kept: Vec<f64> = abs.into_iter().filter(|&m| lufs(m) > rel_gate).collect();
    if kept.is_empty() {
        return None;
    }
    Some(lufs(kept.iter().sum::<f64>() / kept.len() as f64))
}

/// Linear gain (dB) that brings `lufs` to the target, never negative and capped at `MAX_GAIN_DB`.
pub fn gain_db_for(lufs: f64) -> f64 {
    (TARGET_LUFS - lufs).clamp(0.0, MAX_GAIN_DB)
}

/// Applies `gain_db`, then limits peaks to the ceiling with a smooth lookahead gain envelope.
pub fn apply_gain_limited(samples: &mut [f32], fs: u32, gain_db: f64) {
    if samples.is_empty() {
        return;
    }
    let g = 10f64.powf(gain_db / 20.0) as f32;
    let ceil = 10f64.powf(CEILING_DBFS / 20.0) as f32;
    let n = samples.len();
    // Per-sample gain needed to stay under the ceiling.
    let need: Vec<f32> = samples
        .iter()
        .map(|&s| {
            let a = (s * g).abs();
            if a > ceil {
                ceil / a
            } else {
                1.0
            }
        })
        .collect();
    let w = ((fs as f64 * LOOKAHEAD_MS / 1000.0) as usize).max(1);
    // Sliding minimum over [i - w, i + w] (monotonic deque), then a centred box smooth of width 2w+1:
    // the envelope reaches the needed reduction before the peak and releases after it.
    let mut mins = vec![1.0f32; n];
    let mut dq: std::collections::VecDeque<usize> = std::collections::VecDeque::new();
    let mut next = 0usize;
    for i in 0..n {
        let hi = (i + w).min(n - 1);
        while next <= hi {
            while dq.back().map_or(false, |&b| need[b] >= need[next]) {
                dq.pop_back();
            }
            dq.push_back(next);
            next += 1;
        }
        while dq.front().map_or(false, |&f| f + w < i) {
            dq.pop_front();
        }
        mins[i] = need[*dq.front().unwrap()];
    }
    let mut prefix = vec![0.0f64; n + 1];
    for i in 0..n {
        prefix[i + 1] = prefix[i] + mins[i] as f64;
    }
    for i in 0..n {
        let lo = i.saturating_sub(w);
        let hi = (i + w).min(n - 1);
        let env = ((prefix[hi + 1] - prefix[lo]) / (hi + 1 - lo) as f64) as f32;
        // `env <= need` is not guaranteed at edges of the box, so clamp to the hard requirement.
        samples[i] = (samples[i] * g * env.min(need[i])).clamp(-ceil, ceil);
    }
}

fn data_chunk(wav: &[u8]) -> Option<(usize, usize, u16, u32)> {
    if wav.len() < 44 || &wav[0..4] != b"RIFF" || &wav[8..12] != b"WAVE" {
        return None;
    }
    let (mut pos, mut channels, mut rate, mut bits, mut fmt) = (12usize, 0u16, 0u32, 0u16, 0u16);
    while pos + 8 <= wav.len() {
        let id = &wav[pos..pos + 4];
        let size = u32::from_le_bytes(wav[pos + 4..pos + 8].try_into().ok()?) as usize;
        let body = pos + 8;
        if id == b"fmt " && body + 16 <= wav.len() {
            fmt = u16::from_le_bytes(wav[body..body + 2].try_into().ok()?);
            channels = u16::from_le_bytes(wav[body + 2..body + 4].try_into().ok()?);
            rate = u32::from_le_bytes(wav[body + 4..body + 8].try_into().ok()?);
            bits = u16::from_le_bytes(wav[body + 14..body + 16].try_into().ok()?);
        } else if id == b"data" {
            if fmt != 1 || bits != 16 || channels == 0 || rate == 0 {
                return None;
            }
            let end = if size == 0 || body + size > wav.len() {
                wav.len()
            } else {
                body + size
            };
            return Some((body, end - body, channels, rate));
        }
        pos = body + size + (size & 1);
    }
    None
}

/// Per-reply gain memory, so every chunk of a reply gets the first chunk's gain.
static REPLY_GAIN: Mutex<Vec<(String, f64)>> = Mutex::new(Vec::new());
const REPLY_GAIN_KEEP: usize = 16;

fn reply_gain(reply: Option<&str>, computed: f64) -> f64 {
    let Some(reply) = reply else { return computed };
    let mut g = REPLY_GAIN.lock().unwrap_or_else(|e| e.into_inner());
    if let Some((_, v)) = g.iter().find(|(r, _)| r == reply) {
        return *v;
    }
    if g.len() >= REPLY_GAIN_KEEP {
        g.remove(0);
    }
    g.push((reply.to_string(), computed));
    computed
}

/// Normalises a 16-bit PCM WAV in place. Unsupported or silent input is returned unchanged with a reason in the report.
pub fn normalize_wav(wav: &mut [u8], reply: Option<&str>) -> Report {
    let started = std::time::Instant::now();
    let fail = |reason: &'static str, started: std::time::Instant| Report {
        applied: false,
        reason,
        lufs_in: None,
        gain_db: 0.0,
        peak_in_dbfs: f64::NEG_INFINITY,
        peak_out_dbfs: f64::NEG_INFINITY,
        ms: started.elapsed().as_secs_f64() * 1000.0,
    };
    let Some((off, len, channels, rate)) = data_chunk(wav) else {
        return fail("unsupported_wav", started);
    };
    let ch = channels as usize;
    let frames = len / 2 / ch;
    if frames == 0 {
        return fail("empty", started);
    }
    let sample = |wav: &[u8], i: usize| {
        i16::from_le_bytes([wav[off + 2 * i], wav[off + 2 * i + 1]]) as f32 / 32768.0
    };
    // Loudness and processing run on channel 0 for mono; interleaved input is processed per channel with one shared gain.
    let mut chans: Vec<Vec<f32>> = (0..ch)
        .map(|c| (0..frames).map(|f| sample(wav, f * ch + c)).collect())
        .collect();
    let peak_in = chans.iter().flatten().fold(0f32, |m, &s| m.max(s.abs())) as f64;
    let mono: Vec<f32> = (0..frames)
        .map(|f| chans.iter().map(|c| c[f]).sum::<f32>() / ch as f32)
        .collect();
    let lufs = integrated_lufs(&mono, rate);
    let Some(l) = lufs.filter(|&l| l > SILENCE_LUFS) else {
        let mut r = fail("silence", started);
        r.lufs_in = lufs;
        r.peak_in_dbfs = db(peak_in);
        r.peak_out_dbfs = db(peak_in);
        return r;
    };
    let gain_db = reply_gain(reply, gain_db_for(l));
    for c in chans.iter_mut() {
        apply_gain_limited(c, rate, gain_db);
    }
    let mut peak_out = 0f32;
    for f in 0..frames {
        for c in 0..ch {
            let v = chans[c][f];
            peak_out = peak_out.max(v.abs());
            let q = (v * 32768.0).round().clamp(-32768.0, 32767.0) as i16;
            let o = off + 2 * (f * ch + c);
            wav[o..o + 2].copy_from_slice(&q.to_le_bytes());
        }
    }
    Report {
        applied: true,
        reason: "ok",
        lufs_in: Some(l),
        gain_db,
        peak_in_dbfs: db(peak_in),
        peak_out_dbfs: db(peak_out as f64),
        ms: started.elapsed().as_secs_f64() * 1000.0,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn wav_of(samples: &[f32], rate: u32) -> Vec<u8> {
        let data: Vec<u8> = samples
            .iter()
            .flat_map(|s| ((s * 32767.0).round() as i16).to_le_bytes())
            .collect();
        let mut w = Vec::new();
        w.extend_from_slice(b"RIFF");
        w.extend_from_slice(&(36 + data.len() as u32).to_le_bytes());
        w.extend_from_slice(b"WAVEfmt ");
        w.extend_from_slice(&16u32.to_le_bytes());
        w.extend_from_slice(&1u16.to_le_bytes());
        w.extend_from_slice(&1u16.to_le_bytes());
        w.extend_from_slice(&rate.to_le_bytes());
        w.extend_from_slice(&(rate * 2).to_le_bytes());
        w.extend_from_slice(&2u16.to_le_bytes());
        w.extend_from_slice(&16u16.to_le_bytes());
        w.extend_from_slice(b"data");
        w.extend_from_slice(&(data.len() as u32).to_le_bytes());
        w.extend_from_slice(&data);
        w
    }
    fn read(w: &[u8]) -> Vec<f32> {
        let (off, len, _, _) = data_chunk(w).unwrap();
        (0..len / 2)
            .map(|i| i16::from_le_bytes([w[off + 2 * i], w[off + 2 * i + 1]]) as f32 / 32768.0)
            .collect()
    }
    /// Speech-like test signal: a 220 Hz + 1.1 kHz mix with a syllable-rate envelope, `amp` peak.
    fn speechish(amp: f32, secs: f32, rate: u32) -> Vec<f32> {
        (0..(secs * rate as f32) as usize)
            .map(|i| {
                let t = i as f32 / rate as f32;
                let env = 0.5 + 0.5 * (2.0 * std::f32::consts::PI * 3.0 * t).sin().abs();
                amp * env
                    * (0.7 * (2.0 * std::f32::consts::PI * 220.0 * t).sin()
                        + 0.3 * (2.0 * std::f32::consts::PI * 1100.0 * t).sin())
            })
            .collect()
    }

    #[test]
    fn full_scale_1khz_sine_is_about_minus_3_lufs() {
        let s: Vec<f32> = (0..48000)
            .map(|i| (2.0 * std::f32::consts::PI * 1000.0 * i as f32 / 48000.0).sin())
            .collect();
        let l = integrated_lufs(&s, 48000).unwrap();
        assert!((l - -3.01).abs() < 0.3, "{l}");
    }

    #[test]
    fn quiet_input_gets_louder_to_target() {
        let mut w = wav_of(&speechish(0.08, 3.0, 24000), 24000);
        let before = integrated_lufs(&read(&w), 24000).unwrap();
        let r = normalize_wav(&mut w, None);
        let after = integrated_lufs(&read(&w), 24000).unwrap();
        assert!(r.applied && after > before + 5.0, "{before} -> {after}");
        assert!((after - TARGET_LUFS).abs() < 1.5, "{after}");
    }

    #[test]
    fn loud_input_is_not_clipped_and_stays_under_ceiling() {
        let mut w = wav_of(&speechish(0.95, 2.0, 24000), 24000);
        let r = normalize_wav(&mut w, None);
        assert!(read(&w)
            .iter()
            .all(|s| s.abs() <= 10f32.powf(CEILING_DBFS as f32 / 20.0) + 1e-3));
        assert!(
            r.peak_out_dbfs <= CEILING_DBFS + 0.05,
            "{}",
            r.peak_out_dbfs
        );
    }

    #[test]
    fn peaky_quiet_input_is_limited_not_clipped() {
        let mut s = speechish(0.05, 2.0, 24000);
        s[24000] = 0.7;
        s[24001] = -0.7; // one loud transient
        let mut w = wav_of(&s, 24000);
        let r = normalize_wav(&mut w, None);
        assert!(
            r.peak_out_dbfs <= CEILING_DBFS + 0.05,
            "{}",
            r.peak_out_dbfs
        );
    }

    #[test]
    fn silence_stays_silence() {
        let mut w = wav_of(&vec![0.0; 24000], 24000);
        let orig = w.clone();
        let r = normalize_wav(&mut w, None);
        assert!(!r.applied && w == orig);
    }

    #[test]
    fn gain_is_consistent_within_a_reply() {
        let mut a = wav_of(&speechish(0.08, 2.0, 24000), 24000);
        let mut b = wav_of(&speechish(0.03, 2.0, 24000), 24000);
        let ra = normalize_wav(&mut a, Some("reply-consistency-test"));
        let rb = normalize_wav(&mut b, Some("reply-consistency-test"));
        assert_eq!(ra.gain_db, rb.gain_db);
        let mut c = wav_of(&speechish(0.03, 2.0, 24000), 24000);
        let rc = normalize_wav(&mut c, Some("another-reply-test"));
        assert!(rc.gain_db > ra.gain_db, "different reply gets its own gain");
    }

    #[test]
    fn non_pcm16_is_left_alone_and_reported() {
        let mut w = b"RIFFxxxxWAVEjunk".to_vec();
        let r = normalize_wav(&mut w, None);
        assert!(!r.applied && r.reason == "unsupported_wav");
    }

    #[test]
    fn gain_never_attenuates_or_exceeds_cap() {
        assert_eq!(gain_db_for(-10.0), 0.0);
        assert_eq!(gain_db_for(-50.0), MAX_GAIN_DB);
        assert!((gain_db_for(-22.0) - 6.0).abs() < 1e-9);
    }

    /// Manual check on a real reply WAV: `FREDDAI_NORM_IN=in.wav FREDDAI_NORM_OUT=out.wav cargo test --lib normalize_file_manual -- --ignored --nocapture`. Never plays audio.
    #[test]
    #[ignore]
    fn normalize_file_manual() {
        let (Ok(i), Ok(o)) = (
            std::env::var("FREDDAI_NORM_IN"),
            std::env::var("FREDDAI_NORM_OUT"),
        ) else {
            return;
        };
        let mut w = std::fs::read(i).unwrap();
        let r = normalize_wav(&mut w, std::env::var("FREDDAI_NORM_REPLY").ok().as_deref());
        println!("{r:?}");
        std::fs::write(o, w).unwrap();
    }
}
